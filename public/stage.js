// The live stage: a rendered concert stage. Video plays on its big screen; until then the screen moves with the sound.
window.Stage = (root, o = {}) => {
  const scene = root.querySelector('.scene'), cv = root.querySelector('#scr'), fx = root.querySelector('#fx'), still = matchMedia('(prefers-reduced-motion:reduce)').matches;
  let run = true, close = false, raf, bits = [], glow = 0, t0 = performance.now(), last = t0, lv = 0; const bpm = o.bpm || 112, vals = new Float32Array(40);
  function fit() {
    const W = root.clientWidth, H = root.clientHeight, tall = W / H < .8, w = Math.max(tall ? W * (close ? 1.75 : 2.3) : W * (close ? 1.75 : 1.12), tall ? 0 : H * 1.6 * (close ? 1.7 : 1.12)), h = w / 1.6;
    scene.style.width = w + 'px'; scene.style.height = h + 'px'; scene.style.marginLeft = -w / 2 + 'px'; scene.style.top = Math.min(0, H * (tall ? .33 : .45) - h * .5) + 'px';
    const d = Math.min(devicePixelRatio || 1, 2); fx.width = W * d; fx.height = H * d; if (cv) { cv.width = cv.clientWidth * d; cv.height = cv.clientHeight * d; } paint(performance.now());
  }
  function paint(n) {
    const t = (n - t0) / 1000, dt = Math.min(.05, (n - last) / 1000); last = n; const l = Sound.level(), beat = (1 - (t * bpm / 60) % 1) ** 2; lv += (l - lv) * .3; glow *= .95;
    if (cv) {
      const x = cv.getContext('2d'), W = cv.width, H = cv.height, g = x.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#161619'); g.addColorStop(1, '#34343c'); x.fillStyle = g; x.fillRect(0, 0, W, H);
      const N = vals.length, bw = W / N; for (let i = 0; i < N; i++) { const m = Math.abs(i - N / 2 + .5) / (N / 2), wave = .5 + .5 * Math.sin(i * .7 + t * 2.1) * Math.sin(i * .31 - t * 1.3), v = (.1 + wave * .42 + (Sound.on ? lv * .5 + beat * .18 : .06)) * (1 - m * .55); vals[i] += (v - vals[i]) * (still ? 1 : .2); const h = Math.max(bw * .5, vals[i] * H * .8); x.fillStyle = i % 5 === 2 ? '#f1f3f8' : m > .6 ? '#a9adb9' : '#ccb07c'; x.beginPath(); x.roundRect(i * bw + bw * .22, (H - h) / 2, bw * .56, h, bw * .28); x.fill(); }
    }
    const f = fx.getContext('2d'); f.clearRect(0, 0, fx.width, fx.height); const pulse = (Sound.on ? beat * .1 : 0) + glow * .22; if (pulse > .01) { f.fillStyle = `rgba(204,176,124,${Math.min(.3, pulse)})`; f.fillRect(0, 0, fx.width, fx.height); }
    bits = bits.filter(b => (b.a -= dt * b.k) > 0); for (const b of bits) { b.v += 380 * dt * b.g; b.x += b.u * dt; b.y += b.v * dt; b.u *= .985; b.r += dt * 6; f.save(); f.globalAlpha = Math.min(1, b.a * 1.6); f.translate(b.x, b.y); f.rotate(b.r); f.fillStyle = b.c; b.s < 5 ? (f.beginPath(), f.arc(0, 0, b.s, 0, 7), f.fill()) : f.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2); f.restore(); }
  }
  const C = ['#ccb07c', '#f1f3f8', '#8f929d', '#c6c9d2'], loop = n => { if (!run) return; if (!document.hidden) paint(n); raf = requestAnimationFrame(loop); };
  const ro = new ResizeObserver(fit); ro.observe(root); fit(); if (!still) raf = requestAnimationFrame(loop);
  return {
    view() { close = !close; fit(); return close; }, stop() { run = false; cancelAnimationFrame(raf); ro.disconnect(); },
    cheer(n = .2) { glow = Math.min(1, glow + n); if (still || n < .25) return; for (let i = 0; i < 26; i++) bits.push({ x: Math.random() * fx.width, y: -10, u: (Math.random() - .5) * 120, v: 60 + Math.random() * 160, g: .35, r: Math.random() * 6, s: 8 + Math.random() * 10, a: 1, k: .38, c: C[i % 4] }); if (bits.length > 500) bits.splice(0, bits.length - 500); },
    fire() { if (still) return; for (let k = 0; k < 7; k++) setTimeout(() => { if (!run) return; glow = 1; const x = fx.width * (.12 + Math.random() * .76), y = fx.height * (.1 + Math.random() * .3); for (let i = 0; i < 90; i++) { const a = Math.random() * 7, s = Math.sqrt(Math.random()) * 520; bits.push({ x, y, u: Math.cos(a) * s, v: Math.sin(a) * s, g: .5, r: 0, s: 2 + Math.random() * 2.8, a: 1, k: .55, c: C[(k + i % 2) % 4] }); } }, k * 520); },
  };
};
// The listening room and TV: a gold and silver wave that moves with the show.
window.Waves = (cv, o = {}) => {
  let run = true, raf, on = o.on || (() => Sound.on), k = 0; const still = matchMedia('(prefers-reduced-motion:reduce)').matches, bpm = o.bpm || 112, t0 = performance.now(), G = ['#ccb07c', '#d3d5dc', '#f1f3f8', '#8f929d'];
  function draw(n) {
    const d = Math.min(devicePixelRatio || 1, 2), W = cv.width = cv.clientWidth * d, H = cv.height = cv.clientHeight * d, x = cv.getContext('2d'), t = (n - t0) / 1000, N = Math.max(28, Math.min(96, W / d / 11 | 0)), bw = W / N, beat = (1 - (t * bpm / 60) % 1) ** 2, l = Sound.level(); k += ((on() ? 1 : .22) - k) * (still ? 1 : .06);
    for (let i = 0; i < N; i++) { const m = Math.abs(i - N / 2 + .5) / (N / 2), v = (.12 + .34 * (.5 + .5 * Math.sin(i * .55 + t * 2.2) * Math.sin(i * .23 - t * 1.4)) + .2 * beat * (1 - m) + .3 * l) * (1 - m * .6) * k + .015, h = Math.max(bw * .45, v * H); x.fillStyle = i % 6 === 2 ? G[2] : i % 3 ? G[0] : G[m > .55 ? 3 : 1]; x.beginPath(); x.roundRect(i * bw + bw * .24, (H - h) / 2, bw * .52, h, bw * .26); x.fill(); }
  }
  const loop = n => { if (!run) return; if (!document.hidden) draw(n); raf = requestAnimationFrame(loop); }, ro = new ResizeObserver(() => draw(performance.now())); ro.observe(cv); if (!still) raf = requestAnimationFrame(loop);
  return { stop() { run = false; cancelAnimationFrame(raf); ro.disconnect(); }, cheer() { k = Math.min(1.5, k + .25); }, fire() { k = 1.8; }, view() {} };
};
