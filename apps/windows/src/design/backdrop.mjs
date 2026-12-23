// What the page behind everything shows, worked out from the shared Appearance profile.
// The readability rule is the contracts package's, so iPhone and Windows keep text readable the same way.
import { backdropPalettes, backdropScrimOpacity, backdropVeilGrid, isBackdropRevision, readableBackdropColor } from "@jarvis/contracts";

const hex6 = /^#[0-9a-f]{6}$/i;

/** The display mode a theme setting stands for. @param {unknown} theme @param {boolean} systemIsLight @returns {"dark" | "light"} */
export function displayMode(theme, systemIsLight) {
  return theme === "system" ? (systemIsLight ? "light" : "dark") : theme === "light" ? "light" : "dark";
}

/** The backdrop for a set of Appearance values (the saved ones, or the ones being edited).
 *  A choice without what it needs to be drawn is the dotted page, the same as the other clients do.
 *  `scrim` is the uniform cover that is safe for any picture. It is used only while the picture cannot be measured;
 *  a measured picture is covered cell by cell (`backdropVeil` in the contracts package).
 *  @param {Record<string, unknown>} values @param {"dark" | "light"} mode
 *  @returns {{ kind: "dots" | "color" | "image", color: string | null, revision: string | null, scrim: number }} */
export function backdropLook(values, mode) {
  const color = values["backdrop-color"], revision = values["backdrop-image"];
  if (values.backdrop === "color" && typeof color === "string" && hex6.test(color))
    return { kind: "color", color: readableBackdropColor(color, mode), revision: null, scrim: 0 };
  if (values.backdrop === "image" && isBackdropRevision(revision))
    return { kind: "image", color: null, revision, scrim: backdropScrimOpacity(mode) };
  return { kind: "dots", color: null, revision: null, scrim: 0 };
}

/** The look of a picture that is not saved yet, such as the one being previewed. @param {"dark" | "light"} mode */
export function pictureLook(mode) {
  return { kind: /** @type {"image"} */ ("image"), color: null, revision: null, scrim: backdropScrimOpacity(mode) };
}

/** The size a picture is reduced to before it is measured: its longest side is at most the shared grid's, and it is never enlarged.
 *  @param {number} width @param {number} height @returns {{ width: number, height: number }} */
export function backdropMeasureSize(width, height) {
  if (!(width > 0) || !(height > 0)) throw new TypeError("A picture has a size.");
  const scale = Math.min(1, backdropVeilGrid.longestEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** The veil as the pixels of a small mask: black with the veil's strength as alpha. The page colour is painted through it by the
 *  page's own CSS, so the colour of the page in use is always the one that covers the picture. @param {{ columns: number, rows: number, alpha: Uint8Array }} veil */
export function backdropVeilPixels(veil) {
  const pixels = new Uint8ClampedArray(veil.columns * veil.rows * 4);
  for (let cell = 0; cell < veil.alpha.length; cell++) pixels[cell * 4 + 3] = veil.alpha[cell];
  return pixels;
}

/** The mean colour of a measured picture, which stands for it where the app needs one colour. @param {ArrayLike<number>} rgba */
export function backdropMeanColor(rgba) {
  const count = Math.floor(rgba.length / 4);
  return hexOf([0, 1, 2].map(channel => {
    let sum = 0;
    for (let pixel = 0; pixel < count; pixel++) sum += rgba[pixel * 4 + channel];
    return Math.round(sum / count);
  }));
}

/** The app's opaque surfaces over a backdrop: shades of its colour (or of a picture's mean colour), so cards, menus and bars belong to
 *  it. Each keeps the shared readability rule. Without a colour yet, the shades are those of the page.
 *  @param {string | null} tint @param {"dark" | "light"} mode @returns {{ base: string, surface: string, raised: string, sunken: string }} */
export function backdropFrameColors(tint, mode) {
  const base = readableBackdropColor(tint ?? backdropPalettes[mode].page, mode);
  const shade = (other, amount) => readableBackdropColor(mix(base, other, amount), mode);
  return mode === "dark"
    ? { base, surface: shade("#f4f1ef", .05), raised: shade("#f4f1ef", .09), sunken: shade("#000000", .28) }
    : { base, surface: shade("#ffffff", .55), raised: shade("#ffffff", .7), sunken: shade("#1d1a17", .05) };
}

const channelsOf = hex => [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16));
const hexOf = rgb => "#" + rgb.map(value => value.toString(16).padStart(2, "0")).join("").toUpperCase();
/** `amount` of `other` over `base`. */
function mix(base, other, amount) {
  const over = channelsOf(other);
  return hexOf(channelsOf(base).map((value, index) => Math.round(value * (1 - amount) + over[index] * amount)));
}

/** The colour a chosen backdrop colour is shown as, when it differs from the choice because text could not be read on it. @param {string} color @param {"dark" | "light"} mode */
export function adjustedBackdropColor(color, mode) {
  const shown = readableBackdropColor(color, mode);
  return shown === color.toUpperCase() ? null : shown;
}
