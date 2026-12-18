// Starts the server, seats two players, plays full rounds and checks the money adds up.
const assert = require('assert');
process.env.PORT = process.env.PORT || '3999';
const { perfectPairs, twentyOnePlus3, getTable } = require('../server.js');
const { io } = require('socket.io-client');

const c = (r, s) => ({ r, s });
assert.equal(perfectPairs(c('K', 'S'), c('K', 'S')).mult, 25);
assert.equal(perfectPairs(c('K', 'S'), c('K', 'C')).mult, 12);
assert.equal(perfectPairs(c('K', 'S'), c('K', 'H')).mult, 6);
assert.equal(perfectPairs(c('K', 'S'), c('Q', 'S')), null);
assert.equal(twentyOnePlus3(c('7', 'H'), c('7', 'H'), c('7', 'H')).mult, 100);
assert.equal(twentyOnePlus3(c('9', 'D'), c('10', 'D'), c('J', 'D')).mult, 40);
assert.equal(twentyOnePlus3(c('7', 'H'), c('7', 'S'), c('7', 'C')).mult, 30);
assert.equal(twentyOnePlus3(c('Q', 'H'), c('K', 'S'), c('A', 'C')).mult, 10);
assert.equal(twentyOnePlus3(c('A', 'H'), c('2', 'S'), c('3', 'C')).mult, 10);
assert.equal(twentyOnePlus3(c('K', 'S'), c('A', 'S'), c('2', 'S')).mult, 5);
assert.equal(twentyOnePlus3(c('K', 'S'), c('A', 'H'), c('2', 'S')), null);
console.log('side bet tables ok');

const URL = 'http://localhost:' + process.env.PORT;
const table = 'test' + Date.now();
function player(name, seat, extra) {
  return new Promise((res) => {
    const s = io(URL, { transports: ['websocket'] });
    const p = { s, name, seat, state: null, rounds: 0, errs: [] };
    s.on('connect', () => s.emit('join', { name, table }));
    s.on('welcome', () => { s.emit('sit', { seat }); if (extra != null) s.emit('sit', { seat: extra }); res(p); });
    s.on('err', (e) => p.errs.push(e));
    s.on('state', (st) => {
      p.state = st;
      const key = name.toLowerCase();
      const mySeats = st.seats.map((x, i) => (x && x.key === key ? i : -1)).filter((i) => i >= 0);
      if (!mySeats.length) return;
      if (st.phase === 'betting' && !p.bet) {
        p.bet = true;
        for (const sx of mySeats) {
          s.emit('bet', { seat: sx, spot: 'main', amount: 25 });
          s.emit('bet', { seat: sx, spot: 'pp', amount: 5 });
          s.emit('bet', { seat: sx, spot: 't3', amount: 5 });
        }
      }
      if (st.phase === 'insurance' && mySeats.some((i) => st.seats[i].hands.length && !st.seats[i].insAnswered) && !p.insSent) { p.insSent = true; p.sawIns = true; s.emit('insure', { yes: true }); }
      if (st.phase !== 'insurance') p.insSent = false;
      if (st.phase === 'playing' && st.turn && mySeats.includes(st.turn.seat)) {
        const h = st.seats[st.turn.seat].hands[st.turn.hand];
        if (p.lastAct !== JSON.stringify([st.turn, h.cards.length])) { p.lastAct = JSON.stringify([st.turn, h.cards.length]); s.emit('act', { a: h.total.t < 15 ? 'hit' : 'stand' }); }
      }
      if (st.phase === 'payout' && p.bet) { p.bet = false; p.rounds++; p.net = (p.net || 0) + mySeats.reduce((a, i) => a + (st.seats[i].net || 0), 0); }
    });
  });
}
(async () => {
  await new Promise((r) => setTimeout(r, 400));
  // rig the first round: dealer shows an Ace and has blackjack, so insurance is offered and paid
  const tb = getTable(table);
  tb.shoe.push(c('K', 'S'), c('9', 'C'), c('7', 'D'), c('A', 'H'), c('5', 'C'), c('10', 'D'));
  const a = await player('Alice', 0, 1), b = await player('Bob', 3);
  const deadline = Date.now() + 240000;
  while ((a.rounds < 5 || b.rounds < 5) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert(a.sawIns && b.sawIns, 'insurance not offered');
  assert(a.rounds >= 5 && b.rounds >= 5, 'rounds did not finish');
  for (const p of [a, b]) {
    const bal = p.state.online.find((x) => x.key === p.name.toLowerCase()).bal;
    console.log(p.name, 'insurance offered', !!p.sawIns, 'rounds', p.rounds, 'net', p.net, 'balance', bal, 'errors', p.errs);
    assert.equal(bal, 1000 + p.net, 'balance does not match net results');
  }
  console.log('multiplayer rounds ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
