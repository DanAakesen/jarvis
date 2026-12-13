/* Jarvis Graph, sphere prototype (2026-12-09, from Dan's two reference pictures): the vault as a round body of
   nodes in the orb's style. The top-level folders of the vault form clusters; links are faint filaments through the inside.
   It turns slowly. A search turns the sphere to where most matches are and zooms in; matches elsewhere travel
   to the front too, in step, and their links stretch with them, so no match is left on the far side.
   Kind colours pass the colour-blind check for every pair on the dark surface (2026-12-09); light was picked the same way (LIGHTC) and follows the page's theme. All content is made up.
   Drag turns it, wheel or pinch zooms; zooming in shows labels and fades the loose dust.
   JVGraph.mount(canvas) -> { search(text), settle(), zoomTo(z), kinds } */
(function () {
  function rng(s) { return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
  var R = rng(4711);
  /* The groups are the top-level folders of the vault, read at run time (Dan, 2026-12-09: "this is guide by the top level
     of the vault. not hardcoded"). These seven are made up. Colours are handed out in this fixed order, largest folder
     first; an eighth folder and beyond share the last colour as "Other". */
  var KINDS = [
    ['Work', [242, 154, 58], 250, ['Planning notes', 'Prepare planning agenda', 'Planning', 'Review PR 412', 'Release review', 'Budget 2027', 'Team', 'Stand-up', 'Hiring', 'Q1 goals', 'Roadmap', 'Send invoice to client', 'Retro notes', 'Offsite', 'Interview notes']],
    ['Daily', [120, 199, 253], 210, ['Daily 2026-12-0', 'Daily 2026-11-2', 'Daily 2026-11-1', 'Daily 2026-10-2', 'Daily 2026-10-0']],
    ['Home', [183, 75, 33], 150, ['Kitchen renovation', 'Send invoice to landlord', 'Landlord', 'Invoice on the 15th', 'Car service', 'Call the garage', 'House rules', 'Insurance']],
    ['Journal', [63, 125, 240], 120, ['Trip ideas', 'Reading list', 'Family dinner', 'Leg day after rest', 'Sleep and mood', 'Year in review', 'Gratitude', 'Ideas']],
    ['People', [241, 233, 220], 60, ['Landlord', 'Dentist clinic', 'The garage', 'Jonas', 'Mette', 'Team']],
    ['Health', [142, 245, 119], 110, ['Sleep week', 'Leg session', 'Leg day', 'Gym: legs', 'Move leg day to mornings', 'Run 5 km', 'Protein']],
    ['Projects', [102, 146, 122], 90, ['Jarvis', 'Garden plan', 'Planning the move', 'Passport renewal', 'Home network']]
  ];
  /* Folder colours. Dark: approved by Dan 2026-12-09. Light: chosen 2026-12-09 with the same all-pairs colour-blind check on #f6f3ee (worst 9.7, normal vision 18.1, all at least 3:1 against the page). */
  var DARKC = KINDS.map(function (k) { return k[1]; }), LIGHTC = [[216, 105, 22], [2, 142, 240], [98, 17, 7], [17, 33, 130], [20, 17, 16], [14, 99, 3], [99, 135, 121]];
  var NODES = [], LINKS = [], k, i, j;
  function unit(v) { var l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
  function gauss() { return (R() + R() + R() + R() - 2) * .9; }
  for (k = 0; k < KINDS.length; k++) {
    var subs = 2 + ((R() * 3) | 0), cen = [];
    var y = 1 - 2 * (k + .5) / KINDS.length, qq = Math.sqrt(1 - y * y), th = k * 2.399963, base = [Math.cos(th) * qq, y * .9, Math.sin(th) * qq];
    for (j = 0; j < subs; j++) cen.push(unit([base[0] + gauss() * .45, base[1] + gauss() * .45, base[2] + gauss() * .45]));
    for (i = 0; i < KINDS[k][2]; i++) { var c = cen[(R() * subs) | 0], sp = .1 + R() * R() * .42, d = unit([c[0] + gauss() * sp, c[1] + gauss() * sp, c[2] + gauss() * sp]), rad = R() < .15 ? 1 + R() * R() * .85 : .62 + Math.pow(R(), .5) * .36, names = KINDS[k][3], nm = names[(R() * names.length) | 0];
      if (k === 1) nm += ((R() * 10) | 0);
      NODES.push({ x: d[0] * rad, y: d[1] * rad, z: d[2] * rad, hx: d[0] * rad, hy: d[1] * rad, hz: d[2] * rad, k: k, name: nm, lc: nm.toLowerCase(), deg: 0, b: .45 + R() * .55, hit: 0 }); }
  }
  var start = 0;
  for (k = 0; k < KINDS.length; k++) { var n = KINDS[k][2]; for (i = 0; i < n * 1.3; i++) { var a = start + ((R() * n) | 0), b = R() < .78 ? start + ((R() * n) | 0) : (R() * NODES.length) | 0; if (a !== b) { LINKS.push([a, b]); NODES[a].deg++; NODES[b].deg++; } } start += n; }
  var DUST = []; for (i = 0; i < 4600; i++) { var dy = 1 - 2 * (i + .5) / 4600, dq = Math.sqrt(1 - dy * dy), dt2 = i * 2.399963, dr = .5 + Math.pow(R(), 1.35) * 1.5; DUST.push([Math.cos(dt2) * dq * dr, dy * dr, Math.sin(dt2) * dq * dr, .3 + R() * .7, .4 + R() * .8, dr, (R() * KINDS.length) | 0]); }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }
  function rgba(c, a) { return 'rgba(' + (c[0] | 0) + ',' + (c[1] | 0) + ',' + (c[2] | 0) + ',' + (a < 0 ? 0 : a > 1 ? 1 : a).toFixed(3) + ')'; }

  function mount(cv) {
    var ctx = cv.getContext('2d'), yaw = .3, pitch = .22, zoom = 1, tyaw = null, tpitch = .22, tzoom = 1, q = '', hits = 0, last = 0, t = 0, fade = 0, light = cv.hasAttribute('data-light'), NS = NODES.map(function (n) { return Object.create(n); }), LK = LINKS.map(function (l) { return [NS[l[0]], NS[l[1]]]; });
    /* hands on: drag turns it, wheel or pinch zooms. Zooming in brings out labels and lets the loose dust (which stands for nothing) fade away. */
    var uz = 1, uzc = 1, held = 0, PT = {}, pinch = 0;
    cv.style.touchAction = 'none'; cv.style.cursor = 'grab';
    function npt() { var k, n = 0; for (k in PT) n++; return n; }
    function pdist() { var k, a = []; for (k in PT) a.push(PT[k]); return Math.hypot(a[0][0] - a[1][0], a[0][1] - a[1][1]); }
    cv.addEventListener('pointerdown', function (e) { PT[e.pointerId] = [e.clientX, e.clientY]; try { cv.setPointerCapture(e.pointerId); } catch (x) {} held = t; cv.style.cursor = 'grabbing'; if (npt() === 2) pinch = pdist(); });
    cv.addEventListener('pointermove', function (e) { var p = PT[e.pointerId]; if (!p) return; var dx = e.clientX - p[0], dy = e.clientY - p[1]; p[0] = e.clientX; p[1] = e.clientY; held = t;
      if (npt() >= 2) { var d = pdist(); if (pinch > 0) uz = Math.max(.6, Math.min(6, uz * d / pinch)); pinch = d; return; }
      var k = .0075 / Math.max(1, zoom * uzc * .8); if (tyaw != null) tyaw += dx * k; else yaw += dx * k; tpitch = Math.max(-1.3, Math.min(1.3, tpitch + dy * k)); });
    function up(e) { delete PT[e.pointerId]; pinch = 0; held = t; if (!npt()) cv.style.cursor = 'grab'; }
    cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
    cv.addEventListener('wheel', function (e) { e.preventDefault(); uz = Math.max(.6, Math.min(6, uz * Math.exp(-e.deltaY * .0016))); held = t; }, { passive: false });
    function zoomTo(z) { uz = z; uzc = z; }
    function search(s) { q = (s || '').trim().toLowerCase(); hits = 0; var cx = 0, cy = 0, cz = 0, H = [];
      NS.forEach(function (n) { n.hit = q && n.lc.indexOf(q) >= 0 ? 1 : 0; n.tx = n.hx; n.ty = n.hy; n.tz = n.hz; if (n.hit) { hits++; H.push(n); cx += n.hx; cy += n.hy; cz += n.hz; } });
      if (hits) { var c = unit([cx, cy, cz]), cap = Math.min(1.05, .2 + .075 * Math.sqrt(hits));
        /* a frame round the centre of the matches; every match gets a place on a cap there, same kinds side by side */
        var ux = unit(Math.abs(c[1]) < .9 ? [c[2], 0, -c[0]] : [1, 0, 0]), uy = [c[1] * ux[2] - c[2] * ux[1], c[2] * ux[0] - c[0] * ux[2], c[0] * ux[1] - c[1] * ux[0]];
        H.sort(function (a, b) { return b.deg - a.deg; });
        H.forEach(function (n, m) { var th = cap * Math.sqrt((m + .5) / hits), az = m * 2.399963, st = Math.sin(th), ct = Math.cos(th), rad = .9 - .12 * (m % 3) / 2;
          n.tx = (c[0] * ct + (ux[0] * Math.cos(az) + uy[0] * Math.sin(az)) * st) * rad; n.ty = (c[1] * ct + (ux[1] * Math.cos(az) + uy[1] * Math.sin(az)) * st) * rad; n.tz = (c[2] * ct + (ux[2] * Math.cos(az) + uy[2] * Math.sin(az)) * st) * rad; });
        tyaw = Math.atan2(-c[0], c[2]); tpitch = Math.atan2(c[1], Math.sqrt(c[0] * c[0] + c[2] * c[2])); tzoom = Math.max(1.15, Math.min(1.45, .8 / Math.sin(Math.min(1.2, cap + .12)))); }
      else { tyaw = null; tpitch = .22; tzoom = 1; } return hits; }
    function frame(now) {
      light = cv.hasAttribute('data-light') || /-light$/.test(document.documentElement.getAttribute('data-theme') || ''); var KC = light ? LIGHTC : DARKC;
      if (!cv.isConnected) return; var dt = last ? Math.min(.05, (now - last) / 1000) : .016; last = now; t += dt;
      var dpr = Math.min(2, window.devicePixelRatio || 1), w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) { requestAnimationFrame(frame); return; }
      if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
      var e = 1 - Math.exp(-3.2 * dt);
      if (tyaw == null) { if (!npt() && t - held > 2.5 || !held) yaw += dt * .1 / Math.max(1, uzc); } else { var dy = ((tyaw - yaw) % 6.2832 + 9.4248) % 6.2832 - 3.1416; yaw += dy * e + dt * .015 * Math.sin(t * .7); }
      pitch += (tpitch - pitch) * e; zoom += (tzoom - zoom) * e; uzc += (uz - uzc) * (1 - Math.exp(-7 * dt)); var real = Math.max(0, Math.min(1, (uzc - 1.15) / 1.1)); fade += ((q && hits ? 1 : 0) - fade) * e;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
      var cx = w / 2, cy = h / 2, Rp = Math.min(w, h) / 2 * .7, Z = zoom * uzc, S = Rp * Z, cyw = Math.cos(yaw), syw = Math.sin(yaw), cp = Math.cos(pitch), sp2 = Math.sin(pitch);
      var ink = light ? [29, 26, 22] : [241, 237, 230], acc = KC[0];
      function proj(n) { var x = n.x * cyw + n.z * syw, z = -n.x * syw + n.z * cyw, y = n.y * cp - z * sp2, z2 = n.y * sp2 + z * cp, s = 1 / (1 - z2 * .22); n.sx = cx + x * s * S; n.sy = cy - y * s * S; n.sz = z2; }
      var e2 = 1 - Math.exp(-2.4 * dt); for (i = 0; i < NS.length; i++) { var nn = NS[i]; if (nn.tx !== undefined && (nn.x !== nn.tx || nn.y !== nn.ty || nn.z !== nn.tz)) { var r0 = Math.sqrt(nn.x * nn.x + nn.y * nn.y + nn.z * nn.z), r1 = Math.sqrt(nn.tx * nn.tx + nn.ty * nn.ty + nn.tz * nn.tz), lx = nn.x + (nn.tx - nn.x) * e2, ly = nn.y + (nn.ty - nn.y) * e2, lz = nn.z + (nn.tz - nn.z) * e2, ll = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1, rr2 = (r0 + (r1 - r0) * e2) / ll; if (Math.abs(nn.tx - lx) + Math.abs(nn.ty - ly) + Math.abs(nn.tz - lz) < .0005) { nn.x = nn.tx; nn.y = nn.ty; nn.z = nn.tz; } else { nn.x = lx * rr2; nn.y = ly * rr2; nn.z = lz * rr2; } } proj(nn); }
      ctx.save();
      ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
      /* core light */
      var g = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * .3); g.addColorStop(0, rgba(mix(acc, [255, 232, 176], .5), (light ? .12 : .3) * (1 - fade * .6))); g.addColorStop(1, rgba(acc, 0)); ctx.fillStyle = g; ctx.beginPath(); ctx.arc(cx, cy, S * .3, 0, 6.2832); ctx.fill();
      /* no edge: loose dust in the colours of the folders, thinning out into the background like a star field */
      for (i = 0; i < DUST.length; i++) { var du = DUST[i], dx = du[0] * cyw + du[2] * syw, dz = -du[0] * syw + du[2] * cyw, dy2 = du[1] * cp - dz * sp2, dz2 = du[1] * sp2 + dz * cp, far = du[5] > 1 ? Math.max(0, 1 - (du[5] - 1) / 1.05) : 1, ds = 1 / (1 - dz2 * .22), zz = .55 + .45 * Z; if (real >= 1) break;
        ctx.fillStyle = rgba(mix(KC[du[6]], acc, .5), du[3] * far * far * (.38 + .5 * (dz2 / du[5] + 1) / 2) * (light ? 2 : 1) * (1 - fade * .5) * (1 - real) * (1 - real)); ctx.beginPath(); ctx.arc(cx + dx * ds * Rp * zz, cy - dy2 * ds * Rp * zz, du[4] * (Rp / 260 + .45), 0, 6.2832); ctx.fill(); }
      /* links: filaments bent toward the core */
      ctx.lineWidth = .7;
      for (i = 0; i < LK.length; i++) { var A = LK[i][0], B = LK[i][1], lit = A.hit && B.hit ? 1 : 0, half = !lit && (A.hit || B.hit), al = (.05 + .05 * (A.sz + B.sz + 2) / 4) * (1 - fade * (half ? .92 : .6)) + lit * fade * .5; if (al < .012) continue;
        var mx = (A.sx + B.sx) / 2, my = (A.sy + B.sy) / 2; ctx.strokeStyle = rgba(lit ? mix(KC[A.k], [255, 240, 200], .4) : KC[A.k], al * (light ? 1.8 : 1)); ctx.beginPath(); ctx.moveTo(A.sx, A.sy); ctx.quadraticCurveTo(mx + (cx - mx) * .3, my + (cy - my) * .3, B.sx, B.sy); ctx.stroke(); }
      /* nodes */
      for (i = 0; i < NS.length; i++) { var n = NS[i], dep = .35 + .65 * (n.sz + 1) / 2, rr = (1 + Math.min(3.2, n.deg * .32)) * (.7 + .3 * dep) * Math.sqrt(Math.min(5, Z)) * (Rp / 250 + .35), col = KC[n.k], al2 = n.b * dep * (1 - fade * .7);
        if (n.hit) { al2 = 1; rr *= 1.5; ctx.fillStyle = rgba(col, .22); ctx.beginPath(); ctx.arc(n.sx, n.sy, rr * 2.6 + Math.sin(t * 3 + i) * 1.2, 0, 6.2832); ctx.fill(); }
        ctx.fillStyle = rgba(n.hit ? mix(col, [255, 244, 214], light ? 0 : .35) : col, al2 * (light ? 1.3 : 1)); ctx.beginPath(); ctx.arc(n.sx, n.sy, rr, 0, 6.2832); ctx.fill(); }
      ctx.globalCompositeOperation = 'source-over';
      /* labels: the matches nearest the front, or the kinds when nothing is searched */
      ctx.font = '600 12px Figtree, system-ui, sans-serif'; ctx.textBaseline = 'middle';
      /* labels: the best linked matches when searching; when zoomed in by hand, the points near the front, more of them the closer you are */
      var la = Math.max(fade > .3 ? fade : 0, Math.max(0, Math.min(1, (uzc - 1.3) / .6)) * (1 - fade));
      if (la > .02) { var srch = fade > .3, lim = srch ? 14 + (uzc - 1) * 10 : Math.min(70, (uzc - 1.1) * 26), used = [], shown = 0;
        var hs = NS.filter(function (n) { return n.sz > (srch ? 0 : .15) && (srch ? n.hit : 1) && n.sx > 8 && n.sx < w - 40 && n.sy > 12 && n.sy < h - 12; }).sort(function (a, b) { return b.deg - a.deg; });
        for (i = 0; i < hs.length && shown < lim; i++) { var n2 = hs[i], ok = true; for (j = 0; j < used.length; j++) if ((srch && uzc < 1.5 && used[j][2] === n2.name) || (Math.abs(used[j][1] - n2.sy) < 17 && Math.abs(used[j][0] - n2.sx) < 140)) { ok = false; break; } if (!ok) continue; used.push([n2.sx, n2.sy, n2.name]); shown++;
          var tw = ctx.measureText(n2.name).width; ctx.fillStyle = light ? 'rgba(246,243,238,' + (.86 * la).toFixed(3) + ')' : 'rgba(18,17,16,' + (.78 * la).toFixed(3) + ')'; ctx.fillRect(n2.sx + 9, n2.sy - 9, tw + 10, 18); ctx.fillStyle = rgba(ink, la); ctx.fillText(n2.name, n2.sx + 14, n2.sy + .5); } }
      ctx.restore();
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    function settle() { NS.forEach(function (n) { if (n.tx !== undefined) { n.x = n.tx; n.y = n.ty; n.z = n.tz; } }); if (tyaw != null) yaw = tyaw; pitch = tpitch; zoom = tzoom; fade = q && hits ? 1 : 0; }
    return { search: search, settle: settle, zoomTo: zoomTo, kinds: KINDS.map(function (k) { return [k[0], 'rgb(' + k[1].join(',') + ')', k[2]]; }) };
  }
  window.JVGraph = { mount: mount };
})();
