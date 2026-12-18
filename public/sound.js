/* Arza Live — all sounds are synthesised with Web Audio, so there are no audio files to host. */
(function () {
  let ctx = null, master = null, sfxBus = null, ambBus = null, ambNode = null;
  const opts = { sfx: true, voice: true, amb: true, muted: false };
  try { Object.assign(opts, JSON.parse(localStorage.getItem('arza-sound') || '{}')); } catch {}
  const saveOpts = () => { try { localStorage.setItem('arza-sound', JSON.stringify(opts)); } catch {} };

  function init() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = new AC();
    master = ctx.createGain(); master.gain.value = opts.muted ? 0 : 0.9; master.connect(ctx.destination);
    sfxBus = ctx.createGain(); sfxBus.gain.value = opts.sfx ? 1 : 0; sfxBus.connect(master);
    ambBus = ctx.createGain(); ambBus.gain.value = 0; ambBus.connect(master);
    startAmbience();
  }

  function noiseBuffer(sec, brown) {
    const len = Math.floor(ctx.sampleRate * sec), b = ctx.createBuffer(1, len, ctx.sampleRate), d = b.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      if (brown) { last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5; } else d[i] = w;
    }
    return b;
  }
  function noise(dur, freq, q, gain, when = 0, type = 'bandpass') {
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const src = ctx.createBufferSource(); src.buffer = noiseBuffer(dur + 0.05);
    const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = ctx.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(sfxBus); src.start(t); src.stop(t + dur + 0.05);
  }
  function tone(freq, dur, type = 'sine', gain = 0.2, when = 0, attack = 0.005) {
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator(); o.type = type; o.frequency.setValueAtTime(freq, t);
    const g = ctx.createGain(); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain, t + attack); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(sfxBus); o.start(t); o.stop(t + dur + 0.05);
  }

  function startAmbience() {
    // soft room murmur: brown noise through a low-pass, slowly breathing
    const src = ctx.createBufferSource(); src.buffer = noiseBuffer(4, true); src.loop = true;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 520;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
    const lg = ctx.createGain(); lg.gain.value = 140; lfo.connect(lg); lg.connect(f.frequency);
    src.connect(f); f.connect(ambBus); src.start(); lfo.start();
    ambNode = src;
    ambBus.gain.setTargetAtTime(opts.amb ? 0.05 : 0, ctx.currentTime, 0.8);
    // a distant chip clink every now and then
    setInterval(() => { if (opts.amb && Math.random() < 0.35) { const v = 0.015 + Math.random() * 0.02; tone(3200 + Math.random() * 900, 0.08, 'sine', v); tone(4300 + Math.random() * 600, 0.06, 'sine', v * 0.7, 0.05); } }, 2600);
  }

  const S = {
    card() { noise(0.07, 2600, 0.9, 0.5); noise(0.04, 5200, 1.5, 0.18, 0.02); },
    flip() { noise(0.12, 1800, 0.8, 0.45); noise(0.05, 4200, 1.2, 0.2, 0.06); },
    chip() { tone(3400, 0.09, 'sine', 0.16); tone(4550, 0.07, 'sine', 0.11, 0.035); noise(0.03, 6000, 2, 0.12); },
    chips() { for (let i = 0; i < 5; i++) { const w = i * 0.045 + Math.random() * 0.02; tone(3000 + Math.random() * 1600, 0.08, 'sine', 0.1, w); } },
    shuffle() { for (let i = 0; i < 26; i++) noise(0.05, 2200 + Math.random() * 1500, 1, 0.25, i * 0.06); },
    turn() { tone(880, 0.5, 'sine', 0.18); tone(1320, 0.6, 'sine', 0.1, 0.09); },
    tick() { tone(1500, 0.04, 'square', 0.04); },
    win() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.35, 'triangle', 0.16, i * 0.08)); },
    big() { [523, 659, 784, 1047, 1319, 1568].forEach((f, i) => tone(f, 0.5, 'triangle', 0.18, i * 0.07)); setTimeout(() => S.chips(), 450); },
    lose() { tone(330, 0.25, 'sine', 0.12); tone(247, 0.4, 'sine', 0.1, 0.16); },
    bust() { tone(220, 0.18, 'sawtooth', 0.06); tone(165, 0.35, 'sawtooth', 0.05, 0.12); },
    click() { tone(900, 0.03, 'square', 0.04); },
  };

  let voice = null;
  function pickVoice() {
    const vs = window.speechSynthesis ? speechSynthesis.getVoices() : [];
    voice = vs.find((v) => /en-GB/i.test(v.lang) && /female|Serena|Kate|Libby|Sonia|Google UK English Female/i.test(v.name))
      || vs.find((v) => /en-GB/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || null;
  }
  if (window.speechSynthesis) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
  function say(text) {
    if (!opts.voice || opts.muted || !window.speechSynthesis) return;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      if (voice) u.voice = voice;
      u.rate = 1.02; u.pitch = 1.08; u.volume = 0.9;
      speechSynthesis.speak(u);
    } catch {}
  }

  window.Sound = {
    init,
    play(name) { if (!ctx || opts.muted || !opts.sfx) return; try { S[name] && S[name](); } catch {} },
    say,
    opts,
    set(k, v) {
      opts[k] = v; saveOpts();
      if (!ctx) return;
      const t = ctx.currentTime;
      if (k === 'muted') master.gain.setTargetAtTime(v ? 0 : 0.9, t, 0.05);
      if (k === 'sfx') sfxBus.gain.setTargetAtTime(v ? 1 : 0, t, 0.05);
      if (k === 'amb') ambBus.gain.setTargetAtTime(v ? 0.05 : 0, t, 0.3);
      if (k === 'muted' && v && window.speechSynthesis) speechSynthesis.cancel();
    },
  };
})();
