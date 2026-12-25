// Sound check: an original log-drum groove made live in the browser. It plays when no stream is on air.
window.Sound = (() => {
  let ac, out, an, data, timer, step = 0, next = 0, bpm = 112, noise, on = false, wet;
  const hz = n => 440 * 2 ** ((n - 69) / 12);
  const chords = [[53, 60, 63, 67, 70], [49, 56, 60, 63, 68], [51, 58, 62, 65, 70], [48, 55, 58, 63, 67]], log = { 3: 0, 6: 0, 7: 12, 10: 0, 13: 7, 14: 3 };
  function make() {
    ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
    const comp = ac.createDynamicsCompressor(); comp.threshold.value = -14; comp.ratio.value = 3; comp.attack.value = .006; comp.release.value = .16;
    out = ac.createGain(); an = ac.createAnalyser(); an.fftSize = 512; an.smoothingTimeConstant = .72; data = new Uint8Array(256); out.connect(comp).connect(an).connect(ac.destination);
    const len = ac.sampleRate * 2.2, ir = ac.createBuffer(2, len, ac.sampleRate); for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3.2; }
    const rv = ac.createConvolver(); rv.buffer = ir; wet = ac.createGain(); wet.gain.value = .32; wet.connect(rv).connect(out);
    noise = ac.createBuffer(1, ac.sampleRate, ac.sampleRate); const n = noise.getChannelData(0); for (let i = 0; i < n.length; i++) n[i] = Math.random() * 2 - 1;
  }
  const env = (t, peak, dur, a = .004) => { const g = ac.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(peak, t + a); g.gain.exponentialRampToValueAtTime(.0008, t + dur); return g; };
  function osc(type, f, t, dur, peak, to, a) { const o = ac.createOscillator(), g = env(t, peak, dur, a); o.type = type; if (Array.isArray(f)) { o.frequency.setValueAtTime(f[0], t); o.frequency.exponentialRampToValueAtTime(f[1], t + f[2]); } else o.frequency.value = f; o.connect(g); to.forEach(d => g.connect(d)); o.start(t); o.stop(t + dur + .05); }
  function hiss(t, dur, peak, fq, pan) { const s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = env(t, peak, dur, .002), p = ac.createStereoPanner(); s.buffer = noise; f.type = 'highpass'; f.frequency.value = fq; p.pan.value = pan; s.connect(f).connect(g).connect(p).connect(out); s.start(t, Math.random() * .8, dur + .05); }
  function play(s, t) {
    const b = s % 16, bar = Math.floor(s / 16), c = chords[bar % 4], full = bar % 16 > 1;
    if (b % 4 === 0) osc('sine', [118, 46, .09], t, .3, .62, [out]);
    hiss(t, b % 4 === 2 ? .09 : .035, b % 4 === 2 ? .075 : .036, 7600, b % 2 ? .35 : -.3);
    if (b === 4 || b === 12) { hiss(t, .13, .11, 1900, .08); osc('triangle', [320, 190, .05], t, .09, .12, [out, wet]); }
    if (full && log[b] !== undefined) { const f = hz(c[0] - 12 + log[b]); osc('sine', [f * 1.9, f, .045], t, .42, .56, [out]); osc('triangle', [f * 2.4, f * 1.01, .03], t, .16, .15, [out]); }
    if (b === 0 || b === 6 || b === 11) c.slice(1).forEach((n, i) => { osc('sine', hz(n), t + i * .006, b ? .5 : 1.6, .062, [out, wet], .012); osc('sine', hz(n + 12), t, .35, .018, [wet], .004); });
    if (bar % 8 > 3 && [2, 5, 9, 12].includes(b)) osc('triangle', hz(c[(b + bar) % 4 + 1] + 12), t, .5, .045, [out, wet], .01);
  }
  const tick = () => { while (next < ac.currentTime + .3) { play(step++, next); next += 60 / bpm / 4 * (step % 2 ? 1.08 : .92); } };
  return {
    get on() { return on; },
    async start(b) { if (!ac) make(); await ac.resume(); bpm = b || 112; if (on) return; on = true; step = 0; next = ac.currentTime + .08; out.gain.cancelScheduledValues(0); out.gain.setTargetAtTime(.9, ac.currentTime, .1); tick(); timer = setInterval(tick, 90); },
    stop() { if (!on) return; on = false; clearInterval(timer); out.gain.setTargetAtTime(0, ac.currentTime, .08); },
    volume(v) { if (ac) out.gain.setTargetAtTime(on ? .9 * v : 0, ac.currentTime, .05); },
    level() { if (!on) return 0; an.getByteFrequencyData(data); let s = 0; for (let i = 1; i < 6; i++) s += data[i]; return Math.min(1, s / 1150); },
  };
})();
