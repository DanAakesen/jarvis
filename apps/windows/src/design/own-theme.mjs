// The colours of a theme the owner made. tokens.css holds the four designed themes; this works out the same tokens
// from an accent of the owner's own, so any colour drives every page the way a designed theme does.
// The result is a style sheet: useTheme puts it on the page, and its selector outranks the theme blocks of tokens.css.

const hex6 = /^#[0-9a-f]{6}$/i;
/** @param {unknown} value @returns {value is string} */
export const isColour = value => typeof value === "string" && hex6.test(value);

const channels = (/** @type {string} */ hex) => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255);
const linear = (/** @type {number} */ c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
const gamma = (/** @type {number} */ c) => c <= .0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - .055;

/** Relative luminance of a #rrggbb colour, 0 to 1. @param {string} hex */
export function luminance(hex) {
  const [r = 0, g = 0, b = 0] = channels(hex).map(linear);
  return .2126 * r + .7152 * g + .0722 * b;
}

/** Contrast ratio of two #rrggbb colours, 1 to 21. @param {string} a @param {string} b */
export function contrast(a, b) {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return ((high ?? 0) + .05) / ((low ?? 0) + .05);
}

/** Lightness, chroma and hue (OKLCH) of a #rrggbb colour. @param {string} hex */
export function oklch(hex) {
  const [r = 0, g = 0, b = 0] = channels(hex).map(linear);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, bb = .0259040371 * l + .7827717662 * m - .808675766 * s;
  return { l: .2104542553 * l + .793617785 * m - .0040720468 * s, c: Math.hypot(a, bb), h: Math.atan2(bb, a) };
}

/** @param {{l:number,c:number,h:number}} colour @returns {number[]} linear red, green and blue, which may lie outside 0 to 1 */
function rgbOf({ l, c, h }) {
  const a = c * Math.cos(h), b = c * Math.sin(h);
  const x = (l + .3963377774 * a + .2158037573 * b) ** 3, y = (l - .1055613458 * a - .0638541728 * b) ** 3, z = (l - .0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * x - 3.3077115913 * y + .2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - .3413193965 * z, -.0041960863 * x - .7034186147 * y + 1.707614701 * z];
}

/** The #rrggbb colour of an OKLCH value. A colour no screen can show keeps its lightness and hue and gives up chroma.
 * @param {{l:number,c:number,h:number}} colour */
export function hexOf(colour) {
  const l = Math.min(1, Math.max(0, colour.l)), inside = (/** @type {number[]} */ rgb) => rgb.every(v => v >= -.0005 && v <= 1.0005);
  let c = colour.c;
  if (!inside(rgbOf({ l, c, h: colour.h }))) {
    let low = 0, high = c;
    for (let step = 0; step < 18; step++) { const mid = (low + high) / 2; if (inside(rgbOf({ l, c: mid, h: colour.h }))) low = mid; else high = mid; }
    c = low;
  }
  return "#" + rgbOf({ l, c, h: colour.h }).map(v => Math.round(Math.min(1, Math.max(0, gamma(Math.min(1, Math.max(0, v))))) * 255).toString(16).padStart(2, "0")).join("");
}

/** The colour, made lighter or darker only as far as it takes to reach `min` contrast against a surface.
 * @param {string} colour @param {string} against @param {number} min */
export function fit(colour, against, min) {
  if (contrast(colour, against) >= min) return colour;
  const from = oklch(colour), at = (/** @type {number} */ l) => hexOf({ ...from, l }), passes = (/** @type {number} */ l) => contrast(at(l), against) >= min;
  // Away from the surface: lighter on a dark one, darker on a light one. A mid-tone surface may only allow the other way.
  let end = luminance(against) < .18 ? 1 : 0;
  if (!passes(end)) { if (!passes(1 - end)) return contrast(at(end), against) >= contrast(at(1 - end), against) ? at(end) : at(1 - end); end = 1 - end; }
  let fails = from.l, ok = end;
  for (let step = 0; step < 20; step++) { const mid = (fails + ok) / 2; if (passes(mid)) ok = mid; else fails = mid; }
  return at(ok);
}

/** `fit` against several surfaces at once. @param {string} colour @param {string[]} against @param {number} min */
export const fitBoth = (colour, against, min) => against.reduce((now, surface) => fit(now, surface, min), colour);

// The card and the page of the designed themes; a colour of the owner's own has to read on both.
export const surfaces = { dark: ["#1d1b19", "#141211"], light: ["#ffffff", "#f7f5f4"] };
/** The accent and the second accent of each designed theme, as drawn on dark. */
export const designed = { orange: ["#ffb45c", "#5f9ff9"], red: ["#f66e5d", "#5f9ff9"], teal: ["#14cba5", "#f0b24f"], blue: ["#629dfd", "#ffb45c"] };

/** What an accent is drawn as: moved only as far as it takes to stand out from the page. */
export const accentFill = (/** @type {string} */ source, /** @type {"dark"|"light"} */ mode) => fitBoth(source, surfaces[mode], mode === "dark" ? 3 : 3.3);

/** The tokens the design derives from one accent colour. `n` is "" for the accent and "-2" for the second accent.
 * @param {string} source @param {"dark"|"light"} mode @param {""|"-2"} n @returns {Record<string, string>} */
function accentTokens(source, mode, n) {
  const on = surfaces[mode], accent = accentFill(source, mode), ink = fitBoth(source, on, 4.6);
  const lit = oklch(accent);
  return {
    ["--accent" + n]: accent, ["--accent" + n + "-ink"]: ink,
    ["--on-accent" + n]: contrast("#100d09", accent) >= contrast("#ffffff", accent) ? "#100d09" : "#ffffff",
    ["--accent" + n + "-soft"]: accent + (mode === "dark" ? "29" : "1f"),
    // Chart marks: a little deeper than the accent on dark, so a filled area does not glare.
    ["--data-" + (n ? 2 : 1)]: mode === "dark" ? fitBoth(hexOf({ ...lit, l: Math.min(lit.l, n ? .62 : .7) }), on, 3) : n ? ink : accent,
  };
}

/** The style sheet of the owner's own colours; empty while a designed theme is in use untouched.
 * `accent` is null while the accent is a designed theme's own, and `second` while no second colour is saved.
 * @param {{ accent: string | null, second: string | null, mode: "dark"|"light" }} input */
export function ownTheme({ accent, second, mode }) {
  const tokens = { ...(accent ? accentTokens(accent.toLowerCase(), mode, "") : {}), ...(second ? accentTokens(second.toLowerCase(), mode, "-2") : {}) };
  const names = Object.keys(tokens);
  return names.length ? ":root:root:root .jv { " + names.map(name => name + ": " + tokens[name] + ";").join(" ") + " }" : "";
}
