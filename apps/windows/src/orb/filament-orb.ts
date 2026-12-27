// The Jarvis orb, filament design: a hot core of swirling filaments inside a ball of orbiting streaks (orbits tilted
// every way, nearer streaks brighter, fine dust at the round edge). The drawing is the design system's `orb2.js`,
// kept line for line so the two stay the same picture; only the canvas and colour plumbing live in `JarvisOrb.tsx`.
// Windows adds one thing, the wake (`OrbFrame.wake`); without it the drawing is the design's, unchanged.
// Under about 52 px it drops its guides, and under about 28 px it is close to a glowing dot.
/* eslint-disable */
// @ts-nocheck
import type { JarvisOrbState } from "./orb-state";

type Rgb = [number, number, number];
export type OrbColours = { ink: Rgb; accent: Rgb; caution: Rgb; critical: Rgb };
export type OrbFrame = {
  /** CSS pixels of the square the orb is drawn in. */
  size: number;
  state: JarvisOrbState;
  /** 0..1 voice level for listening and speaking; undefined plays a simulated voice. */
  level?: number;
  /** A still picture of the state. */
  still: boolean;
  /** False stops the reaction to the voice while listening. */
  mic?: boolean;
  /** Seconds since the orb was woken; undefined at rest. */
  wake?: number;
  colours: OrbColours;
};

export const ORB_WAKE_SECONDS = 1.6;

/** The wake in one place: the filaments gather, the core ignites, they radiate, a light wave crosses and all settles. */
export function orbWake(seconds: number) {
  const s = Math.max(0, seconds), clamp = (v: number) => Math.min(1, Math.max(0, v)), ease = (v: number) => { const x = clamp(v); return x * x * (3 - 2 * x); };
  const settle = 1 - ease((s - 1.15) / (ORB_WAKE_SECONDS - 1.15));
  const u = clamp((s - .28) / .85);
  return {
    gather: s < .24 ? ease(s / .24) : 1 - ease((s - .24) / .2),
    ignite: (s < .2 ? 0 : s < .34 ? ease((s - .2) / .14) : Math.exp(-(s - .34) * 3)) * settle,
    radiate: Math.sin(Math.PI * clamp((s - .3) / 1.05)) * settle,
    /** How far the light wave has travelled, 0 at the core to 1 at the rim, and how bright it still is. */
    wave: 1 - (1 - u) * (1 - u),
    waveAlpha: u > 0 && u < 1 ? 1 - u : 0,
  };
}

  function rng(s) { return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  var R = rng(1207), P = [], N = 1150, i, ORB = [.34, .42, .5, .6, .68, .76, .9, .96];
  for (i = 0; i < N; i++) {
    var u = R(), band = u < .22 ? 0 : u < .5 ? 1 : u < .8 ? 2 : 3;
    var r = band === 0 ? .04 + R() * .25 : band === 1 ? .3 + R() * .26 : band === 2 ? .56 + R() * .26 : .86 + R() * .12;
    if (band > 0 && R() < .62) r = ORB[(band === 1 ? 0 : band === 2 ? 3 : 6) + ((R() * (band === 3 ? 2 : 3)) | 0)] + (R() - .5) * .014;
    var inc = band === 0 ? R() * 3.1416 : R() < (band === 3 ? .3 : .14) ? (R() - .5) * .3 : (R() - .5) * 2.5;
    var dir = (band === 2 ? -1 : 1) * (R() < .14 ? -1 : 1);
    P.push({ r: r, inc: inc, om: R() * 6.2832, ph: R() * 6.2832, w: dir * (.22 + R() * .45) / Math.sqrt(r + .12),
      len: band === 0 ? .5 + R() * 1.7 : .03 + R() * R() * .55, b: .3 + R() * .7, k: R(), g: i % 12, band: band,
      tick: band > 0 && R() < .13, lw: .55 + R() * .9 });
  }
  var DUST = []; for (i = 0; i < 1500; i++) { var dy0 = 1 - 2 * (i + .5) / 1500, dq0 = Math.sqrt(1 - dy0 * dy0), da0 = i * 2.399963; DUST.push([Math.cos(da0) * dq0, dy0, Math.sin(da0) * dq0, .3 + R() * .7]); }
  function mix(a, b, t) { t = t < 0 ? 0 : t > 1 ? 1 : t; return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function rgba(c, a) { return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + (a < 0 ? 0 : a > 1 ? 1 : a).toFixed(3) + ')'; }
  function follow(cur, goal, dt, up, down) { return cur + (goal - cur) * (1 - Math.exp(-(goal > cur ? up : down) * dt)); }
  /*            spin  len  core order turb alpha spread */
  var S = {
    off:          [.12, .45, 0,   .2,  0,   .22, .92],
    idle:         [.42, 1,   .55, .15, .1,  .8,  1],
    connecting:   [1.1, 1.7, .25, .6,  .1,  .55, .96],
    listening:    [.3,  .85, .45, .35, 0,   .9,  1],
    thinking:     [1.2, 1.8, .9,  0,   .35, .9,  .97],
    acting:       [1.3, 1.2, .8,  .3,  .15, .95, 1],
    speaking:     [.5,  1.1, .75, .92, 0,   .95, 1],
    reconnecting: [.6,  .9,  .2,  .5,  .1,  .7,  .98],
    error:        [.03, .5,  .25, .2,  0,   .75, .98]
  }, KEYS = ['spin', 'len', 'core', 'order', 'turb', 'alpha', 'spread'];


/** A painter for one canvas. Call `paint` once per frame with the seconds since the last one. */
export function createOrbPainter(ctx: CanvasRenderingContext2D) {
  var q = null, W = { listen: 0, think: 0, act: 0, speak: 0, err: 0, conn: 0, recon: 0 }, lvl = 0, t = 0, T = 0, L = 0, drawn = 0, i;
  return function paint(frame: OrbFrame, elapsed: number) {
      var dt = Math.min(.05, elapsed), st = frame.state === 'tool' ? 'acting' : frame.state, goalS = S[st] || S.idle, k, j;
      var ms = frame.still ? 0 : 1, col = { ink: frame.colours.ink, acc: frame.colours.accent, cau: frame.colours.caution, cri: frame.colours.critical };
      var goal = { listen: st === 'listening', think: st === 'thinking', act: st === 'acting', speak: st === 'speaking', err: st === 'error', conn: st === 'connecting', recon: st === 'reconnecting' };
      var snap = ms === 0 || !q || !drawn;
      if (!q) q = {};
      for (j = 0; j < KEYS.length; j++) q[KEYS[j]] = snap ? goalS[j] : follow(q[KEYS[j]], goalS[j], dt, 3.2, 3.2);
      for (k in W) W[k] = snap ? (goal[k] ? 1 : 0) : follow(W[k], goal[k] ? 1 : 0, dt, 5, 4);
      if (ms === 0) { dt = 0; t = 2.6; T = 2.6; } else if (snap && !drawn) { t = 2.6; T = 2.6; }
      var wk = ms === 0 || frame.wake === undefined ? null : orbWake(frame.wake);
      t += dt; T += dt * q.spin * (wk ? 1 + 3 * wk.gather + 1.6 * wk.radiate : 1);
      var target = 0, voiced = st === 'speaking' || st === 'listening';
      if (frame.level === undefined) { var v = Math.sin(t * 4.6) * Math.sin(t * 1.7 + 1) + .3 * Math.sin(t * 8.3) + .25; target = voiced ? Math.max(.04, Math.min(1, v * .9 + .3)) : 0; } else target = frame.level || 0;
      lvl = ms === 0 ? (voiced ? .62 : 0) : follow(lvl, target, dt, 12, 5); if (frame.mic === false && st === 'listening') lvl = 0;
      // The phase of the listening shimmer grows by the time step at the speed the level gives. Multiplying the whole elapsed
      // time by the level made every change of level jump the phase, more the longer the orb had run.
      if (ms === 0 || snap && !drawn) L = t * (2.2 + lvl * 2.5); else L += dt * (2.2 + lvl * 2.5);
      var w = frame.size, h = frame.size;
      ctx.clearRect(0, 0, w, h);
      var dark = col.ink[0] * .3 + col.ink[1] * .59 + col.ink[2] * .11 > 128;
      var tone = mix(mix(col.acc, col.cau, W.recon), col.cri, W.err);
      var hot = dark ? mix(tone, [255, 232, 176], .55) : mix(tone, col.ink, .5);
      var cx = w / 2, cy = h / 2, Rp = Math.min(w, h) / 2 * .93, tiny = Rp < 26, small = Rp < 70, step = tiny ? 6 : small ? 2 : 1;
      var lwS = Math.max(.75, Rp / 118) * (tiny ? 1.25 : small ? 1.2 : 1), aS = (dark ? 1 : 1.15) * (tiny ? .8 : small ? 1.2 : 1);
      var ga = Math.sin(t * .21) * .95 * (1 - q.order * q.order), cgT = Math.cos(ga), sgT = Math.sin(ga), cg = 1, sg = 0, shake = 0;
      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'; ctx.lineCap = 'round';

      /* core light */
      var cl = q.core * (1 + W.speak * lvl * .25), gr = Rp * (.36 + .05 * W.think);
      if (wk) { cl *= 1 - .5 * wk.gather + 1.8 * wk.ignite; gr *= 1 + .7 * wk.ignite; }
      if (cl > .01) { var g = ctx.createRadialGradient(cx, cy, 0, cx, cy, gr); cl *= tiny ? .35 : small ? .6 : 1; g.addColorStop(0, rgba(hot, (dark ? .42 : .2) * cl)); g.addColorStop(.35, rgba(tone, (dark ? .2 : .1) * cl)); g.addColorStop(1, rgba(tone, 0)); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, gr, 0, 6.2832); ctx.fill(); }
      /* wake: the core ignites */
      if (wk && wk.ignite > .02) { var fr0 = Rp * (.14 + .2 * wk.ignite), fg = ctx.createRadialGradient(cx, cy, 0, cx, cy, fr0), white = mix(hot, [255, 255, 255], dark ? .7 : 0); fg.addColorStop(0, rgba(white, .95 * wk.ignite)); fg.addColorStop(.4, rgba(hot, .5 * wk.ignite)); fg.addColorStop(1, rgba(tone, 0)); ctx.fillStyle = fg; ctx.beginPath(); ctx.arc(cx, cy, fr0, 0, 6.2832); ctx.fill(); }

      function pos(a, r, ci, si, co, so, out) { var x0 = Math.cos(a) * r, y0 = Math.sin(a) * r, y1 = y0 * ci, z1 = y0 * si, x2 = x0 * co - y1 * so, y2 = x0 * so + y1 * co, x3 = x2 * cg + z1 * sg, z3 = -x2 * sg + z1 * cg, s = 1 / (1 - z3 * .3); out[0] = cx + shake + x3 * s * Rp; out[1] = cy + y2 * s * Rp; out[2] = z3; }
      var A = [0, 0, 0], B = [0, 0, 0], p, a, r, inc, ci, si, co, so, len, al, c, n, m;

      /* orbit guides: faint broken rings */
      if (!tiny) for (j = 0; j < ORB.length; j++) { if (small && j % 2) continue; inc = (j === 7 ? .05 : j === 6 ? 1.35 : .35 + j * .21) * (1 - q.order); ci = Math.cos(inc); si = Math.sin(inc); co = Math.cos(j * 1.9); so = Math.sin(j * 1.9); cg = cgT; sg = sgT; r = ORB[j] * q.spread * (wk ? 1 - .24 * wk.gather + .04 * wk.radiate : 1); var wv = W.speak * lvl * (j > 5 ? .035 : .11), wf = 5 + j % 3 * 2, wp = t * (j % 2 ? 3.1 : -2.6) + j;
        var a0 = T * (j % 2 ? -.3 : .22) + j, gap = j % 3 === 0 ? 4.6 : 5.6; ctx.strokeStyle = rgba(tone, (j > 5 ? .3 : .16) * q.alpha * aS * (W.recon ? 1 - W.recon * .6 * (Math.sin(t * 5 + j * 1.7) > 0 ? 1 : 0) : 1)); ctx.lineWidth = lwS * (j > 5 ? .8 : .6); ctx.beginPath();
        for (m = 0; m <= 40; m++) { pos(a0 + m / 40 * gap, r * (1 + wv * Math.sin((a0 + m / 40 * gap) * wf + wp) * Math.sin((a0 + m / 40 * gap) * 2 + wp * .4)), ci, si, co, so, A); if (m) ctx.lineTo(A[0], A[1]); else ctx.moveTo(A[0], A[1]); } ctx.stroke();
        if (j % 2 === 0 || j === 7) { ctx.strokeStyle = rgba(mix(tone, hot, .4), .62 * q.alpha * aS * (1 - W.err * .5) * (1 - W.recon * .5)); ctx.lineWidth = lwS * 1.5; ctx.beginPath(); var a1 = T * (j % 4 ? .55 : -.4) + j * 2.3, sp = .5 + .35 * q.len; for (m = 0; m <= 12; m++) { pos(a1 + m / 12 * sp, r, ci, si, co, so, A); if (m) ctx.lineTo(A[0], A[1]); else ctx.moveTo(A[0], A[1]); } ctx.stroke(); } }

      /* the round edge: fine dust on the sphere, seen only where the surface turns away */
      if (!tiny) for (i = 0; i < DUST.length; i += small ? 4 : 1) { var du = DUST[i], ya = T * .12, dx = du[0] * Math.cos(ya) + du[2] * Math.sin(ya), dz = -du[0] * Math.sin(ya) + du[2] * Math.cos(ya), limb = 1 - Math.abs(dz); limb *= limb * limb; if (limb < .05) continue;
        ctx.fillStyle = rgba(tone, limb * du[3] * .55 * q.alpha * aS * (1 - W.err * .5)); ctx.beginPath(); ctx.arc(cx + dx * Rp * q.spread, cy + du[1] * Rp * q.spread, lwS * (.35 + du[3] * .4), 0, 6.2832); ctx.fill(); }
      for (i = 0; i < N; i += step) {
        p = P[i]; a = p.ph + p.w * T; r = p.r * q.spread; cg = cgT; sg = sgT;
        inc = p.inc * (1 - q.order * (p.band ? 1 : .35)); ci = Math.cos(inc); si = Math.sin(inc); co = Math.cos(p.om); so = Math.sin(p.om);
        var inflow = 0;
        if (W.speak > .01 && p.band > 0) { var wj = (p.r * 50 | 0) % 3; r *= 1 + W.speak * lvl * (p.band === 3 ? .035 : .11) * Math.sin(a * (5 + wj * 2) + t * (wj % 2 ? 3.1 : -2.6) + wj) * Math.sin(a * 2 + t); }
        if (q.turb > .01) r *= 1 + q.turb * .09 * Math.sin(t * 2.6 * p.b + p.ph * 5);
        al = p.b * q.alpha * aS;
        if (W.listen > .01 && p.band > 0) { var lw2 = .5 + .5 * Math.sin(p.r * 13 + L); al *= 1 - W.listen * .55 + W.listen * (.35 + lvl * 1.5) * lw2 * lw2 * lw2; }
        if (W.recon > .01) al *= 1 - W.recon * .85 * (Math.sin(t * 5 + p.g * 1.7) > 0 ? 1 : 0);
        if (W.err > .01) al *= 1 - W.err * (p.g % 3 ? .7 : 0) - W.err * (((a % 6.2832) + 6.2832) % 6.2832 < 1.5 ? .9 : 0);
        if (W.conn > .01) { var d = ((a - t * 2.2) % 6.2832 + 6.2832) % 6.2832; al *= 1 - W.conn * .75 * Math.min(1, d / 4.2); }
        /* wake: drawn into the core, thrown back out, and lit as the wave passes */
        if (wk) { if (p.band) r *= 1 - .34 * wk.gather + (p.band > 1 ? .05 : .02) * wk.radiate; var dw = (p.r - (.08 + .92 * wk.wave)) / .09; al *= 1 + 2.2 * wk.waveAlpha * Math.exp(-dw * dw) + .35 * wk.radiate; }
        c = p.band === 0 ? hot : mix(tone, hot, p.b * p.b * .4); if (p.band === 0) al *= (.25 + q.core * .85) * (tiny ? .45 : small ? .7 : 1); else al *= 1.6;
        ctx.lineWidth = p.lw * lwS;
        /* acting: one group after another is thrown outward */
        if (W.act > .01 && p.band > 0 && p.k < .4) { var bp = (t * .85 + p.g / 12) % 1, e2 = bp * bp; pos(a, r * (1 + W.act * e2 * .55), ci, si, co, so, A); pos(a, r * (1 + W.act * Math.max(0, e2 - .16) * .55), ci, si, co, so, B); ctx.strokeStyle = rgba(hot, al * (1 - bp) * 1.3); ctx.beginPath(); ctx.moveTo(B[0], B[1]); ctx.lineTo(A[0], A[1]); ctx.stroke(); if (W.act > .9) continue; al *= 1 - W.act; }
        if (p.tick && !tiny) { pos(a, r, ci, si, co, so, A); pos(a, r + .038, ci, si, co, so, B); ctx.strokeStyle = rgba(c, al * .7 * (.55 + .45 * (A[2] + 1) / 2)); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); continue; }
        len = Math.min(3.2, p.len * q.len * (wk ? 1 + 1.3 * wk.radiate : 1)) * (p.w < 0 ? -1 : 1); n = Math.abs(len) > .7 ? 6 : Math.abs(len) > .2 ? 3 : 2;
        pos(a, r, ci, si, co, so, A); var fr = (A[2] + 1) / 2; al *= p.band === 0 ? .5 + .5 * fr : .16 + .84 * fr * fr; ctx.lineWidth = p.lw * lwS * (.7 + .6 * fr);
        for (m = 1; m <= n; m++) { pos(a - len * m / n, r * (p.band === 0 ? 1 + .25 * Math.sin(p.ph + m * .5 + t * (.6 + W.think * 1.6)) * m / n : 1), ci, si, co, so, B); ctx.strokeStyle = rgba(c, al * (1 - (m - 1) / n) * (m === 1 ? 1 : .7)); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); A[0] = B[0]; A[1] = B[1]; }
      }
      if (W.think > .02 && !tiny) { cg = 1; sg = 0; ctx.lineWidth = lwS * 1.1; for (j = 0; j < 7; j++) { var cyc = t * .45 + j * .37, ph2 = cyc % 1, sd = Math.floor(cyc) * 7.13 + j * 2.4, ang = sd * 2.399, r0 = .55 + .4 * ((sd * .618) % 1), bend = (j % 2 ? 1 : -1) * .5, x0 = Math.cos(ang) * r0, y0 = Math.sin(ang) * r0, qx = x0 * .45 - y0 * bend, qy = y0 * .45 + x0 * bend, head = Math.min(1, ph2 * 1.6), tail = Math.max(0, ph2 * 1.6 - .6);
          ctx.strokeStyle = rgba(hot, W.think * .85 * Math.sin(3.1416 * ph2)); ctx.beginPath(); for (m = 0; m <= 14; m++) { var uu = tail + (head - tail) * m / 14, iu = 1 - uu, px = iu * iu * x0 + 2 * iu * uu * qx, py = iu * iu * y0 + 2 * iu * uu * qy; if (m) ctx.lineTo(cx + px * Rp, cy + py * Rp); else ctx.moveTo(cx + px * Rp, cy + py * Rp); } ctx.stroke();
          ctx.fillStyle = rgba(hot, W.think * Math.sin(3.1416 * ph2)); ctx.beginPath(); ctx.arc(cx + x0 * Rp, cy + y0 * Rp, lwS * 1.8, 0, 6.2832); ctx.fill(); } }
      /* wake: the light wave, a bright front in a soft halo */
      if (wk && wk.waveAlpha > 0) { var wr = Rp * (.08 + .92 * wk.wave); ctx.strokeStyle = rgba(tone, .2 * wk.waveAlpha); ctx.lineWidth = Math.max(4, Rp * .09); ctx.beginPath(); ctx.arc(cx, cy, wr, 0, 6.2832); ctx.stroke(); ctx.strokeStyle = rgba(hot, .95 * wk.waveAlpha); ctx.lineWidth = lwS * (1 + 2 * wk.waveAlpha); ctx.beginPath(); ctx.arc(cx, cy, wr, 0, 6.2832); ctx.stroke(); }
      /* connecting: one arc searching round the rim */
      if (W.conn > .02) { a = t * 2.2; ctx.strokeStyle = rgba(hot, W.conn * .8); ctx.lineWidth = lwS * 1.6; ctx.beginPath(); ctx.arc(cx, cy, Rp * .99, a - .9, a); ctx.stroke(); }
      ctx.globalCompositeOperation = 'source-over'; drawn = 1;
  };
}
