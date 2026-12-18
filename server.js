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
  maxBet: 5000,
  maxSide: 500,
  chips: [5, 25, 100, 500, 1000],
  betSeconds: 15,
  turnSeconds: 15,
  insuranceSeconds: 7,
  payoutPauseMs: 5500,
  dealDelayMs: 420,
};

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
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
    this.seats = Array(CFG.seats).fill(null); // player keys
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
    // cut card somewhere between 20% and 30% from the end
    this.cutAt = Math.floor(a.length * (0.2 + crypto.randomInt(100) / 1000));
  }
  draw() { if (!this.shoe.length) this.newShoe(); return this.shoe.pop(); }

  bal(p) { return accounts[p.key].bal; }
  addBal(p, n) { accounts[p.key].bal = Math.round((accounts[p.key].bal + n) * 100) / 100; persist(); }

  participants() {
    return this.seats.map((k, i) => ({ k, i })).filter(({ k }) => k && this.players.get(k)?.hands.length)
      .map(({ k, i }) => ({ p: this.players.get(k), seat: i }));
  }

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
      online: [...this.players.values()].filter((p) => p.connected).map((p) => ({ key: p.key, name: p.name, bal: this.bal(p), seat: p.seat })),
      seats: this.seats.map((k) => {
        if (!k) return null;
        const p = this.players.get(k);
        if (!p) return null;
        return {
          key: p.key, name: p.name, bal: this.bal(p), bets: p.bets, ready: p.ready,
          connected: p.connected, side: p.side, net: p.net, ins: p.ins || 0, insAnswered: !!p.insAnswered,
          hands: p.hands.map((h) => ({
            cards: h.cards, bet: h.bet, doubled: h.doubled, split: h.split,
            result: h.result, payout: h.payout, total: handTotal(h.cards), natural: this.isNatural(p, h),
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

  isNatural(p, h) { return p.hands.length === 1 && !h.split && h.cards.length === 2 && handTotal(h.cards).t === 21; }

  /* ---------- seating & betting ---------- */
  sit(p, seat) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= CFG.seats) return 'Invalid seat';
    if (this.seats[seat]) return 'Seat is taken';
    if (p.seat !== null) {
      if (p.hands.length) return 'You can\'t change seats mid-hand';
      this.refund(p);
      this.seats[p.seat] = null;
    }
    this.seats[seat] = p.key;
    p.seat = seat;
    this.fx('sit', { seat, name: p.name });
    this.push();
  }
  stand(p) {
    if (p.seat === null) return;
    if (p.hands.length) return 'Wait for the hand to finish';
    this.refund(p);
    this.seats[p.seat] = null;
    p.seat = null;
    this.push();
  }
  refund(p) {
    const tot = p.bets.main + p.bets.pp + p.bets.t3;
    if (tot && this.phase === 'betting') this.addBal(p, tot);
    p.bets = { main: 0, pp: 0, t3: 0 };
    p.stack = [];
    p.ready = false;
  }
  bet(p, spot, amount) {
    if (this.phase !== 'betting') return 'Bets are closed';
    if (p.seat === null) return 'Take a seat first';
    if (!['main', 'pp', 't3'].includes(spot)) return 'Invalid bet spot';
    if (!CFG.chips.includes(amount)) return 'Invalid chip';
    if (this.bal(p) < amount) return 'Not enough balance';
    const cap = spot === 'main' ? CFG.maxBet : CFG.maxSide;
    if (p.bets[spot] + amount > cap) return `Max bet here is $${cap}`;
    this.addBal(p, -amount);
    p.bets[spot] += amount;
    p.stack.push([spot, amount]);
    p.ready = false;
    this.fx('chip', { seat: p.seat });
    if (!this.timerEnd) this.setTimer(CFG.betSeconds, () => this.closeBets());
    this.push();
  }
  undo(p) {
    if (this.phase !== 'betting' || !p.stack.length) return;
    const [spot, amount] = p.stack.pop();
    p.bets[spot] -= amount;
    this.addBal(p, amount);
    p.ready = false;
    this.push();
  }
  clearBets(p) { if (this.phase === 'betting') { this.refund(p); this.push(); } }
  rebet(p, mult = 1) {
    if (this.phase !== 'betting' || p.seat === null) return;
    const src = mult === 2 ? { ...p.bets } : p.last;
    if (!src) return 'No previous bet';
    const add = { main: src.main * (mult === 2 ? 1 : 1), pp: src.pp, t3: src.t3 };
    const need = add.main + add.pp + add.t3;
    if (!need) return;
    if (this.bal(p) < need) return 'Not enough balance';
    if (p.bets.main + add.main > CFG.maxBet || p.bets.pp + add.pp > CFG.maxSide || p.bets.t3 + add.t3 > CFG.maxSide) return 'Over the table limit';
    this.addBal(p, -need);
    for (const s of ['main', 'pp', 't3']) { if (add[s]) { p.bets[s] += add[s]; p.stack.push([s, add[s]]); } }
    // stack entries may not be chip sizes after rebet; that is fine for undo
    this.fx('chip', { seat: p.seat });
    if (!this.timerEnd) this.setTimer(CFG.betSeconds, () => this.closeBets());
    this.push();
  }
  setReady(p) {
    if (this.phase !== 'betting' || !p.bets.main) return;
    p.ready = true;
    const betting = this.seats.map((k) => k && this.players.get(k)).filter((x) => x && x.bets.main > 0);
    if (betting.length && betting.every((x) => x.ready)) this.closeBets();
    else this.push();
  }
  rebuy(p) {
    if (this.bal(p) >= CFG.minBet) return 'You still have chips';
    if (p.hands.length || p.bets.main + p.bets.pp + p.bets.t3) return 'Wait for the hand to finish';
    accounts[p.key].bal = CFG.startBalance; persist();
    this.fx('rebuy', { name: p.name });
    this.push();
  }

  /* ---------- round ---------- */
  closeBets() {
    if (this.phase !== 'betting') return;
    this.clearTimer();
    let any = false;
    for (const k of this.seats) {
      const p = k && this.players.get(k);
      if (!p) continue;
      if (p.bets.main < CFG.minBet) { this.refund(p); continue; }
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
    if (this.shoe.length < this.cutAt) {
      this.newShoe();
      this.fx('shuffle');
      this.push();
      await sleep(2200);
    }
    this.dealer = []; this.hole = true; this.turn = null;
    const order = [];
    this.seats.forEach((k, i) => {
      const p = k && this.players.get(k);
      if (p && p.bets.main >= CFG.minBet) {
        p.hands = [{ cards: [], bet: p.bets.main, doubled: false, split: false, done: false, result: null, payout: 0 }];
        p.side = null; p.net = null; p.ins = 0; p.insAnswered = false;
        p.last = { ...p.bets };
        order.push(p);
      }
    });
    this.push();
    await sleep(500);
    for (let round = 0; round < 2; round++) {
      for (const p of order) { p.hands[0].cards.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs); }
      this.dealer.push(this.draw()); this.fx('card'); this.push(); await sleep(CFG.dealDelayMs);
    }
    // side bets are settled on the first two cards (+ dealer up card for 21+3)
    const up = this.dealer[0];
    for (const p of order) {
      const [a, b] = p.hands[0].cards;
      const side = {};
      if (p.bets.pp) {
        const r = perfectPairs(a, b);
        side.pp = r ? { ...r, win: p.bets.pp * r.mult } : { name: null, win: 0 };
        if (r) { this.addBal(p, p.bets.pp * (r.mult + 1)); this.fx('side', { seat: p.seat, name: p.name, kind: r.name, win: p.bets.pp * r.mult }); }
      }
      if (p.bets.t3) {
        const r = twentyOnePlus3(a, b, up);
        side.t3 = r ? { ...r, win: p.bets.t3 * r.mult } : { name: null, win: 0 };
        if (r) { this.addBal(p, p.bets.t3 * (r.mult + 1)); this.fx('side', { seat: p.seat, name: p.name, kind: r.name, win: p.bets.t3 * r.mult }); }
      }
      p.side = side;
      for (const h of p.hands) if (handTotal(h.cards).t === 21) h.done = true;
    }
    this.push();
    await sleep(700);
    // dealer shows an Ace: offer insurance (pays 2:1) before the peek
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
      for (const p of order) {
        if (!p.ins) continue;
        if (dbj) { this.addBal(p, p.ins * 3); this.fx('side', { seat: p.seat, name: p.name, kind: 'Insurance', win: p.ins * 2 }); }
      }
      this.fx(dbj ? 'peekbj' : 'peekno');
      this.push();
      await sleep(900);
    }
    // dealer peeks with an Ace or ten showing
    if ((up.r === 'A' || cardVal(up) === 10) && handTotal(this.dealer).t === 21) {
      this.hole = false;
      this.fx('flip');
      this.fx('dealerbj');
      this.push();
      await sleep(1200);
      this.busy = false;
      return this.settle(true);
    }
    this.phase = 'playing';
    this.busy = false;
    this.nextTurn();
  }

  insure(p, yes) {
    if (this.phase !== 'insurance' || !p.hands.length || p.insAnswered) return;
    p.insAnswered = true;
    if (yes) {
      const cost = p.hands[0].bet / 2;
      if (this.bal(p) < cost) { p.insAnswered = false; return 'Not enough balance for insurance'; }
      this.addBal(p, -cost); p.ins = cost;
      this.fx('chip', { seat: p.seat });
    }
    const left = this.participants().filter(({ p: x }) => x.connected && !x.insAnswered);
    this.push();
    if (!left.length && this.insDone) this.insDone();
  }

  current() {
    if (!this.turn) return null;
    const p = this.players.get(this.seats[this.turn.seat]);
    return p ? { p, h: p.hands[this.turn.hand] } : null;
  }

  nextTurn() {
    for (let s = 0; s < CFG.seats; s++) {
      const p = this.seats[s] && this.players.get(this.seats[s]);
      if (!p || !p.hands.length) continue;
      const hi = p.hands.findIndex((h) => !h.done);
      if (hi === -1) continue;
      this.turn = { seat: s, hand: hi };
      this.fx('turn', { seat: s, name: p.name });
      this.setTimer(p.connected ? CFG.turnSeconds : 1, () => this.action(p, 'stand', true));
      this.push();
      return;
    }
    this.turn = null;
    this.clearTimer();
    this.dealerPlay().catch((e) => { console.error(e); this.reset(); });
  }

  canDouble(p, h) { return h.cards.length === 2 && !(h.split && h.cards[0].r === 'A') && this.bal(p) >= h.bet; }
  canSplit(p, h) { return h.cards.length === 2 && cardVal(h.cards[0]) === cardVal(h.cards[1]) && p.hands.length < 4 && this.bal(p) >= h.bet; }

  async action(p, a, auto = false) {
    if (this.phase !== 'playing' || this.busy) return;
    const cur = this.current();
    if (!cur || cur.p !== p) return auto ? undefined : 'Not your turn';
    const h = cur.h;
    if (a === 'hit') {
      h.cards.push(this.draw()); this.fx('card');
      const t = handTotal(h.cards).t;
      if (t > 21) { h.done = true; h.result = 'bust'; this.fx('bust', { seat: p.seat }); }
      else if (t === 21) h.done = true;
      if (h.done) { this.busy = true; this.clearTimer(); this.push(); await sleep(650); this.busy = false; return this.nextTurn(); }
      this.setTimer(CFG.turnSeconds, () => this.action(p, 'stand', true));
      return this.push();
    }
    if (a === 'stand') { h.done = true; this.fx('stand', { seat: p.seat }); return this.nextTurn(); }
    if (a === 'double') {
      if (!this.canDouble(p, h)) return 'Can\'t double here';
      this.addBal(p, -h.bet); h.bet *= 2; h.doubled = true;
      this.fx('chip', { seat: p.seat });
      h.cards.push(this.draw()); this.fx('card');
      h.done = true;
      if (handTotal(h.cards).t > 21) { h.result = 'bust'; this.fx('bust', { seat: p.seat }); }
      this.busy = true; this.clearTimer(); this.push(); await sleep(800); this.busy = false;
      return this.nextTurn();
    }
    if (a === 'split') {
      if (!this.canSplit(p, h)) return 'Can\'t split here';
      this.busy = true; this.clearTimer();
      this.addBal(p, -h.bet);
      this.fx('chip', { seat: p.seat });
      const aces = h.cards[0].r === 'A';
      const nh = { cards: [h.cards.pop()], bet: h.bet, doubled: false, split: true, done: false, result: null, payout: 0 };
      h.split = true;
      p.hands.splice(this.turn.hand + 1, 0, nh);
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
    const needDraw = this.participants().some(({ p }) => p.hands.some((h) => handTotal(h.cards).t <= 21 && !this.isNatural(p, h)));
    if (needDraw) {
      while (handTotal(this.dealer).t < 17) { // dealer stands on all 17s
        this.dealer.push(this.draw()); this.fx('card'); this.push(); await sleep(950);
      }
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
    for (const { p } of this.participants()) {
      let staked = p.last.pp + p.last.t3 + (p.ins || 0), back = 0;
      if (p.ins && dealerBJ) back += p.ins * 3;
      if (p.side?.pp?.win) back += p.side.pp.win + p.last.pp;
      if (p.side?.t3?.win) back += p.side.t3.win + p.last.t3;
      for (const h of p.hands) {
        staked += h.bet;
        const pt = handTotal(h.cards).t, nat = this.isNatural(p, h);
        let pay = 0, res;
        if (pt > 21) res = 'bust';
        else if (dealerBJ && nat) { pay = h.bet; res = 'push'; }
        else if (dealerBJ) res = 'lose';
        else if (nat) { pay = h.bet * 2.5; res = 'blackjack'; }
        else if (dt > 21 || pt > dt) { pay = h.bet * 2; res = 'win'; }
        else if (pt === dt) { pay = h.bet; res = 'push'; }
        else res = 'lose';
        h.result = res; h.payout = pay; h.done = true;
        if (pay) this.addBal(p, pay);
        back += pay;
      }
      p.net = back - staked;
      this.fx('result', { seat: p.seat, name: p.name, net: p.net });
    }
    this.push();
    this.setTimer(CFG.payoutPauseMs / 1000, () => this.reset());
  }

  reset() {
    this.clearTimer();
    this.busy = false;
    this.dealer = []; this.hole = true; this.turn = null;
    for (const [k, p] of this.players) {
      p.hands = []; p.side = null; p.ins = 0; p.insAnswered = false; p.bets = { main: 0, pp: 0, t3: 0 }; p.stack = []; p.ready = false;
      if (!p.connected) {
        if (p.seat !== null) this.seats[p.seat] = null;
        this.players.delete(k);
      }
    }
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
    if (p && !p.connected) {
      p.connected = true; p.sid = socket.id;
    } else if (!p) {
      p = { key, name, sid: socket.id, seat: null, bets: { main: 0, pp: 0, t3: 0 }, stack: [], last: null, hands: [], side: null, net: null, ready: false, connected: true };
      this.players.set(key, p);
    }
    account(key, name);
    activeKeys.set(key, socket.id);
    socket.join(this.room);
    socket.data.p = p; socket.data.t = this;
    socket.emit('welcome', { key, name, cfg: { chips: CFG.chips, minBet: CFG.minBet, maxBet: CFG.maxBet, maxSide: CFG.maxSide, seats: CFG.seats, start: CFG.startBalance } });
    this.fx('join', { name });
    this.push();
  }
  leave(socket) {
    const p = socket.data.p;
    if (!p) return;
    if (activeKeys.get(p.key) === socket.id) activeKeys.delete(p.key);
    p.connected = false;
    if (!p.hands.length) {
      this.refund(p);
      if (p.seat !== null) this.seats[p.seat] = null;
      this.players.delete(p.key);
    } else if (this.turn && this.seats[this.turn.seat] === p.key) {
      this.setTimer(1, () => this.action(p, 'stand', true));
    }
    this.fx('leave', { name: p.name });
    this.push();
  }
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
  on('standUp', (t, p) => t.stand(p));
  on('bet', (t, p, a) => t.bet(p, a.spot, a.amount));
  on('undo', (t, p) => t.undo(p));
  on('clear', (t, p) => t.clearBets(p));
  on('rebet', (t, p) => t.rebet(p, 1));
  on('double2x', (t, p) => t.rebet(p, 2));
  on('ready', (t, p) => t.setReady(p));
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
