/* Jarvis orb, filament design (2026-12-09, from Dan's reference picture): a hot core of swirling
   filaments inside a ball of orbiting streaks (orbits tilted every way, nearer streaks brighter, fine dust at the round edge). Same contract as orb.js:
   data-state: off, idle, connecting, listening, thinking, acting, speaking, reconnecting, error.
   data-mic="off" stops the reaction to the voice. data-level: "auto" or 0..1. data-settled: start in the state.
   Colours from --ink, --accent, --caution, --critical; speed from --jv-motion; honours reduced motion. */
(function () {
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
  var probeC = document.createElement('canvas'); probeC.width = probeC.height = 1; var probe = probeC.getContext('2d', { willReadFrequently: true });
  function colour(el, v) { var s = document.createElement('span'); s.style.color = 'var(' + v + ')'; s.style.display = 'none'; el.appendChild(s); var c = getComputedStyle(s).color; el.removeChild(s); probe.clearRect(0, 0, 1, 1); probe.fillStyle = '#888'; probe.fillStyle = c; probe.fillRect(0, 0, 1, 1); var p = probe.getImageData(0, 0, 1, 1).data; return [p[0], p[1], p[2]]; }
  function mix(a, b, t) { t = t < 0 ? 0 : t > 1 ? 1 : t; return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function rgba(c, a) { return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + (a < 0 ? 0 : a > 1 ? 1 : a).toFixed(3) + ')'; }
  function follow(cur, goal, dt, up, down) { return cur + (goal - cur) * (1 - Math.exp(-(goal > cur ? up : down) * dt)); }
  var still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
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

  function mount(cv) {
    var ctx = cv.getContext('2d'), q = null, W = { listen: 0, think: 0, act: 0, speak: 0, err: 0, conn: 0, recon: 0 }, lvl = 0, lp = 0, t = 0, T = 0, last = 0, col = null, colAt = -9, drawn = 0;
    function frame(now) {
      if (!cv.isConnected) return;
      var dt = last ? Math.min(.05, (now - last) / 1000) : .016; last = now;
      var st = cv.getAttribute('data-state') || 'idle', goalS = S[st] || S.idle, k, j;
      var ms = parseFloat(getComputedStyle(cv).getPropertyValue('--jv-motion')); if (!(ms >= 0)) ms = 1; if (still) ms = 0;
      var goal = { listen: st === 'listening', think: st === 'thinking', act: st === 'acting', speak: st === 'speaking', err: st === 'error', conn: st === 'connecting', recon: st === 'reconnecting' };
      var snap = ms === 0 || !q || (!drawn && cv.hasAttribute('data-settled'));
      if (!q) q = {};
      for (j = 0; j < KEYS.length; j++) q[KEYS[j]] = snap ? goalS[j] : follow(q[KEYS[j]], goalS[j], dt, 3.2, 3.2);
      for (k in W) W[k] = snap ? (goal[k] ? 1 : 0) : follow(W[k], goal[k] ? 1 : 0, dt, 5, 4);
      if (ms === 0) { dt = 0; t = 2.6; T = 2.6; } else { dt *= Math.min(1.6, ms); if (snap && !drawn) { t = 2.6; T = 2.6; } }
      t += dt; T += dt * q.spin;
      var la = cv.getAttribute('data-level'), target = 0, voiced = st === 'speaking' || st === 'listening';
      if (la === 'auto' || la == null) { var v = Math.sin(t * 4.6) * Math.sin(t * 1.7 + 1) + .3 * Math.sin(t * 8.3) + .25; target = voiced ? Math.max(.04, Math.min(1, v * .9 + .3)) : 0; } else target = parseFloat(la) || 0;
      lvl = ms === 0 ? (voiced ? .62 : 0) : follow(lvl, target, dt, 12, 5); if (cv.getAttribute('data-mic') === 'off' && st === 'listening') lvl = 0;
      // The listening ripple's phase adds up from the time step, so a changing level changes its speed, never its place.
      lp = ms === 0 || (snap && !drawn) ? t * (2.2 + lvl * 2.5) : lp + dt * (2.2 + lvl * 2.5);

      var dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.clientWidth, h = cv.clientHeight;
      if (!w || !h) { requestAnimationFrame(frame); return; }
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      if (!col || now - colAt > 900) { var e = cv.parentNode || cv; col = { ink: colour(e, '--ink'), acc: colour(e, '--accent'), cau: colour(e, '--caution'), cri: colour(e, '--critical') }; colAt = now; }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      var dark = col.ink[0] * .3 + col.ink[1] * .59 + col.ink[2] * .11 > 128;
      var tone = mix(mix(col.acc, col.cau, W.recon), col.cri, W.err);
      var hot = dark ? mix(tone, [255, 232, 176], .55) : mix(tone, col.ink, .5);
      var cx = w / 2, cy = h / 2, Rp = Math.min(w, h) / 2 * .93, tiny = Rp < 26, small = Rp < 70, step = tiny ? 6 : small ? 2 : 1;
      var lwS = Math.max(.75, Rp / 118) * (tiny ? 1.25 : small ? 1.2 : 1), aS = (dark ? 1 : 1.15) * (tiny ? .8 : small ? 1.2 : 1);
      var ga = Math.sin(t * .21) * .95 * (1 - q.order * q.order), cgT = Math.cos(ga), sgT = Math.sin(ga), cg = 1, sg = 0, shake = 0;
      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over'; ctx.lineCap = 'round';

      /* core light */
      var cl = q.core * (1 + W.speak * lvl * .25), gr = Rp * (.36 + .05 * W.think);
      if (cl > .01) { var g = ctx.createRadialGradient(cx, cy, 0, cx, cy, gr); cl *= tiny ? .35 : small ? .6 : 1; g.addColorStop(0, rgba(hot, (dark ? .42 : .2) * cl)); g.addColorStop(.35, rgba(tone, (dark ? .2 : .1) * cl)); g.addColorStop(1, rgba(tone, 0)); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, gr, 0, 6.2832); ctx.fill(); }

      function pos(a, r, ci, si, co, so, out) { var x0 = Math.cos(a) * r, y0 = Math.sin(a) * r, y1 = y0 * ci, z1 = y0 * si, x2 = x0 * co - y1 * so, y2 = x0 * so + y1 * co, x3 = x2 * cg + z1 * sg, z3 = -x2 * sg + z1 * cg, s = 1 / (1 - z3 * .3); out[0] = cx + shake + x3 * s * Rp; out[1] = cy + y2 * s * Rp; out[2] = z3; }
      var A = [0, 0, 0], B = [0, 0, 0], p, a, r, inc, ci, si, co, so, len, al, c, n, m;

      /* orbit guides: faint broken rings */
      if (!tiny) for (j = 0; j < ORB.length; j++) { if (small && j % 2) continue; inc = (j === 7 ? .05 : j === 6 ? 1.35 : .35 + j * .21) * (1 - q.order); ci = Math.cos(inc); si = Math.sin(inc); co = Math.cos(j * 1.9); so = Math.sin(j * 1.9); cg = cgT; sg = sgT; r = ORB[j] * q.spread; var wv = W.speak * lvl * (j > 5 ? .035 : .11), wf = 5 + j % 3 * 2, wp = t * (j % 2 ? 3.1 : -2.6) + j;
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
        if (W.listen > .01 && p.band > 0) { var lw2 = .5 + .5 * Math.sin(p.r * 13 + lp); al *= 1 - W.listen * .55 + W.listen * (.35 + lvl * 1.5) * lw2 * lw2 * lw2; }
        if (W.recon > .01) al *= 1 - W.recon * .85 * (Math.sin(t * 5 + p.g * 1.7) > 0 ? 1 : 0);
        if (W.err > .01) al *= 1 - W.err * (p.g % 3 ? .7 : 0) - W.err * (((a % 6.2832) + 6.2832) % 6.2832 < 1.5 ? .9 : 0);
        if (W.conn > .01) { var d = ((a - t * 2.2) % 6.2832 + 6.2832) % 6.2832; al *= 1 - W.conn * .75 * Math.min(1, d / 4.2); }
        c = p.band === 0 ? hot : mix(tone, hot, p.b * p.b * .4); if (p.band === 0) al *= (.25 + q.core * .85) * (tiny ? .45 : small ? .7 : 1); else al *= 1.6;
        ctx.lineWidth = p.lw * lwS;
        /* acting: one group after another is thrown outward */
        if (W.act > .01 && p.band > 0 && p.k < .4) { var bp = (t * .85 + p.g / 12) % 1, e2 = bp * bp; pos(a, r * (1 + W.act * e2 * .55), ci, si, co, so, A); pos(a, r * (1 + W.act * Math.max(0, e2 - .16) * .55), ci, si, co, so, B); ctx.strokeStyle = rgba(hot, al * (1 - bp) * 1.3); ctx.beginPath(); ctx.moveTo(B[0], B[1]); ctx.lineTo(A[0], A[1]); ctx.stroke(); if (W.act > .9) continue; al *= 1 - W.act; }
        if (p.tick && !tiny) { pos(a, r, ci, si, co, so, A); pos(a, r + .038, ci, si, co, so, B); ctx.strokeStyle = rgba(c, al * .7 * (.55 + .45 * (A[2] + 1) / 2)); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); continue; }
        len = Math.min(3.2, p.len * q.len) * (p.w < 0 ? -1 : 1); n = Math.abs(len) > .7 ? 6 : Math.abs(len) > .2 ? 3 : 2;
        pos(a, r, ci, si, co, so, A); var fr = (A[2] + 1) / 2; al *= p.band === 0 ? .5 + .5 * fr : .16 + .84 * fr * fr; ctx.lineWidth = p.lw * lwS * (.7 + .6 * fr);
        for (m = 1; m <= n; m++) { pos(a - len * m / n, r * (p.band === 0 ? 1 + .25 * Math.sin(p.ph + m * .5 + t * (.6 + W.think * 1.6)) * m / n : 1), ci, si, co, so, B); ctx.strokeStyle = rgba(c, al * (1 - (m - 1) / n) * (m === 1 ? 1 : .7)); ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(B[0], B[1]); ctx.stroke(); A[0] = B[0]; A[1] = B[1]; }
      }
      if (W.think > .02 && !tiny) { cg = 1; sg = 0; ctx.lineWidth = lwS * 1.1; for (j = 0; j < 7; j++) { var cyc = t * .45 + j * .37, ph2 = cyc % 1, sd = Math.floor(cyc) * 7.13 + j * 2.4, ang = sd * 2.399, r0 = .55 + .4 * ((sd * .618) % 1), bend = (j % 2 ? 1 : -1) * .5, x0 = Math.cos(ang) * r0, y0 = Math.sin(ang) * r0, qx = x0 * .45 - y0 * bend, qy = y0 * .45 + x0 * bend, head = Math.min(1, ph2 * 1.6), tail = Math.max(0, ph2 * 1.6 - .6);
          ctx.strokeStyle = rgba(hot, W.think * .85 * Math.sin(3.1416 * ph2)); ctx.beginPath(); for (m = 0; m <= 14; m++) { var uu = tail + (head - tail) * m / 14, iu = 1 - uu, px = iu * iu * x0 + 2 * iu * uu * qx, py = iu * iu * y0 + 2 * iu * uu * qy; if (m) ctx.lineTo(cx + px * Rp, cy + py * Rp); else ctx.moveTo(cx + px * Rp, cy + py * Rp); } ctx.stroke();
          ctx.fillStyle = rgba(hot, W.think * Math.sin(3.1416 * ph2)); ctx.beginPath(); ctx.arc(cx + x0 * Rp, cy + y0 * Rp, lwS * 1.8, 0, 6.2832); ctx.fill(); } }
      /* connecting: one arc searching round the rim */
      if (W.conn > .02) { a = t * 2.2; ctx.strokeStyle = rgba(hot, W.conn * .8); ctx.lineWidth = lwS * 1.6; ctx.beginPath(); ctx.arc(cx, cy, Rp * .99, a - .9, a); ctx.stroke(); }
      ctx.globalCompositeOperation = 'source-over'; drawn = 1;
      if (ms !== 0) requestAnimationFrame(frame); else setTimeout(function () { requestAnimationFrame(frame); }, 500);
    }
    requestAnimationFrame(frame);
  }
  window.JVOrb = { mount: mount };
  function boot() { Array.prototype.forEach.call(document.querySelectorAll('canvas[data-orb]'), function (c) { if (!c._orb) { c._orb = 1; mount(c); } }); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
