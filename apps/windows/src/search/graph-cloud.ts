// The Jarvis graph: the vault as a round cloud of points in the orb's style. The top-level folders of the vault form
// clusters, links are faint filaments through the inside, and loose dust thins out into the page so it has no edge.
// It turns slowly; a set of matches turns it to where most of them are and zooms in, and matches elsewhere travel to the
// front too, in step, with their links. Drag turns it, the wheel or a pinch zooms; zooming in brings out labels and
// fades the dust. The drawing is the design system's `graph2.js` with the real vault as its data. After Dan saw it on
// his vault (2026-12-09) a search keeps the body's shape: it zooms in less, the rest dims less, and a link is lit
// only when both of its ends match, so no bright line leads to a point that is not a match.
// It draws only while there is something to see change: not while the window is hidden, and with reduced motion not
// once it has come to rest. Input, a new search, a resize or a change of theme starts it again.
/* eslint-disable */
// @ts-nocheck
export type CloudNode = { id: string; name: string; /** Index of its group. */ k: number; deg: number };
export type CloudData = { groups: { name: string; rgb: [number, number, number] }[]; nodes: CloudNode[]; links: [number, number][] };
export type Cloud = { setMatches(ids: Set<string> | null): number; select(id: string, turn?: boolean): void; setHidden(groups: Set<number>): void; zoomBy(factor: number): void; home(): void; destroy(): void };

function rng(s) { return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function unit(v) { var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
function rgba(c, a) { return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + (a < 0 ? 0 : a > 1 ? 1 : a).toFixed(3) + ')'; }

/** Draws the cloud on a canvas. `still` (reduced motion) stops the slow turning and settles a search at once. */
export function mountCloud(cv: HTMLCanvasElement, data: CloudData, options: { still: boolean; onPick(id: string | null): void }): Cloud {
  var R = rng(4711), KINDS = data.groups.map(function (g) { return [g.name, g.rgb]; }), NS = [], i, j, k, still = options.still;
  function gauss() { return (R() + R() + R() + R() - 2) * .9; }
  // Each folder gets its own region of the sphere, in two to four sub-clusters, as in the prototype.
  var CEN = KINDS.map(function (_, k) { var subs = 2 + ((R() * 3) | 0), cen = [], y = 1 - 2 * (k + .5) / KINDS.length, qq = Math.sqrt(1 - y * y), th = k * 2.399963, base = [Math.cos(th) * qq, y * .9, Math.sin(th) * qq];
    for (j = 0; j < subs; j++) cen.push(unit([base[0] + gauss() * .45, base[1] + gauss() * .45, base[2] + gauss() * .45])); return cen; });
  data.nodes.forEach(function (node) { var cen = CEN[node.k], c = cen[(R() * cen.length) | 0], sp = .1 + R() * R() * .42, d = unit([c[0] + gauss() * sp, c[1] + gauss() * sp, c[2] + gauss() * sp]), rad = R() < .15 ? 1 + R() * R() * .85 : .62 + Math.pow(R(), .5) * .36;
    NS.push({ id: node.id, x: d[0] * rad, y: d[1] * rad, z: d[2] * rad, hx: d[0] * rad, hy: d[1] * rad, hz: d[2] * rad, k: node.k, name: node.name, deg: node.deg, b: .45 + R() * .55, hit: 0 }); });
  var LK = data.links.map(function (l) { return [NS[l[0]], NS[l[1]]]; });
  var DUST = []; for (i = 0; i < 4600; i++) { var dy = 1 - 2 * (i + .5) / 4600, dq = Math.sqrt(1 - dy * dy), dt2 = i * 2.399963, dr = .5 + Math.pow(R(), 1.35) * 1.5; DUST.push([Math.cos(dt2) * dq * dr, dy * dr, Math.sin(dt2) * dq * dr, .3 + R() * .7, .4 + R() * .8, dr, (R() * KINDS.length) | 0]); }

    var ctx = cv.getContext('2d'), yaw = .3, pitch = .22, zoom = 1, tyaw = null, tpitch = .22, tzoom = 1, q = '', hits = 0, last = 0, t = 0, fade = 0, hidden = {}, sel = '', alive = true, raf = 0;
    var uz = 1, uzc = 1, held = 0, PT = {}, pinch = 0, moved = 0;
    cv.style.touchAction = 'none'; cv.style.cursor = 'grab';
    function npt() { var k, n = 0; for (k in PT) n++; return n; }
    function pdist() { var k, a = []; for (k in PT) a.push(PT[k]); return Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); }
    function wake() { if (alive && !raf && !document.hidden) { last = 0; raf = requestAnimationFrame(frame); } }
    // Whether the next frame would differ from this one. With motion on the cloud always turns or sways a little.
    function moving() {
      if (!still || npt()) return true;
      if (Math.abs(pitch - tpitch) > .0005 || Math.abs(zoom - tzoom) > .0005 || Math.abs(uzc - uz) > .0005 || Math.abs(fade - (hits ? 1 : 0)) > .002) return true;
      if (tyaw != null && Math.abs(((tyaw - yaw) % 6.2832 + 9.4248) % 6.2832 - 3.1416) > .0005) return true;
      for (var m = 0; m < NS.length; m++) { var n = NS[m]; if (n.tx !== undefined && (n.x !== n.tx || n.y !== n.ty || n.z !== n.tz)) return true; }
      return false;
    }
    function down(e) { wake(); PT[e.pointerId] = [e.clientX, e.clientY]; try { cv.setPointerCapture(e.pointerId); } catch (x) {} held = t; moved = 0; cv.style.cursor = 'grabbing'; if (npt() === 2) pinch = pdist(); }
    function move(e) { var p = PT[e.pointerId]; if (!p) return; wake(); var dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY; held = t; moved += Math.abs(dx) + Math.abs(dy);
      if (npt() >= 2) { var d = pdist(); if (pinch > 0) uz = Math.max(.6, Math.min(6, uz * d / pinch)); pinch = d; return; }
      var k = .0075 / Math.max(1, zoom * uzc * .8); if (tyaw != null) tyaw += dx * k; else yaw += dx * k; tpitch = Math.max(-1.3, Math.min(1.3, tpitch + dy * k)); }
    // A press that did not move is a click: it picks the point under it, nearest the front first.
    function up(e) { wake(); var was = PT[e.pointerId]; delete PT[e.pointerId]; pinch = 0; held = t; if (!npt()) cv.style.cursor = 'grab';
      if (was && moved < 5 && e.type === 'pointerup') { var box = cv.getBoundingClientRect(), px = e.clientX - box.left, py = e.clientY - box.top, best = null, bd = 1e9;
        for (var m = 0; m < NS.length; m++) { var n = NS[m]; if (hidden[n.k] || n.sz < -.25 || (hits && !n.hit)) continue; var d2 = Math.hypot(n.sx - px, n.sy - py) - (n.rr || 2); if (d2 < 8 && d2 - n.sz * 4 < bd) { bd = d2 - n.sz * 4; best = n; } }
        options.onPick(best ? best.id : null); } }
    function wheel(e) { e.preventDefault(); wake(); uz = Math.max(.6, Math.min(6, uz * Math.exp(-e.deltaY * .0016))); held = t; }
    cv.addEventListener('pointerdown', down); cv.addEventListener('pointermove', move); cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up); cv.addEventListener('wheel', wheel, { passive: false });
    document.addEventListener('visibilitychange', wake);
    var sized = new ResizeObserver(wake), themed = new MutationObserver(wake); sized.observe(cv); themed.observe(cv, { attributes: true, attributeFilter: ['data-light'] });
    function setMatches(ids) { wake(); hits = 0; var cx = 0, cy = 0, cz = 0, H = [];
      NS.forEach(function (n) { n.hit = ids && ids.has(n.id) && !hidden[n.k] ? 1 : 0; n.tx = n.hx; n.ty = n.hy; n.tz = n.hz; if (n.hit) { hits++; H.push(n); cx += n.hx; cy += n.hy; cz += n.hz; } });
      if (hits) { var c = unit([cx, cy, cz]), cap = Math.min(1.05, .2 + .075 * Math.sqrt(hits));
        /* a frame round the centre of the matches; every match gets a place on a cap there */
        var ux = unit(Math.abs(c[1]) < .9 ? [c[2], 0, -c[0]] : [1, 0, 0]), uy = [c[1] * ux[2] - c[2] * ux[1], c[2] * ux[0] - c[0] * ux[2], c[0] * ux[1] - c[1] * ux[0]];
        H.sort(function (a, b) { return b.deg - a.deg; });
        H.forEach(function (n, m) { var th = cap * Math.sqrt((m + .5) / hits), az = m * 2.399963, st = Math.sin(th), ct = Math.cos(th), rad = .9 - .12 * (m % 3) / 2;
          n.tx = (c[0] * ct + (ux[0] * Math.cos(az) + uy[0] * Math.sin(az)) * st) * rad; n.ty = (c[1] * ct + (ux[1] * Math.cos(az) + uy[1] * Math.sin(az)) * st) * rad; n.tz = (c[2] * ct + (ux[2] * Math.cos(az) + uy[2] * Math.sin(az)) * st) * rad; });
        tyaw = Math.atan2(-c[0], c[2]); tpitch = Math.atan2(c[1], Math.sqrt(c[0] * c[0] + c[2] * c[2])); tzoom = Math.max(1.1, Math.min(1.45, .8 / Math.sin(Math.min(1.2, cap + .12)))); }
      else { tyaw = null; tpitch = .22; tzoom = 1; }
      if (still) settle(); return hits; }
    function frame(now) {
      raf = 0; if (!cv.isConnected) return; if (!alive) return; var light = cv.hasAttribute('data-light'); var dt = last ? Math.min(.05, (now - last) / 1000) : .016; last = now; t += dt;
      var dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return;
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      var e = 1 - Math.exp(-3.2 * dt);
      if (tyaw == null) { if (!still && (!npt() && t - held > 2.5 || !held)) yaw += dt * .1 / Math.max(1, uzc); } else { var dy = ((tyaw - yaw) % 6.2832 + 9.4248) % 6.2832 - 3.1416; yaw += dy * e + (still ? 0 : dt * .015 * Math.sin(t * .7)); }
      pitch += (tpitch - pitch) * e; zoom += (tzoom - zoom) * e; uzc += (uz - uzc) * (1 - Math.exp(-7 * dt)); var real = Math.max(0, Math.min(1, (uzc - 1.15) / 1.1)); fade += ((hits ? 1 : 0) - fade) * e;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      var cx = w / 2, cy = h / 2, Rp = Math.min(w, h) / 2 * .7, Z = zoom * uzc, S = Rp * Z, cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp2 = Math.sin(pitch);
      var ink = light ? [29, 26, 22] : [241, 237, 230], acc = KINDS[0][1];
      function proj(n) { var x = n.x * cyw + n.z * syw, z = -n.x * syw + n.z * cyw, y = n.y * cp - z * sp2, z2 = n.y * sp2 + z * cp, s = 1 / (1 - z2 * .22); n.sx = cx + x * s * S; n.sy = cy - y * s * S; n.sz = z2; }
      var e2 = 1 - Math.exp(-2.4 * dt); for (i = 0; i < NS.length; i++) { var nn = NS[i]; if (nn.tx !== undefined && (nn.x !== nn.tx || nn.y !== nn.ty || nn.z !== nn.tz)) { var r0 = Math.sqrt(nn.x * nn.x + nn.y * nn.y + nn.z * nn.z), r1 = Math.sqrt(nn.tx * nn.tx + nn.ty * nn.ty + nn.tz * nn.tz), lx = nn.x + (nn.tx - nn.x) * e2, ly = nn.y + (nn.ty - nn.y) * e2, lz = nn.z + (nn.tz - nn.z) * e2, ll = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1, rr2 = (r0 + (r1 - r0) * e2) / ll; if (Math.abs(nn.tx - lx) + Math.abs(nn.ty - ly) + Math.abs(nn.tz - lz) < .0005) { nn.x = nn.tx; nn.y = nn.ty; nn.z = nn.tz; } else { nn.x = lx * rr2; nn.y = ly * rr2; nn.z = lz * rr2; } } proj(nn); }
      ctx.save();
      ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
      /* core light */
      var g = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * .3); g.addColorStop(0, rgba(mix(acc, [255, 232, 176], .5), (light ? .12 : .3) * (1 - fade * .6))); g.addColorStop(1, rgba(acc, 0)); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, S * .3, 0, 6.2832); ctx.fill();
      /* no edge: loose dust in the colours of the folders, thinning out into the background like a star field */
      for (i = 0; i < DUST.length; i++) { var du = DUST[i], dx = du[0] * cyw + du[2] * syw, dz = -du[0] * syw + du[2] * cyw, dy2 = du[1] * cp - dz * sp2, dz2 = du[1] * sp2 + dz * cp, far = du[5] > 1 ? Math.max(0, 1 - (du[5] - 1) / 1.05) : 1, ds = 1 / (1 - dz2 * .22), zz = .55 + .45 * Z; if (real >= 1) break;
        ctx.fillStyle = rgba(mix(KINDS[du[6] % KINDS.length][1], acc, .5), du[3] * far * far * (.38 + .5 * (dz2 / du[5] + 1) / 2) * (light ? 2 : 1) * (1 - fade * .25) * (1 - real) * (1 - real)); ctx.beginPath(); ctx.arc(cx + dx * ds * Rp * zz, cy - dy2 * ds * Rp * zz, du[4] * (Rp / 260 + .45), 0, 6.2832); ctx.fill(); }
      /* links: filaments bent toward the core */
      ctx.lineWidth = .7;
      for (i = 0; i < LK.length; i++) { var A = LK[i][0], B = LK[i][1]; if (hidden[A.k] || hidden[B.k]) continue; var lit = A.hit && B.hit ? 1 : 0, al = (.05 + .05 * (A.sz + B.sz + 2) / 4) * (1 - fade * ((A.hit || B.hit) ? .92 : .6)) + lit * fade * .5; if (al < .012) continue;
        var mx = (A.sx + B.sx) / 2, my = (A.sy + B.sy) / 2; ctx.strokeStyle = rgba(lit ? mix(KINDS[A.k][1], [255, 240, 200], .4) : KINDS[A.k][1], al * (light ? 1.8 : 1)); ctx.beginPath(); ctx.moveTo(A.sx, A.sy); ctx.quadraticCurveTo(mx + (cx - mx) * .3, my + (cy - my) * .3, B.sx, B.sy); ctx.stroke(); }
      /* nodes */
      for (i = 0; i < NS.length; i++) { var n = NS[i]; if (hidden[n.k]) continue; var dep = .35 + .65 * (n.sz + 1) / 2, rr = (1 + Math.min(3.2, n.deg * .32)) * (.7 + .3 * dep) * Math.sqrt(Math.min(5, Z)) * (Rp / 250 + .35), col = KINDS[n.k][1], al2 = n.b * dep * (1 - fade * .6);
        if (n.hit) { al2 = 1; rr *= 1.35; ctx.fillStyle = rgba(col, .16); ctx.beginPath(); ctx.arc(n.sx, n.sy, rr * 1.9 + Math.sin(t * 3 + i) * .8, 0, 6.2832); ctx.fill(); }
        if (n.id === sel) { al2 = 1; ctx.save(); ctx.globalCompositeOperation = 'source-over'; ctx.strokeStyle = rgba(ink, .9); ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(n.sx, n.sy, rr + 4, 0, 6.2832); ctx.stroke(); ctx.restore(); }
        ctx.fillStyle = rgba(n.hit ? mix(col, [255, 244, 214], light ? 0 : .35) : col, al2 * (light ? 1.3 : 1)); ctx.beginPath(); ctx.arc(n.sx, n.sy, rr, 0, 6.2832); ctx.fill(); n.rr = rr; }
      ctx.globalCompositeOperation = 'source-over';
      /* labels: the matches nearest the front, or the kinds when nothing is searched */
      ctx.font = '600 12px ' + (getComputedStyle(cv).fontFamily || 'system-ui, sans-serif'); ctx.textBaseline = 'middle';
      /* labels: the best linked matches when searching; when zoomed in by hand, the points near the front, more of them the closer you are */
      var la = Math.max(fade > .3 ? fade : 0, Math.max(0, Math.min(1, (uzc - 1.3) / .6)) * (1 - fade));
      if (la > .02) { var srch = fade > .3, lim = srch ? 14 + (uzc - 1) * 10 : Math.min(70, (uzc - 1.1) * 26), used = [], shown = 0;
        var hs = NS.filter(function (n) { return !hidden[n.k] && n.sz > (srch ? 0 : .15) && (srch ? n.hit : 1) && n.sx > 8 && n.sx < w - 40 && n.sy > 12 && n.sy < h - 12; }).sort(function (a, b) { return b.deg - a.deg; });
        for (i = 0; i < hs.length && shown < lim; i++) { var n2 = hs[i], ok = true; for (j = 0; j < used.length; j++) if ((srch && uzc < 1.5 && used[j][2] === n2.name) || (Math.abs(used[j][1] - n2.sy) < 17 && Math.abs(used[j][0] - n2.sx) < 140)) { ok = false; break; } if (!ok) continue; used.push([n2.sx, n2.sy, n2.name]); shown++;
          var tw = ctx.measureText(n2.name).width; ctx.fillStyle = light ? 'rgba(246,243,238,' + (.86 * la).toFixed(3) + ')' : 'rgba(18,17,16,' + (.78 * la).toFixed(3) + ')'; ctx.fillRect(n2.sx + 9, n2.sy - 9, tw + 10, 18); ctx.fillStyle = rgba(ink, la); ctx.fillText(n2.name, n2.sx + 14, n2.sy + .5); } }
      ctx.restore();
      if (!document.hidden && moving()) raf = requestAnimationFrame(frame);
    }
    function settle() { NS.forEach(function (n) { if (n.tx !== undefined) { n.x = n.tx; n.y = n.ty; n.z = n.tz; } }); if (tyaw != null) yaw = tyaw; pitch = tpitch; zoom = tzoom; fade = hits ? 1 : 0; }
    raf = requestAnimationFrame(frame);
    return {
      setMatches: setMatches,
      // The chosen point gets a ring. Outside a search the cloud also turns to bring it to the front.
      select: function (id, turn) { wake(); sel = id; if (!id || !turn || hits) return; for (var m = 0; m < NS.length; m++) if (NS[m].id === id) { var n = NS[m]; tyaw = Math.atan2(-n.x, n.z); tpitch = Math.atan2(n.y, Math.sqrt(n.x * n.x + n.z * n.z)); if (uz < 1.6) uz = 1.6; if (still) settle(); } },
      setHidden: function (groups) { wake(); hidden = {}; groups.forEach(function (g) { hidden[g] = 1; }); },
      zoomBy: function (f) { wake(); uz = Math.max(.6, Math.min(6, uz * f)); held = t; },
      home: function () { wake(); uz = 1; tpitch = hits ? tpitch : .22; if (!hits) tyaw = null; held = 0; },
      destroy: function () { alive = false; cancelAnimationFrame(raf); document.removeEventListener('visibilitychange', wake); sized.disconnect(); themed.disconnect(); cv.removeEventListener('pointerdown', down); cv.removeEventListener('pointermove', move); cv.removeEventListener('pointerup', up); cv.removeEventListener('pointercancel', up); cv.removeEventListener('wheel', wheel); },
    };
}
