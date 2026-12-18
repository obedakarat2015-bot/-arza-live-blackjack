'use strict';
/*
 * Dr Joker Live Blackjack — multiplayer server (play money only)
 * Express serves the client, Socket.io keeps every player at the same table in sync.
 * The server is the only source of truth: it shuffles, deals, checks every bet and pays.
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const CFG = {
  seats: 7,
  decks: 8,
  startBalance: 1000,
  minBet: 5,
  maxBet: 100000,
  maxSide: 5000,
  maxSeatsPerPlayer: 4,
  chips: [5, 25, 100, 500, 1000, 5000, 25000],
  betSeconds: 15,
  turnSeconds: 15,
  insuranceSeconds: 7,
  payoutPauseMs: 5500,
  dealDelayMs: 420,
};

const app = express();
const server = http.createServer(app);
const io = new Server(server);
// every start gets a new version tag so phones never keep an old copy of the game
const VERSION = Date.now().toString(36);
const INDEX = path.join(__dirname, 'public', 'index.html');
function sendIndex(_req, res) {
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.type('html').send(fs.readFileSync(INDEX, 'utf8').replace(/__V__/g, VERSION));
}
app.get(['/', '/index.html'], sendIndex);
app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res, file) => {
    if (/\.(js|css|html|json)$/.test(file)) res.set('Cache-Control', 'no-cache');
  },
}));
app.get('/health', (_q, r) => r.send('ok'));

/* ---------------- balances (saved to data.json) ---------------- */
const DATA = path.join(__dirname, 'data.json');
let accounts = {};
try { accounts = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { accounts = {}; }
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(DATA, JSON.stringify(accounts), () => {}), 800);
}
function account(key, name) {
  if (!accounts[key]) accounts[key] = { name, bal: CFG.startBalance };
  accounts[key].name = name;
  return accounts[key];
}

/* ---------------- cards ---------------- */
const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const cardVal = (c) => (c.r === 'A' ? 1 : ['10', 'J', 'Q', 'K'].includes(c.r) ? 10 : +c.r);
const rankNum = (c) => RANKS.indexOf(c.r) + 1; // A=1 … K=13
const isRed = (c) => c.s === 'H' || c.s === 'D';
function handTotal(cards) {
  let t = 0, ace = false;
  for (const c of cards) { if (!c) continue; t += cardVal(c); if (c.r === 'A') ace = true; }
  const soft = ace && t + 10 <= 21;
  return { t: soft ? t + 10 : t, soft };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- side bets ---------------- */
function perfectPairs(a, b) {
  if (a.r !== b.r) return null;
  if (a.s === b.s) return { name: 'Perfect Pair', mult: 25 };
  if (isRed(a) === isRed(b)) return { name: 'Coloured Pair', mult: 12 };
  return { name: 'Mixed Pair', mult: 6 };
}
function twentyOnePlus3(a, b, up) {
  const cs = [a, b, up];
  const flush = cs.every((c) => c.s === a.s);
  const trips = cs.every((c) => c.r === a.r);
  const n = cs.map(rankNum).sort((x, y) => x - y);
  const straight =
    (n[0] + 1 === n[1] && n[1] + 1 === n[2]) || (n[0] === 1 && n[1] === 12 && n[2] === 13);
  if (trips && flush) return { name: 'Suited Trips', mult: 100 };
  if (straight && flush) return { name: 'Straight Flush', mult: 40 };
  if (trips) return { name: 'Three of a Kind', mult: 30 };
  if (straight) return { name: 'Straight', mult: 10 };
  if (flush) return { name: 'Flush', mult: 5 };
  return null;
}

/* ---------------- table ---------------- */
const activeKeys = new Map(); // name key -> socket id (one session per name)
const tables = new Map();

class Table {
  constructor(id) {
    this.id = id;
    this.boxes = Array(CFG.seats).fill(null); // one box per seat, a player may own up to CFG.maxSeatsPerPlayer
    this.players = new Map(); // key -> player
    this.phase = 'betting';
    this.timerEnd = 0;
    this.timerTotal = 0;
    this.timer = null;
    this.dealer = [];
    this.hole = true;
    this.turn = null; // {seat, hand}
    this.round = 0;
    this.busy = false;
    this.insDone = null;
    this.newShoe();
  }
  get room() { return 'table:' + this.id; }
  emit(ev, data) { io.to(this.room).emit(ev, data); }
  fx(t, extra = {}) { this.emit('fx', { t, ...extra }); }

  newShoe() {
    const a = [];
    for (let d = 0; d < CFG.decks; d++) for (const s of SUITS) for (const r of RANKS) a.push({ r, s });
    for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
    this.shoe = a;
    this.shoeTotal = a.length;
    this.cutAt = Math.floor(a.length * (0.2 + crypto.randomInt(100) / 1000)); // cut card 20–30% from the end
  }
  draw() { if (!this.shoe.length) this.newShoe(); return this.shoe.pop(); }

  bal(p) { return accounts[p.key].bal; }
  addBal(p, n) { accounts[p.key].bal = Math.round((accounts[p.key].bal + n) * 100) / 100; persist(); }

  owner(b) { return b && this.players.get(b.key); }
  myBoxes(p) { return this.boxes.filter((b) => b && b.key === p.key); }
  inRound(p) { return this.myBoxes(p).some((b) => b.hands.length); }
  active() { return this.boxes.filter((b) => b && b.hands.length); }
  newBox(i, key) { return { i, key, bets: { main: 0, pp: 0, t3: 0 }, last: null, hands: [], side: null, ins: 0, insAnswered: false, net: null }; }

  /* ---------- public snapshot ---------- */
  state() {
    const now = Date.now();
    return {
      id: this.id,
      phase: this.phase,
      timerLeft: this.timerEnd ? Math.max(0, this.timerEnd - now) : 0,
      timerTotal: this.timerTotal,
      round: this.round,
      shoeLeft: this.shoe.length,
      shoeTotal: this.shoeTotal,
      dealer: {
        cards: this.dealer.map((c, i) => (i === 1 && this.hole ? null : c)),
        total: this.dealer.length ? handTotal(this.hole ? [this.dealer[0]] : this.dealer) : null,
      },
      turn: this.turn,
      online: [...this.players.values()].filter((p) => p.connected).map((p) => ({ key: p.key, name: p.name, bal: this.bal(p), seats: this.myBoxes(p).map((b) => b.i) })),
      leaders: leaderboard(),
      seats: this.boxes.map((b) => {
        const p = this.owner(b);
        if (!b || !p) return null;
        return {
          key: p.key, name: p.name, bal: this.bal(p), bets: b.bets, connected: p.connected,
          side: b.side, net: b.net, ins: b.ins, insAnswered: b.insAnswered,
          hands: b.hands.map((h) => ({
            cards: h.cards, bet: h.bet, doubled: h.doubled, split: h.split,
            result: h.result, payout: h.payout, total: handTotal(h.cards), natural: this.isNatural(b, h),
          })),
        };
      }),
    };
  }
  push() { this.emit('state', this.state()); }

  setTimer(sec, fn) {
    clearTimeout(this.timer);
    this.timerTotal = sec * 1000;
    this.timerEnd = Date.now() + this.timerTotal;
    this.timer = setTimeout(fn, this.timerTotal);
  }
  clearTimer() { clearTimeout(this.timer); this.timer = null; this.timerEnd = 0; this.timerTotal = 0; }

  isNatural(b, h) { return b.hands.length === 1 && !h.split && h.cards.length === 2 && handTotal(h.cards).t === 21; }

  /* ---------- seats & bets ---------- */
  sit(p, seat) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= CFG.seats) return 'Invalid seat';
    if (this.boxes[seat]) return 'Seat is taken';
    if (this.myBoxes(p).length >= CFG.maxSeatsPerPlayer) return `You can play up to ${CFG.maxSeatsPerPlayer} seats`;
    this.boxes[seat] = this.newBox(seat, p.key);
    this.fx('sit', { seat, name: p.name });
    this.push();
  }
  standUp(p, seat) {
    const list = Number.isInteger(seat) ? [this.boxes[seat]].filter((b) => b && b.key === p.key) : this.myBoxes(p);
    for (const b of list) {
      if (b.hands.length) return 'Wait for the hand to finish';
      this.refundBox(p, b);
      this.boxes[b.i] = null;
    }
    p.stack = p.stack.filter(([s]) => this.boxes[s] && this.boxes[s].key === p.key);
    this.push();
  }
  refundBox(p, b) {
    const tot = b.bets.main + b.bets.pp + b.bets.t3;
    if (tot && this.phase === 'betting') this.addBal(p, tot);
    b.bets = { main: 0, pp: 0, t3: 0 };
  }
  startTimerIfNeeded() { if (!this.timerEnd) this.setTimer(CFG.betSeconds, () => this.closeBets()); }
  bet(p, seat, spot, amount) {
    if (this.phase !== 'betting') return 'Bets are closed';
    if (!Number.isInteger(seat)) seat = this.myBoxes(p)[0]?.i; // older pages don't say which seat
    const b = this.boxes[seat];
    if (!b || b.key !== p.key) return 'Take this seat first';
    if (!['main', 'pp', 't3'].includes(spot)) return 'Invalid bet spot';
    if (!CFG.chips.includes(amount)) return 'Invalid chip';
    if (this.bal(p) < amount) return 'Not enough balance';
    const cap = spot === 'main' ? CFG.maxBet : CFG.maxSide;
    if (b.bets[spot] + amount > cap) return `Max bet here is $${cap.toLocaleString('en-US')}`;
    this.addBal(p, -amount);
    b.bets[spot] += amount;
    p.stack.push([seat, spot, amount]);
    this.fx('chip', { seat });
    this.startTimerIfNeeded();
    this.push();
  }
  undo(p) {
    if (this.phase !== 'betting' || !p.stack.length) return;
    const [seat, spot, amount] = p.stack.pop();
    const b = this.boxes[seat];
    if (b && b.key === p.key && b.bets[spot] >= amount) { b.bets[spot] -= amount; this.addBal(p, amount); }
    this.push();
  }
  clearBets(p) {
    if (this.phase !== 'betting') return;
    for (const b of this.myBoxes(p)) this.refundBox(p, b);
    p.stack = [];
    this.push();
  }
  rebet(p, double) {
    if (this.phase !== 'betting') return;
    const boxes = this.myBoxes(p);
    const plan = boxes.map((b) => ({ b, add: double ? { ...b.bets } : b.last || p.lastBet || null })).filter((x) => x.add);
    const need = plan.reduce((a, { add }) => a + add.main + add.pp + add.t3, 0);
    if (!need) return double ? undefined : 'No previous bet';
    if (this.bal(p) < need) return 'Not enough balance';
    for (const { b, add } of plan) {
      if (b.bets.main + add.main > CFG.maxBet || b.bets.pp + add.pp > CFG.maxSide || b.bets.t3 + add.t3 > CFG.maxSide) return 'Over the table limit';
    }
    this.addBal(p, -need);
    for (const { b, add } of plan) for (const s of ['main', 'pp', 't3']) if (add[s]) { b.bets[s] += add[s]; p.stack.push([b.i, s, add[s]]); }
    this.fx('chip', { seat: boxes[0].i });
    this.startTimerIfNeeded();
    this.push();
  }
  rebuy(p) {
    if (this.bal(p) >= CFG.minBet) return 'You still have chips';
    if (this.inRound(p) || this.myBoxes(p).some((b) => b.bets.main + b.bets.pp + b.bets.t3)) return 'Wait for the hand to finish';
    accounts[p.key].bal = CFG.startBalance; persist();
    this.fx('rebuy', { name: p.name });
    this.push();
  }

  /* ---------- round ---------- */
  closeBets() {
    if (this.phase !== 'betting') return;
    this.clearTimer();
    let any = false;
    for (const b of this.boxes) {
      if (!b) continue;
      const p = this.owner(b);
      if (b.bets.main < CFG.minBet) { if (p) this.refundBox(p, b); continue; }
      any = true;
    }
    if (!any) { this.push(); return; }
    this.deal().catch((e) => { console.error(e); this.reset(); });
  }

  async deal() {
    this.phase = 'dealing';
    this.round++;
    this.busy = true;
    this.fx('nomore');
    for (const p of this.players.values()) p.stack = [];
    if (this.shoe.length < this.cutAt) {
      this.newShoe(); this.fx('shuffle'); this.push(); await sleep(2200);
    }
    this.dealer = []; this.hole = true; this.turn = null;
    const order = this.boxes.filter((b) => b && b.bets.main >= CFG.minBet);
    for (const b of order) {
      b.hands = [{ cards: [], bet: b.bets.main, doubled: false, split: false, done: false, result: null, payout: 0 }];
      b.side = null; b.net = null; b.ins = 0; b.insAnswered = false;
      b.last = { ...b.bets };
      const p = this.owner(b); if (p) p.lastBet = { ...b.bets };
    }
    this.push();
    await sleep(500);
    for (let r = 0; r < 2; r++) {
      for (const b of order) { b.hands[0].cards.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs); }
      this.dealer.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs);
    }
    // side bets: first two cards (+ dealer up card for 21+3)
    const up = this.dealer[0];
    for (const b of order) {
      const p = this.owner(b);
      const [c1, c2] = b.hands[0].cards;
      const side = {};
      if (b.bets.pp) {
        const r = perfectPairs(c1, c2);
        side.pp = r ? { ...r, win: b.bets.pp * r.mult } : { name: null, win: 0 };
        if (r && p) { this.addBal(p, b.bets.pp * (r.mult + 1)); this.fx('side', { seat: b.i, name: p.name, kind: r.name, win: b.bets.pp * r.mult }); }
      }
      if (b.bets.t3) {
        const r = twentyOnePlus3(c1, c2, up);
        side.t3 = r ? { ...r, win: b.bets.t3 * r.mult } : { name: null, win: 0 };
        if (r && p) { this.addBal(p, b.bets.t3 * (r.mult + 1)); this.fx('side', { seat: b.i, name: p.name, kind: r.name, win: b.bets.t3 * r.mult }); }
      }
      b.side = side;
      for (const h of b.hands) if (handTotal(h.cards).t === 21) h.done = true;
    }
    this.push();
    await sleep(700);
    // dealer shows an Ace: insurance (pays 2:1) before the peek
    if (up.r === 'A') {
      this.phase = 'insurance';
      this.busy = false;
      this.fx('insurance');
      await new Promise((res) => { this.insDone = res; this.setTimer(CFG.insuranceSeconds, res); this.push(); });
      this.insDone = null;
      this.clearTimer();
      this.phase = 'dealing';
      this.busy = true;
      const dbj = handTotal(this.dealer).t === 21;
      for (const b of order) {
        const p = this.owner(b);
        if (b.ins && dbj && p) { this.addBal(p, b.ins * 3); this.fx('side', { seat: b.i, name: p.name, kind: 'Insurance', win: b.ins * 2 }); }
      }
      this.fx(dbj ? 'peekbj' : 'peekno');
      this.push();
      await sleep(900);
    }
    if ((up.r === 'A' || cardVal(up) === 10) && handTotal(this.dealer).t === 21) {
      this.hole = false; this.fx('flip'); this.fx('dealerbj'); this.push();
      await sleep(1200);
      this.busy = false;
      return this.settle(true);
    }
    this.phase = 'playing';
    this.busy = false;
    this.nextTurn();
  }

  insure(p, yes) {
    if (this.phase !== 'insurance') return;
    const mine = this.myBoxes(p).filter((b) => b.hands.length && !b.insAnswered);
    if (!mine.length) return;
    if (yes) {
      const cost = mine.reduce((a, b) => a + b.hands[0].bet / 2, 0);
      if (this.bal(p) < cost) return 'Not enough balance for insurance';
      this.addBal(p, -cost);
      for (const b of mine) b.ins = b.hands[0].bet / 2;
      this.fx('chip', { seat: mine[0].i });
    }
    for (const b of mine) b.insAnswered = true;
    this.push();
    const waiting = this.active().some((b) => !b.insAnswered && this.owner(b)?.connected);
    if (!waiting && this.insDone) this.insDone();
  }

  current() {
    if (!this.turn) return null;
    const b = this.boxes[this.turn.seat];
    return b ? { b, p: this.owner(b), h: b.hands[this.turn.hand] } : null;
  }

  nextTurn() {
    for (let s = 0; s < CFG.seats; s++) {
      const b = this.boxes[s];
      if (!b || !b.hands.length) continue;
      const hi = b.hands.findIndex((h) => !h.done);
      if (hi === -1) continue;
      const p = this.owner(b);
      this.turn = { seat: s, hand: hi };
      this.fx('turn', { seat: s, name: p?.name, key: p?.key });
      this.setTimer(p && p.connected ? CFG.turnSeconds : 1, () => this.action(p, 'stand', true));
      this.push();
      return;
    }
    this.turn = null;
    this.clearTimer();
    this.dealerPlay().catch((e) => { console.error(e); this.reset(); });
  }

  canDouble(p, h) { return h.cards.length === 2 && !(h.split && h.cards[0].r === 'A') && this.bal(p) >= h.bet; }
  canSplit(p, b, h) { return h.cards.length === 2 && cardVal(h.cards[0]) === cardVal(h.cards[1]) && b.hands.length < 4 && this.bal(p) >= h.bet; }

  async action(p, a, auto = false) {
    if (this.phase !== 'playing' || this.busy) return;
    const cur = this.current();
    if (!cur || cur.p !== p) return auto ? undefined : 'Not your turn';
    const { b, h } = cur;
    if (a === 'hit') {
      h.cards.push(this.draw()); this.fx('card');
      const t = handTotal(h.cards).t;
      if (t > 21) { h.done = true; h.result = 'bust'; this.fx('bust', { seat: b.i }); }
      else if (t === 21) h.done = true;
      if (h.done) { this.busy = true; this.clearTimer(); this.push(); await sleep(650); this.busy = false; return this.nextTurn(); }
      this.setTimer(CFG.turnSeconds, () => this.action(p, 'stand', true));
      return this.push();
    }
    if (a === 'stand') { h.done = true; this.fx('stand', { seat: b.i }); return this.nextTurn(); }
    if (a === 'double') {
      if (!this.canDouble(p, h)) return "Can't double here";
      this.addBal(p, -h.bet); h.bet *= 2; h.doubled = true;
      this.fx('chip', { seat: b.i });
      h.cards.push(this.draw()); this.fx('card');
      h.done = true;
      if (handTotal(h.cards).t > 21) { h.result = 'bust'; this.fx('bust', { seat: b.i }); }
      this.busy = true; this.clearTimer(); this.push(); await sleep(800); this.busy = false;
      return this.nextTurn();
    }
    if (a === 'split') {
      if (!this.canSplit(p, b, h)) return "Can't split here";
      this.busy = true; this.clearTimer();
      this.addBal(p, -h.bet);
      this.fx('chip', { seat: b.i });
      const aces = h.cards[0].r === 'A';
      const nh = { cards: [h.cards.pop()], bet: h.bet, doubled: false, split: true, done: false, result: null, payout: 0 };
      h.split = true;
      b.hands.splice(this.turn.hand + 1, 0, nh);
      this.push(); await sleep(450);
      h.cards.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs);
      nh.cards.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs);
      for (const x of [h, nh]) if (aces || handTotal(x.cards).t === 21) x.done = true;
      this.busy = false;
      return this.nextTurn();
    }
  }

  async dealerPlay() {
    this.phase = 'dealer';
    this.busy = true;
    this.hole = false;
    this.fx('flip');
    this.push();
    await sleep(900);
    const needDraw = this.active().some((b) => b.hands.some((h) => handTotal(h.cards).t <= 21 && !this.isNatural(b, h)));
    if (needDraw) {
      while (handTotal(this.dealer).t < 17) { this.dealer.push(this.draw()); this.fx('card'); this.push(); await sleep(950); }
    }
    const dt = handTotal(this.dealer).t;
    this.fx(dt > 21 ? 'dealerbust' : 'dealertotal', { total: dt });
    this.busy = false;
    this.settle(false);
  }

  settle(dealerBJ) {
    this.phase = 'payout';
    this.turn = null;
    this.clearTimer();
    const dt = handTotal(this.dealer).t;
    const perPlayer = new Map();
    for (const b of this.active()) {
      const p = this.owner(b);
      let staked = b.last.pp + b.last.t3 + (b.ins || 0), back = 0;
      if (b.ins && dealerBJ) back += b.ins * 3;
      if (b.side?.pp?.win) back += b.side.pp.win + b.last.pp;
      if (b.side?.t3?.win) back += b.side.t3.win + b.last.t3;
      for (const h of b.hands) {
        staked += h.bet;
        const pt = handTotal(h.cards).t, nat = this.isNatural(b, h);
        let pay = 0, res;
        if (pt > 21) res = 'bust';
        else if (dealerBJ && nat) { pay = h.bet; res = 'push'; }
        else if (dealerBJ) res = 'lose';
        else if (nat) { pay = h.bet * 2.5; res = 'blackjack'; }
        else if (dt > 21 || pt > dt) { pay = h.bet * 2; res = 'win'; }
        else if (pt === dt) { pay = h.bet; res = 'push'; }
        else res = 'lose';
        h.result = res; h.payout = pay; h.done = true;
        if (pay && p) this.addBal(p, pay);
        back += pay;
      }
      b.net = back - staked;
      this.fx('result', { seat: b.i, net: b.net });
      if (p) perPlayer.set(p, (perPlayer.get(p) || 0) + b.net);
    }
    for (const [p, net] of perPlayer) this.fx('pnet', { key: p.key, name: p.name, net });
    this.push();
    this.setTimer(CFG.payoutPauseMs / 1000, () => this.reset());
  }

  reset() {
    this.clearTimer();
    this.busy = false;
    this.dealer = []; this.hole = true; this.turn = null;
    this.boxes.forEach((b, i) => {
      if (!b) return;
      const p = this.owner(b);
      if (!p || !p.connected) { this.boxes[i] = null; return; }
      b.hands = []; b.side = null; b.ins = 0; b.insAnswered = false; b.bets = { main: 0, pp: 0, t3: 0 };
    });
    for (const [k, p] of this.players) { p.stack = []; if (!p.connected) this.players.delete(k); }
    this.phase = 'betting';
    this.fx('bets');
    this.push();
  }

  /* ---------- presence ---------- */
  join(socket, name) {
    const key = name.toLowerCase();
    const other = activeKeys.get(key);
    if (other && other !== socket.id) return 'That name is already at the table — pick another';
    let p = this.players.get(key);
    if (p && !p.connected) { p.connected = true; p.sid = socket.id; }
    else if (!p) {
      p = { key, name, sid: socket.id, stack: [], lastBet: null, connected: true };
      this.players.set(key, p);
    }
    account(key, name);
    activeKeys.set(key, socket.id);
    socket.join(this.room);
    socket.data.p = p; socket.data.t = this;
    socket.emit('welcome', { key, name, v: VERSION, cfg: { chips: CFG.chips, minBet: CFG.minBet, maxBet: CFG.maxBet, maxSide: CFG.maxSide, seats: CFG.seats, start: CFG.startBalance, maxSeats: CFG.maxSeatsPerPlayer } });
    this.fx('join', { name });
    this.push();
  }
  leave(socket) {
    const p = socket.data.p;
    if (!p) return;
    if (activeKeys.get(p.key) === socket.id) activeKeys.delete(p.key);
    p.connected = false;
    if (!this.inRound(p)) {
      for (const b of this.myBoxes(p)) { this.refundBox(p, b); this.boxes[b.i] = null; }
      this.players.delete(p.key);
    } else {
      const cur = this.current();
      if (cur && cur.p === p) this.setTimer(1, () => this.action(p, 'stand', true));
      if (this.phase === 'insurance') {
        const waiting = this.active().some((b) => !b.insAnswered && this.owner(b)?.connected);
        if (!waiting && this.insDone) this.insDone();
      }
    }
    this.fx('leave', { name: p.name });
    this.push();
  }
}

function leaderboard() {
  return Object.entries(accounts)
    .map(([key, a]) => ({ key, name: a.name, bal: a.bal }))
    .sort((a, b) => b.bal - a.bal)
    .slice(0, 10);
}

function getTable(id) {
  id = String(id || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24) || 'main';
  if (!tables.has(id)) tables.set(id, new Table(id));
  return tables.get(id);
}

/* ---------------- sockets ---------------- */
io.on('connection', (socket) => {
  const reply = (err) => { if (typeof err === 'string') socket.emit('err', err); };
  let lastChat = 0;

  socket.on('join', ({ name, table } = {}) => {
    name = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
    if (!name) return reply('Enter your name');
    if (socket.data.t) return;
    reply(getTable(table).join(socket, name));
  });
  const on = (ev, fn) => socket.on(ev, (arg) => {
    const { p, t } = socket.data;
    if (!p || !t) return;
    try { const r = fn(t, p, arg || {}); if (r && r.then) r.then(reply); else reply(r); } catch (e) { console.error(e); }
  });
  on('sit', (t, p, a) => t.sit(p, a.seat));
  on('standUp', (t, p, a) => t.standUp(p, a.seat));
  on('bet', (t, p, a) => t.bet(p, a.seat, a.spot, a.amount));
  on('undo', (t, p) => t.undo(p));
  on('clear', (t, p) => t.clearBets(p));
  on('rebet', (t, p) => t.rebet(p, false));
  on('double2x', (t, p) => t.rebet(p, true));
  on('rebuy', (t, p) => t.rebuy(p));
  on('insure', (t, p, a) => t.insure(p, !!a.yes));
  on('act', (t, p, a) => (['hit', 'stand', 'double', 'split'].includes(a.a) ? t.action(p, a.a) : undefined));
  on('chat', (t, p, a) => {
    const now = Date.now();
    if (now - lastChat < 600) return;
    lastChat = now;
    const text = String(a.text || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200);
    if (text) t.emit('chat', { name: p.name, text });
  });
  socket.on('disconnect', () => { const t = socket.data.t; if (t) t.leave(socket); });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`Dr Joker Live Blackjack on http://localhost:${PORT}`));

module.exports = { perfectPairs, twentyOnePlus3, handTotal, getTable };
