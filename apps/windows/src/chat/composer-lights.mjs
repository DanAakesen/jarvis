// The two lights on the composer's edge, the accent and the second accent of the theme.
// The edge is one line that runs clockwise from the top left; every place and length on it is in percent of its length.
// Pure functions, so where the lights go can be tested without a window.

/** A place on the edge, 0 to 100. @param {number} value */
export const mod = value => ((value % 100) + 100) % 100;
/** The short way around from one place to another, -50 to 50. @param {number} distance */
export const near = distance => mod(distance + 50) - 50;

/** The edge of a composer of this size: two straight runs, two sides and four corners.
 * @param {number} width @param {number} height @param {number} radius */
export function measure(width, height, radius) {
  const w = Math.max(0, width - 1.5), h = Math.max(0, height - 1.5), r = Math.max(0, Math.min(radius - .75, h / 2, w / 2));
  const s1 = w - 2 * r, s2 = h - 2 * r, corner = Math.PI * r / 2;
  return { r, s1, s2, corner, length: 2 * s1 + 2 * s2 + 4 * corner };
}

/** A horizontal position on the composer, as a place on the top edge and on the bottom edge.
 * @param {ReturnType<typeof measure>} geo @param {number} x */
export function edge(geo, x) {
  if (!(geo.length > 0)) return { top: 0, bottom: 50 };
  const u = Math.max(0, Math.min(geo.s1, x - .75 - geo.r));
  return { top: 100 * u / geo.length, bottom: 100 * (2 * geo.s1 + 2 * geo.corner + geo.s2 - u) / geo.length };
}

/** The lights at rest: `pa` and `pb` are where the accent and the second accent are, `la` and `lb` how long they are,
 * `o` how bright. `phi` is the lap they travel and `t` the time in the current mode. */
export const rest = () => ({ pa: 70, pb: 20, la: 15, lb: 15, o: .5, phi: 70, t: 0, mode: "" });

/** What is drawn for a state of the lights. Where the two overlap, one pale core covers the overlap, so the two colours
 * are never drawn through each other.
 * @param {{pa:number,pb:number,la:number,lb:number,o:number}} lights */
export function drawn({ pa, pb, la, lb, o }) {
  const d = near(pb - pa), low = Math.max(-la / 2, d - lb / 2), high = Math.min(la / 2, d + lb / 2), core = Math.max(0, high - low);
  return { pa: mod(pa), pb: mod(pb), la, lb, pm: mod(pa + (low + high) / 2), lm: core, om: Math.min(1, core / 1.5), o };
}

/** Moves the lights one frame and returns what to draw. A mode only names where the two lights should be; they follow
 * by the short way around, so no change of mode jumps, and a caret that returns to the left pulls them back along the edge.
 *  - idle: both travel the whole edge, opposite each other, one slow lap.
 *  - caret: the accent under the caret on the bottom edge, the second accent over it on the top edge.
 *  - working: one band travels the edge with an accent head and a second-accent tail; every few seconds the head runs
 *    half a lap ahead, so the two sit on opposite sides, then they close up into one band again.
 * @param {ReturnType<typeof rest>} e @param {"idle"|"caret"|"working"} mode @param {{top:number,bottom:number}} caret
 * @param {number} tempo typing rhythm, 0 to 1 @param {number} dt seconds @param {number} motion the motion scale, 1 is normal */
export function step(e, mode, caret, tempo, dt, motion = 1) {
  if (mode !== e.mode) { e.mode = mode; e.phi = e.pa; e.t = 0; }
  e.t += dt / motion;
  let ta, tb, la, lb, o = 1, tau = .24;
  const lap = seconds => { e.phi += 100 / (seconds * motion) * dt; };
  if (mode === "idle") { lap(20); ta = e.phi; tb = e.phi + 50; la = lb = 15; o = .5; }
  else if (mode === "caret") { ta = caret.bottom; tb = caret.top; la = lb = 11 + tempo * 9; tau = .12; }
  else {
    lap(3.6);
    const x = e.t % 4.2 / 4.2, open = x < .4 ? 0 : Math.sin(Math.PI * (x - .4) / .6) ** 2, apart = 14 + 36 * open;
    ta = e.phi + apart / 2; tb = e.phi - apart / 2; la = lb = 20;
  }
  const f = 1 - Math.exp(-dt / (tau * motion)), g = 1 - Math.exp(-dt / (.25 * motion));
  const da = near(ta - e.pa) * f, db = near(tb - e.pb) * f;
  e.pa += da; e.pb += db;
  e.la += (la - e.la) * g; e.lb += (lb - e.lb) * g; e.o += (o - e.o) * g;
  // A light that travels fast stretches into a short comet.
  const stretch = moved => dt > 0 ? Math.min(12, Math.abs(moved) / dt * .03) : 0;
  return drawn({ pa: e.pa, pb: e.pb, la: e.la + stretch(da), lb: e.lb + stretch(db), o: e.o });
}

/** Reduce Motion: still lights that name the state.
 * @param {ReturnType<typeof rest>} e @param {"idle"|"caret"|"working"} mode @param {ReturnType<typeof measure>} geo
 * @param {number} width @param {number} caretX */
export function still(e, mode, geo, width, caretX) {
  if (mode === "idle") { e.pa = edge(geo, width * .3).bottom; e.pb = edge(geo, width * .7).top; e.la = e.lb = 15; e.o = .5; }
  else if (mode === "working") { const k = edge(geo, width / 2).bottom; e.pa = k + 8; e.pb = k - 8; e.la = e.lb = 22; e.o = 1; }
  else { const k = edge(geo, caretX); e.pa = k.bottom; e.pb = k.top; e.la = e.lb = 13; e.o = 1; }
  e.mode = "";
  return drawn(e);
}
