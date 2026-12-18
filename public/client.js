/* Dr Joker Live Blackjack — client */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const SUIT = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const W = 1200, H = 700;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let socket = null, me = null, cfg = null, S = null;
  let timerEnd = 0, timerTotal = 0, scale = 1, chipSel = 25, target = 'main';
  let hint = false, lastSec = -1;
  const seen = new Map();
  const prevBets = {};
  try { hint = localStorage.getItem('arza-hint') === '1'; } catch {}

  /* seven boxes on an arc — box 1 (first base) is on the dealer's left, the right side of the screen */
  const arc = (cx, cy, rx, ry, rf) => Array.from({ length: 7 }, (_, i) => {
    const th = (20 + (i * 140) / 6) * Math.PI / 180;
    return { x: cx + rx * Math.cos(th), y: cy + ry * Math.sin(th), rot: ((th * 180) / Math.PI - 90) * rf };
  });
  // two layouts: wide table for desktop / landscape, tall table that fills a phone held upright
  const GEO = {
    land: { W: 1200, H: 700, seats: arc(600, 312, 500, 298, 0.3), shoe: { x: 900, y: 300 }, sw: 170, sh: 240, oy: 148 },
    port: { W: 1200, H: 712, seats: arc(600, 306, 505, 306, 0.34), shoe: { x: 900, y: 300 }, sw: 170, sh: 240, oy: 148 },
  };
  let MODE = 'land';
  const G = () => GEO[MODE];

  /* ---------------- join ---------------- */
  const params = new URLSearchParams(location.search);
  $('tableCode').value = params.get('t') || '';
  try { $('name').value = localStorage.getItem('arza-name') || ''; } catch {}
  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('name').value.trim();
    const table = ($('tableCode').value.trim() || 'main').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 24) || 'main';
    if (!name) return;
    $('joinErr').textContent = '';
    Sound.init();
    connect(name, table);
  });

  function connect(name, table) {
    if (socket) socket.disconnect();
    socket = io({ transports: ['websocket', 'polling'] });
    socket.on('connect', () => socket.emit('join', { name, table }));
    socket.on('welcome', (w) => {
      if (w.v && window.APP_V && w.v !== window.APP_V && !window.APP_V.includes('__')) { location.reload(); return; } // a newer version was deployed
      me = w; cfg = w.cfg;
      try { localStorage.setItem('arza-name', name); } catch {}
      $('join').hidden = true; $('app').hidden = false;
      $('tableName').textContent = 'Table ' + table;
      history.replaceState(null, '', '?t=' + encodeURIComponent(table));
      fit();
      addSys(`Welcome ${name}. Share this page's link so friends land on the same table.`);
    });
    socket.on('err', (m) => {
      if (!me) { $('joinErr').textContent = m; socket.disconnect(); socket = null; }
      else toast(m, 'bad');
    });
    socket.on('state', (st) => {
      S = st;
      timerTotal = st.timerTotal;
      timerEnd = st.timerLeft ? performance.now() + st.timerLeft : 0;
      render();
    });
    socket.on('fx', onFx);
    socket.on('chat', (m) => addMsg(m));
    socket.on('disconnect', () => { if (me) $('statusText').textContent = 'Reconnecting…'; });
  }

  /* ---------------- layout ---------------- */
  function fit() {
    const vp = $('viewport'), st = $('stage');
    const mode = innerWidth / innerHeight < 0.9 ? 'port' : 'land';
    if (mode !== MODE) {
      MODE = mode;
      $('app').classList.toggle('port', mode === 'port');
      seen.clear();
      if (S && me) render();
    }
    const w = vp.clientWidth, h = vp.clientHeight;
    if (!w || !h) return;
    if (MODE === 'port') {
      // like live apps: the whole table across the top, edge to edge, everything else below it
      // phones held upright: the whole table edge to edge at the top, zoomed in on the seats
      scale = innerWidth / 1110;
      const want = `0 0 ${Math.round(GEO.port.H * scale)}px`;
      document.documentElement.style.setProperty('--tableH', Math.round(GEO.port.H * scale) + 'px');
      st.style.height = GEO.port.H + 'px';
      if (vp.style.flex !== want) vp.style.flex = want;
    } else {
      if (vp.style.flex) vp.style.flex = '';
      st.style.height = H + 'px';
      scale = Math.min(w / W, h / H);
    }
    st.style.transform = `translate(-50%, -50%) scale(${scale})`;
    document.documentElement.style.setProperty('--hudH', $('hud').offsetHeight + 'px');
  }
  addEventListener('resize', fit);
  const ro = new ResizeObserver(fit); ro.observe($('viewport')); ro.observe($('hud'));

  /* ---------------- helpers ---------------- */
  let selSeat = -1;
  const mySeats = () => (S && me ? S.seats.map((x, i) => (x && x.key === me.key ? i : -1)).filter((i) => i >= 0) : []);
  const myIdx = () => { const m = mySeats(); return m.length ? (m.includes(selSeat) ? selSeat : m[0]) : -1; };
  const isMe = (seat) => seat != null && !!S && !!me && !!S.seats[seat] && S.seats[seat].key === me.key;
  const myBal = () => { const o = S?.online.find((x) => x.key === me?.key); return o ? o.bal : 0; };
  const cardVal = (c) => (c.r === 'A' ? 1 : ['10', 'J', 'Q', 'K'].includes(c.r) ? 10 : +c.r);
  function fmtTotal(t, done) {
    if (!t) return '';
    return t.soft && t.t < 21 && !done ? `${t.t - 10}/${t.t}` : String(t.t);
  }

  function cardHTML(c, key, x, y) {
    const style = `left:${x}px;top:${y}px`;
    if (!c) return `<div class="card back" data-k="${key}" data-st="down" style="${style}"></div>`;
    const r = esc(c.r), s = SUIT[c.s] || '', red = c.s === 'H' || c.s === 'D';
    const face = ['J', 'Q', 'K'].includes(c.r);
    const mid = face ? `<div class="face">${r}</div>` : `<div class="pip">${c.r === 'A' ? s : s}</div>`;
    return `<div class="card${red ? ' red' : ''}" data-k="${key}" data-st="up" style="${style}" aria-label="${r}${s}"><div class="ix">${r}<i>${s}</i></div>${mid}<div class="ix b">${r}<i>${s}</i></div></div>`;
  }

  const DEN = [25000, 5000, 1000, 500, 100, 25, 5];
  const CHIPC = { 5: ['#e1322f', '#a3161a', '#fff'], 25: ['#1fa35a', '#0e6a37', '#fff'], 100: ['#2b2b30', '#0c0c0f', '#ffd866'], 500: ['#8a46d6', '#5a2399', '#fff'], 1000: ['#f3b21f', '#b97a05', '#2a1a05'], 5000: ['#e0569a', '#9c225e', '#fff'], 25000: ['#16a9bd', '#0b6672', '#fff'] };
  const chipLabel = (v) => (v >= 1000 ? v / 1000 + 'K' : String(v));
  // a casino chip drawn in SVG: edge inserts, dashed inner ring, value in the centre and a little shine
  function chipSVG(v, label = true) {
    const [a, b, t] = CHIPC[v] || CHIPC[5];
    const ins = [0, 45, 90, 135, 180, 225, 270, 315].map((r) => `<rect x="45" y="1.5" width="10" height="13" rx="1.5" transform="rotate(${r} 50 50)"/>`).join('');
    return `<svg class="chipsvg" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="52" r="48" fill="rgba(0,0,0,.35)"/>
      <circle cx="50" cy="50" r="48" fill="${a}"/>
      <g fill="#f6f6f2">${ins}</g>
      <circle cx="50" cy="50" r="48" fill="none" stroke="rgba(0,0,0,.28)" stroke-width="2"/>
      <circle cx="50" cy="50" r="33" fill="${b}"/>
      <circle cx="50" cy="50" r="33" fill="none" stroke="#f6f6f2" stroke-width="2.5" stroke-dasharray="5 4"/>
      <circle cx="50" cy="50" r="27" fill="${a}"/>
      ${label ? `<text x="50" y="${chipLabel(v).length > 2 ? 59 : 60}" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-weight="800" font-size="${chipLabel(v).length > 2 ? 22 : 27}" fill="${t}">${chipLabel(v)}</text>` : ''}
      <ellipse cx="38" cy="28" rx="26" ry="13" fill="#fff" opacity=".16" transform="rotate(-25 38 28)"/>
    </svg>`;
  }
  function stackHTML(amount) {
    if (!amount) return '';
    let a = amount; const chips = [];
    for (const d of DEN) while (a >= d && chips.length < 6) { chips.push(d); a -= d; }
    if (!chips.length) chips.push(5);
    chips.reverse();
    return `<div class="stack">${chips.map((d, i) => `<span class="chipw" style="top:${-i * 4}px">${chipSVG(d, i === chips.length - 1)}</span>`).join('')}<span class="amt">${money(amount)}</span></div>`;
  }

  /* ---------------- render ---------------- */
  function render() {
    if (!S || !me) return;
    renderDealer();
    $('seats').innerHTML = G().seats.map((_, i) => seatHTML(i)).join('');
    $('shoeLeft').textContent = S.shoeLeft;
    animateCards();
    bumpBets();
    renderHUD();
    renderPlayers();
    $('myBal').textContent = money(myBal());
    $('footBal').textContent = money(myBal());
    $('footTable').textContent = 'Dr Joker · ' + S.id;
    renderMyHand();
    renderLeaders();
    $('online').textContent = `${S.online.length} online`;
  }

  function renderDealer() {
    const cs = S.dealer.cards;
    const n = cs.length, gap = 46;
    const start = -((n - 1) * gap) / 2 - 33;
    $('dcards').innerHTML = cs.map((c, i) => cardHTML(c, 'd' + i, start + i * gap, 0)).join('');
    const b = $('dtotal');
    if (n && S.dealer.total) {
      const t = S.dealer.total;
      b.hidden = false;
      b.textContent = fmtTotal(t, S.phase === 'payout' || S.phase === 'dealer');
      b.className = 'bubble dealer-bubble' + (t.t > 21 ? ' bust' : '');
    } else b.hidden = true;
  }

  function seatHTML(i) {
    const geo = G(), g = geo.seats[i], st = S.seats[i], mine = st && st.key === me.key;
    const betting = S.phase === 'betting';
    const cls = ['seat', st ? '' : 'empty', mine ? 'mine' : '', mine && i === myIdx() && mySeats().length > 1 ? 'cur' : '', betting ? 'betting' : '', st && !st.connected ? 'off' : ''].join(' ');
    const style = `left:${g.x - geo.sw / 2}px;top:${g.y - geo.oy}px;width:${geo.sw}px;height:${geo.sh}px;transform:rotate(${g.rot}deg);transform-origin:${geo.sw / 2}px ${geo.oy}px`;
    let hands = '';
    if (st && st.hands.length) {
      const small = st.hands.length > 1;
      hands = st.hands.map((h, hi) => handHTML(i, hi, h, small)).join('');
    }
    let side = '';
    if (st && st.side) {
      const wins = [st.side.pp, st.side.t3].filter((x) => x && x.name);
      if (wins.length) side = `<div class="sidewin">${wins.map((w) => esc(w.name) + ' +' + money(w.win)).join(' · ')}</div>`;
    }
    const bets = st ? st.bets : { main: 0, pp: 0, t3: 0 };
    const canTap = mine && betting ? '' : ' tabindex="-1"';
    const spots = `<div class="spots">
      <button class="spot side" data-seat="${i}" data-spot="pp"${canTap} aria-label="Perfect Pairs box ${i + 1}"><span class="lbl">PAIRS</span>${stackHTML(bets.pp)}</button>
      <button class="spot main" data-seat="${i}" data-spot="main"${st ? '' : ` data-sit="${i}"`}${canTap} aria-label="Main bet seat ${i + 1}"><span class="lbl">${bets.main ? '' : i + 1}</span>${stackHTML(bets.main)}</button>
      <button class="spot side" data-seat="${i}" data-spot="t3"${canTap} aria-label="21+3 box ${i + 1}"><span class="lbl">21+3</span>${stackHTML(bets.t3)}</button>
    </div>`;
    let plate;
    if (st) {
      const turn = S.turn && S.turn.seat === i && S.phase === 'playing';
      plate = `<div class="plate">${turn ? '<span class="ring" data-ring></span>' : ''}<b>${esc(st.name)}${st.ready && betting ? ' ✓' : ''}</b><small>${money(st.bal)}</small></div>`;
    } else {
      const canMove = mySeats().length < (cfg.maxSeats || 4);
      plate = canMove ? `<button class="sit-btn" data-sit="${i}">+ SIT</button>` : `<div class="plate empty-p"><small>SEAT ${i + 1}</small></div>`;
    }
    return `<div class="${cls}" style="${style}"><div class="hands">${side}${hands}</div>${spots}${plate}</div>`;
  }

  function handHTML(s, hi, h, small) {
    const active = S.phase === 'playing' && S.turn && S.turn.seat === s && S.turn.hand === hi;
    const cards = h.cards.map((c, ci) => cardHTML(c, `s${s}h${hi}c${ci}`, 8 + ci * 17, 18 - ci * 7)).join('');
    let bub = '';
    if (h.cards.length) {
      const t = h.total;
      const k = h.natural ? 'bj' : t.t > 21 ? 'bust' : t.t === 21 ? 'good' : '';
      bub = `<span class="bubble ${k}">${h.natural ? 'BJ' : fmtTotal(t, !!h.result || h.doubled)}${h.doubled ? ' ×2' : ''}</span>`;
    }
    let res = '';
    if (h.result) {
      const net = h.payout - h.bet;
      const txt = { win: 'WIN +' + money(net), blackjack: 'BLACKJACK +' + money(net), push: 'PUSH', lose: 'LOSE', bust: 'BUST' }[h.result];
      res = `<span class="res ${h.result}">${txt}</span>`;
    }
    return `<div class="hand${small ? ' small' : ''}${active ? ' active' : ''}">${cards}${bub}${res}</div>`;
  }

  function animateCards() {
    if (reduce) { document.querySelectorAll('#stage .card[data-k]').forEach((el) => seen.set(el.dataset.k, el.dataset.st)); return; }
    const sr = $('stage').getBoundingClientRect();
    const present = new Set();
    let delay = 0;
    document.querySelectorAll('#stage .card[data-k]').forEach((el) => {
      const k = el.dataset.k, st = el.dataset.st;
      present.add(k);
      const prev = seen.get(k);
      if (prev === undefined) {
        const r = el.getBoundingClientRect();
        const cx = (r.left - sr.left) / scale, cy = (r.top - sr.top) / scale;
        el.animate(
          [{ transform: `translate(${G().shoe.x - cx}px, ${G().shoe.y - cy}px) rotate(-28deg) scale(.8)`, opacity: 0.85 }, { transform: 'none', opacity: 1 }],
          { duration: 430, delay, easing: 'cubic-bezier(.2,.75,.25,1)', fill: 'backwards' }
        );
        delay += 60;
        dealerGesture();
      } else if (prev === 'down' && st === 'up') {
        el.animate([{ transform: 'perspective(400px) rotateY(90deg)' }, { transform: 'perspective(400px) rotateY(0)' }], { duration: 340, easing: 'ease-out' });
      }
      seen.set(k, st);
    });
    for (const k of [...seen.keys()]) if (!present.has(k)) seen.delete(k);
  }
  let gestureT = 0;
  function dealerGesture() {
    const d = $('dealerFig');
    d.classList.add('deal');
    clearTimeout(gestureT);
    gestureT = setTimeout(() => d.classList.remove('deal'), 380);
  }

  function bumpBets() {
    S.seats.forEach((st, i) => {
      if (!st) { delete prevBets[i]; return; }
      const p = prevBets[i] || {};
      for (const k of ['main', 'pp', 't3']) {
        if ((st.bets[k] || 0) > (p[k] || 0)) {
          const el = document.querySelector(`.spot[data-seat="${i}"][data-spot="${k}"] .stack`);
          if (el && !reduce) el.animate([{ transform: 'translate(-50%,50%) scale(1.25)' }, { transform: 'translate(-50%,50%) scale(1)' }], { duration: 260, easing: 'ease-out' });
        }
      }
      prevBets[i] = { ...st.bets };
    });
  }

  /* ---------------- HUD ---------------- */
  function myNet() {
    let n = null;
    for (const i of mySeats()) { const x = S.seats[i]; if (x.net != null) n = (n || 0) + x.net; }
    return n;
  }
  function statusText() {
    if (!S) return 'Connecting…';
    const seats = mySeats();
    switch (S.phase) {
      case 'betting': return seats.length ? 'Place your bets' : 'Pick a seat to play';
      case 'dealing': return 'Bets closed';
      case 'insurance': return 'Insurance?';
      case 'playing': {
        const t = S.turn && S.seats[S.turn.seat];
        if (!t) return 'Playing';
        return isMe(S.turn.seat) ? 'Make your decision' : `${t.name} is deciding`;
      }
      case 'dealer': return 'Dealer plays';
      case 'payout': {
        const n = myNet();
        if (n != null) return n > 0 ? `You won ${money(n)}` : n < 0 ? `You lost ${money(-n)}` : 'Push — bets returned';
        return 'Next game soon';
      }
    }
    return '';
  }

  function cardsText(cs) {
    return '<span class="ct">' + cs.map((c) => (c ? `<span class="${c.s === 'H' || c.s === 'D' ? 'r' : ''}">${esc(c.r)}${SUIT[c.s] || ''}</span>` : '<span class="hid">?</span>')).join('') + '</span>';
  }
  function canDouble(st, h) { return h.cards.length === 2 && !(h.split && h.cards[0].r === 'A') && st.bal >= h.bet; }
  function canSplit(st, h) { return h.cards.length === 2 && cardVal(h.cards[0]) === cardVal(h.cards[1]) && st.hands.length < 4 && st.bal >= h.bet; }

  function advice(st, h) {
    const upC = S.dealer.cards[0]; if (!upC) return '';
    const u = cardVal(upC) === 1 ? 11 : cardVal(upC);
    const { t, soft } = h.total, D = canDouble(st, h);
    if (canSplit(st, h)) {
      const v = cardVal(h.cards[0]);
      if (v === 1 || v === 8) return 'Split';
      if ((v === 2 || v === 3 || v === 7) && u <= 7) return 'Split';
      if (v === 6 && u <= 6) return 'Split';
      if (v === 9 && u <= 9 && u !== 7) return 'Split';
      if (v === 4 && (u === 5 || u === 6)) return 'Split';
      if (v === 9) return 'Stand';
    }
    if (soft) {
      if (t >= 19) return 'Stand';
      if (t === 18) return u >= 3 && u <= 6 ? (D ? 'Double' : 'Stand') : u <= 8 ? 'Stand' : 'Hit';
      if (t === 17) return u >= 3 && u <= 6 && D ? 'Double' : 'Hit';
      if (t >= 15) return u >= 4 && u <= 6 && D ? 'Double' : 'Hit';
      return u >= 5 && u <= 6 && D ? 'Double' : 'Hit';
    }
    if (t <= 8) return 'Hit';
    if (t === 9) return u >= 3 && u <= 6 && D ? 'Double' : 'Hit';
    if (t === 10) return u <= 9 && D ? 'Double' : 'Hit';
    if (t === 11) return u <= 10 && D ? 'Double' : 'Hit';
    if (t === 12) return u >= 4 && u <= 6 ? 'Stand' : 'Hit';
    if (t <= 16) return u <= 6 ? 'Stand' : 'Hit';
    return 'Stand';
  }

  function renderHUD() {
    const seats = mySeats(), mi = myIdx(), mine = mi >= 0 ? S.seats[mi] : null;
    const el = $('controls');
    const totalBet = seats.reduce((a, i) => {
      const x = S.seats[i];
      return a + (x.hands.length ? x.hands.reduce((s, h) => s + h.bet, 0) + x.bets.pp + x.bets.t3 + (x.ins || 0) : x.bets.main + x.bets.pp + x.bets.t3);
    }, 0);
    $('myBet').textContent = money(totalBet);
    $('footBet').textContent = money(totalBet);
    const bal = myBal();
    let html = '';
    const rnd = (attrs, icon, label, cls = '', dis = false) => `<button class="rnd ${cls}" ${attrs} ${dis ? 'disabled' : ''}><span class="ic">${icon}</span><small>${label}</small></button>`;
    const free = S.seats.map((x, i) => (x ? null : i)).filter((x) => x !== null);
    const canSit = seats.length < (cfg.maxSeats || 4);
    if (!seats.length) {
      html = free.length
        ? `<div class="info-line">Tap <b>+ SIT</b> on the table or pick seats below — you can play up to ${cfg.maxSeats || 4} seats.</div><div class="group seatpick">${free.map((i) => `<button class="btn" data-sit="${i}">Seat ${i + 1}</button>`).join('')}</div>`
        : `<div class="info-line">The table is full — you're watching. Use another table name to open a new one.</div>`;
    } else if (S.phase === 'betting') {
      const total = seats.reduce((a, i) => a + S.seats[i].bets.main + S.seats[i].bets.pp + S.seats[i].bets.t3, 0);
      if (bal < cfg.minBet && !total) {
        html = `<div class="info-line">You're out of chips.</div><div class="group"><button class="btn gold" data-a="rebuy">Get another ${money(cfg.start)}</button><button class="btn" data-a="standUp">Leave seats</button></div>`;
      } else {
        const right = total ? rnd('data-a="double2x"', '×2', 'Double', 'gold') : rnd('data-a="rebet"', '↻', 'Rebet');
        const tabs = seats.length > 1 || (canSit && free.length)
          ? `<div class="seattabs">${seats.map((i) => `<button class="${i === mi ? 'on' : ''}" data-sel="${i}">Seat ${i + 1}</button>`).join('')}${canSit && free.length ? `<button class="add" data-addseat="1">+ Seat</button>` : ''}</div>` : '';
        html = `<div class="ctray">
            ${rnd('data-a="undo"', '↶', 'Undo', '', !total)}
            <div class="rack">${cfg.chips.map((v) => `<button class="${v === chipSel ? 'sel' : ''}" data-chip="${v}" aria-label="Chip ${v}" ${v > bal ? 'disabled' : ''}>${chipSVG(v)}</button>`).join('')}</div>
            ${right}
          </div>
          ${tabs}
          <div class="betnote">Tap a spot to bet <b>${money(chipSel)}</b>${seats.length > 1 ? ' on <b>seat ' + (mi + 1) + '</b>' : ''}</div>
          <div class="mybox">
            ${[['pp', 'PAIRS', 'side'], ['main', 'BET', 'main'], ['t3', '21+3', 'side']].map(([k, l, c]) => `<button class="mspot ${c}${mine.bets[k] ? ' has' : ''}" data-spot="${k}" data-seat="${mi}"><small>${l}</small>${mine.bets[k] ? `<span class="mchip">${chipSVG(DEN.find((d) => mine.bets[k] >= d) || 5)}</span><b>${money(mine.bets[k])}</b>` : '<b class="plus">+</b>'}</button>`).join('')}
          </div>
          <div class="betfoot"><button class="link" data-a="standUp" ${mine.bets.main + mine.bets.pp + mine.bets.t3 ? 'disabled' : ''}>Leave seat ${seats.length > 1 ? mi + 1 : ''}</button></div>`;
      }
    } else if (S.phase === 'insurance' && seats.some((i) => S.seats[i].hands.length)) {
      const open = seats.filter((i) => S.seats[i].hands.length && !S.seats[i].insAnswered);
      const cost = open.reduce((a, i) => a + S.seats[i].hands[0].bet / 2, 0);
      const insured = seats.reduce((a, i) => a + (S.seats[i].ins || 0), 0);
      html = !open.length
        ? `<div class="info-line">${insured ? 'Insured for <b>' + money(insured) + '</b>' : 'No insurance'} · waiting for other players</div>`
        : `<div class="info-line">Dealer shows an Ace. Insurance costs <b>${money(cost)}</b>${open.length > 1 ? ' for ' + open.length + ' seats' : ''} and pays 2:1 if the dealer has blackjack.</div>
           <div class="group acts">${rnd('data-ins="1"', '✓', 'Insure', 'gold', bal < cost)}${rnd('data-ins="0"', '✕', 'No thanks', 'stand')}</div>`;
    } else if (S.phase === 'playing' && isMe(S.turn?.seat)) {
      const box = S.seats[S.turn.seat], h = box.hands[S.turn.hand];
      const vs = `<div class="info-line dup">Seat ${S.turn.seat + 1}: ${cardsText(h.cards)} <b>${fmtTotal(h.total)}</b> &nbsp;·&nbsp; Dealer: ${cardsText(S.dealer.cards)}</div>`;
      const tip = hint ? `<div class="info-line hint">Basic strategy says: <b>${advice(box, h)}</b></div>` : '';
      html = `${vs}${tip}<div class="group acts">
        ${rnd('data-act="double"', '×2', 'Double', 'gold', !canDouble(box, h))}
        ${rnd('data-act="hit"', '+', 'Hit', 'hit')}
        ${rnd('data-act="stand"', '−', 'Stand', 'stand')}
        ${canSplit(box, h) ? rnd('data-act="split"', '⇆', 'Split', 'spl') : ''}</div>`;
    } else {
      const playing = seats.filter((i) => S.seats[i].hands.length);
      const parts = playing.map((i) => `Seat ${i + 1}: ` + S.seats[i].hands.map((h) => cardsText(h.cards) + ' <b>' + fmtTotal(h.total, true) + '</b>').join(' · '));
      if (S.dealer.total) parts.push('Dealer: ' + cardsText(S.dealer.cards) + ' <b>' + fmtTotal(S.dealer.total, true) + '</b>');
      if (!playing.length) parts.push('Sitting this round out — bet next round');
      html = `<div class="info-line${playing.length ? ' dup' : ''}">${parts.join(' &nbsp;·&nbsp; ')}</div>`;
    }
    el.innerHTML = html;
    $('statusText').textContent = statusText();
    $('hud').dataset.phase = S.phase;
    requestAnimationFrame(fit);
  }

  function bigCards(cs) {
    return '<div class="bc">' + cs.map((c) => {
      if (!c) return '<div class="card back"></div>';
      const r = esc(c.r), s = SUIT[c.s] || '', red = c.s === 'H' || c.s === 'D';
      return `<div class="card${red ? ' red' : ''}"><div class="ix">${r}<i>${s}</i></div><div class="pip">${s}</div></div>`;
    }).join('') + '</div>';
  }
  function renderMyHand() {
    const seats = mySeats();
    const blocks = [];
    if (S.dealer.cards.length) {
      const t = S.dealer.total;
      blocks.push(`<div class="mh"><span class="bubble ${t && t.t > 21 ? 'bust' : ''}">${fmtTotal(t, S.phase !== 'playing')}</span>${bigCards(S.dealer.cards)}<small>Dealer</small></div>`);
    }
    for (const i of seats) {
      const box = S.seats[i];
      box.hands.forEach((h, hi) => {
        const active = S.phase === 'playing' && S.turn?.seat === i && S.turn.hand === hi;
        const k = h.natural ? 'bj' : h.total.t > 21 ? 'bust' : h.total.t === 21 ? 'good' : '';
        const res = h.result ? `<span class="res ${h.result}">${{ win: 'WIN +' + money(h.payout - h.bet), blackjack: 'BLACKJACK +' + money(h.payout - h.bet), push: 'PUSH', lose: 'LOSE', bust: 'BUST' }[h.result]}</span>` : '';
        const label = seats.length > 1 || box.hands.length > 1 ? `Seat ${i + 1}${box.hands.length > 1 ? '·' + (hi + 1) : ''}` : esc(box.name);
        blocks.push(`<div class="mh${active ? ' on' : ''}${blocks.length > 2 ? ' sm' : ''}"><span class="bubble ${k}">${h.natural ? 'BJ' : fmtTotal(h.total, !!h.result)}</span>${bigCards(h.cards)}<small>${label}</small>${res}</div>`);
      });
    }
    $('myHand').innerHTML = blocks.join('');
    $('myHand').classList.toggle('many', blocks.length > 3);
  }

  function renderLeaders() {
    const el = $('leaders');
    const list = (S.leaders || []).filter((x) => x.name);
    if (!list.length) { el.hidden = true; return; }
    el.hidden = false;
    const n = el.classList.contains('open') ? 10 : 3;
    el.innerHTML = `<div class="lh">TOP PLAYERS <span>${el.classList.contains('open') ? '▲' : '▼'}</span></div>` + list.slice(0, n).map((x, i) =>
      `<div class="lr${x.key === me.key ? ' me' : ''}"><i class="m${i + 1}">${i + 1}</i><b>${esc(x.name)}</b><span>${money(Math.round(x.bal))}</span></div>`).join('');
  }

  function renderPlayers() {
    $('players').innerHTML = 'At the table: ' + S.online.map((p) => `<b>${esc(p.name)}</b>${p.seat != null ? ' (box ' + (p.seat + 1) + ')' : ''}`).join(', ');
  }

  /* ---------------- input ---------------- */
  const send = (ev, data) => { if (socket) socket.emit(ev, data); };
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled || !me) return;
    Sound.init();
    if (b.dataset.sit != null && !isMe(+b.dataset.sit)) { selSeat = +b.dataset.sit; send('sit', { seat: +b.dataset.sit }); Sound.play('click'); return; }
    if (b.dataset.chip) { chipSel = +b.dataset.chip; Sound.play('chip'); renderHUD(); return; }
    if (b.dataset.target) { target = b.dataset.target; Sound.play('click'); renderHUD(); return; }
    if (b.dataset.sel != null) { selSeat = +b.dataset.sel; Sound.play('click'); render(); return; }
    if (b.dataset.addseat) { const f = S.seats.findIndex((x) => !x); if (f >= 0) { send('sit', { seat: f }); selSeat = f; } return; }
    if (b.dataset.spot) {
      const seat = +b.dataset.seat;
      if (isMe(seat) && S.phase === 'betting') { selSeat = seat; send('bet', { seat, spot: b.dataset.spot, amount: chipSel }); }
      return;
    }
    if (b.dataset.act) { send('act', { a: b.dataset.act }); return; }
    if (b.dataset.ins != null) { send('insure', { yes: b.dataset.ins === '1' }); return; }
    const a = b.dataset.a;
    if (a === 'standUp') send('standUp', S.phase === 'betting' && mySeats().length > 1 ? { seat: myIdx() } : {});
    else if (a) send(a);
  });
  addEventListener('keydown', (e) => {
    if (!S || e.target.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if (S.phase === 'playing' && isMe(S.turn?.seat)) {
      const m = { h: 'hit', s: 'stand', d: 'double', p: 'split' }[k];
      if (m) send('act', { a: m });
    }
  });

  /* ---------------- fx: sounds, voice, banners ---------------- */
  let bannerT = 0;
  function banner(text) {
    const b = $('banner');
    b.hidden = true; void b.offsetWidth;
    b.textContent = text; b.hidden = false;
    clearTimeout(bannerT);
    bannerT = setTimeout(() => (b.hidden = true), 1900);
  }
  function onFx(e) {
    switch (e.t) {
      case 'card': Sound.play('card'); break;
      case 'flip': Sound.play('flip'); break;
      case 'chip': Sound.play('chip'); break;
      case 'shuffle': Sound.play('shuffle'); banner('SHUFFLING'); Sound.say('Shuffling the shoe.'); break;
      case 'nomore': banner('NO MORE BETS'); Sound.say('No more bets.'); break;
      case 'bets': if (mySeats().length) { banner('PLACE YOUR BETS'); Sound.say('Place your bets, please.'); } break;
      case 'turn': if (e.key === me.key) { Sound.play('turn'); if (MODE !== 'port') toast('Your turn'); } break;
      case 'insurance': banner('INSURANCE?'); Sound.say('Insurance?'); if (mySeats().some((i) => S.seats[i].hands.length)) Sound.play('turn'); break;
      case 'peekno': Sound.say('Dealer does not have blackjack.'); break;
      case 'peekbj': break;
      case 'bust': Sound.play('bust'); break;
      case 'side': toast(`${e.name}: ${e.kind}! +${money(e.win)}`, 'big'); Sound.play('big'); Sound.say(e.kind + '!'); break;
      case 'dealerbj': banner('DEALER BLACKJACK'); Sound.say('Dealer has blackjack.'); break;
      case 'dealerbust': banner('DEALER BUSTS'); Sound.say('Dealer busts.'); Sound.play('chips'); break;
      case 'dealertotal': Sound.say(`Dealer has ${e.total}.`); break;
      case 'pnet':
        if (e.key === me.key) {
          if (e.net > 0) { Sound.play('win'); toast(`You win ${money(e.net)}`, 'big'); }
          else if (e.net < 0) Sound.play('lose');
        }
        break;
      case 'join': addSys(`${e.name} joined the table`); break;
      case 'leave': addSys(`${e.name} left`); break;
      case 'rebuy': addSys(`${e.name} topped up their chips`); break;
    }
  }

  function toast(text, kind = '') {
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.textContent = text;
    $('toasts').appendChild(t);
    while ($('toasts').children.length > 3) $('toasts').firstChild.remove();
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 400); }, 2800);
  }

  /* ---------------- timer loop ---------------- */
  function loop() {
    requestAnimationFrame(loop);
  setInterval(() => { const d = new Date(); $('footTime').textContent = '# ' + d.toLocaleTimeString('en-GB'); }, 1000);
    if (!S) return;
    const left = timerEnd ? Math.max(0, timerEnd - performance.now()) : 0;
    const p = timerTotal ? left / timerTotal : 0;
    $('tfill').style.width = (p * 100).toFixed(1) + '%';
    $('tfill').parentElement.classList.toggle('hot', left > 0 && left < 5000);
    const ring = document.querySelector('[data-ring]');
    if (ring) ring.style.setProperty('--p', p.toFixed(3));
    const sec = Math.ceil(left / 1000);
    if (sec !== lastSec) {
      lastSec = sec;
      $('statusText').textContent = statusText();
      $('secs').textContent = left > 0 ? sec : '';
      const mineActive = (S.phase === 'betting' && mySeats().length > 0) || (S.phase === 'playing' && isMe(S.turn?.seat)) || S.phase === 'insurance';
      if (left > 0 && sec <= 5 && mineActive) Sound.play('tick');
    }
  }
  requestAnimationFrame(loop);

  /* ---------------- chat ---------------- */
  function addMsg(m) {
    const lc = $('lastChat'); lc.textContent = ''; const nb = document.createElement('b'); nb.textContent = m.name + ': '; lc.append(nb, document.createTextNode(m.text));
    if ($('chat').hidden) $('chatDot2').hidden = false;
    const p = document.createElement('p');
    const b = document.createElement('b'); b.textContent = m.name + ': ';
    p.append(b, document.createTextNode(m.text));
    pushMsg(p);
    if ($('chat').hidden) $('chatDot').hidden = false;
    Sound.play('click');
  }
  function addSys(text) { const p = document.createElement('p'); p.className = 'sys'; p.textContent = text; pushMsg(p); }
  function pushMsg(p) { const box = $('msgs'); box.appendChild(p); while (box.children.length > 150) box.firstChild.remove(); box.scrollTop = box.scrollHeight; }
  $('chatForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('chatIn').value.trim(); if (v) send('chat', { text: v }); $('chatIn').value = ''; });
  $('btnChat').addEventListener('click', () => { $('chat').hidden = !$('chat').hidden; $('chatDot').hidden = true; if (!$('chat').hidden) $('chatIn').focus(); });
  $('btnChat2').addEventListener('click', () => { $('btnChat').click(); $('chatDot2').hidden = true; });
  $('btnMenu').addEventListener('click', () => ($('info').hidden = false));
  $('btnSound2').addEventListener('click', () => $('btnSound').click());
  $('btnFull2').addEventListener('click', () => $('btnFull').click());
  $('leaders').addEventListener('click', () => { $('leaders').classList.toggle('open'); if (S) renderLeaders(); });
  $('chatClose').addEventListener('click', () => ($('chat').hidden = true));

  /* ---------------- settings ---------------- */
  $('btnInfo').addEventListener('click', () => ($('info').hidden = false));
  $('infoClose').addEventListener('click', () => ($('info').hidden = true));
  $('info').addEventListener('click', (e) => { if (e.target === $('info')) $('info').hidden = true; });
  const bindOpt = (id, key) => { const c = $(id); c.checked = !!Sound.opts[key]; c.addEventListener('change', () => Sound.set(key, c.checked)); };
  bindOpt('optSfx', 'sfx'); bindOpt('optVoice', 'voice'); bindOpt('optAmb', 'amb');
  $('optHint').checked = hint;
  $('optHint').addEventListener('change', (e) => { hint = e.target.checked; try { localStorage.setItem('arza-hint', hint ? '1' : '0'); } catch {} if (S) renderHUD(); });
  const fsOK = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
  if (!fsOK || matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches) { $('btnFull').hidden = true; $('btnFull2').hidden = true; }
  $('btnFull').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      else await (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen).call(document.documentElement, { navigationUI: 'hide' });
    } catch {}
    setTimeout(fit, 300);
  });
  const syncMute = () => document.querySelectorAll('.waves').forEach((w) => (w.style.opacity = Sound.opts.muted ? 0.15 : 1));
  $('btnSound').addEventListener('click', () => { Sound.init(); Sound.set('muted', !Sound.opts.muted); syncMute(); });
  syncMute();
})();
