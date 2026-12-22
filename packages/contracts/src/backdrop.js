// The personal backdrop of the shared Appearance profile: dots (the designed page), one colour or an uploaded image.
// The readability rule lives here once, so iPhone and Windows show the same backdrop with text that can be read.
export const backdropModes = Object.freeze(['dots', 'color', 'image']);
export const backdropImageRevisionPattern = '^[0-9a-f]{32}$';
const revisionRegex = /^[0-9a-f]{32}$/u;
const hexRegex = /^#[0-9a-f]{6}$/iu;

/** The stored image is a JPEG that fits inside this box; a phone photo or a 4K wallpaper is scaled down to it. */
export const backdropImageLimits = Object.freeze({
  uploadBytes: 10 * 1024 * 1024,
  storedBytes: 5 * 1024 * 1024,
  longestEdge: 2880,
  inputPixels: 40_000_000,
});

/** Contrast the faintest text must keep against whatever sits behind it (WCAG: 4.5 for body text, 3 for incidental text). */
export const backdropContrast = Object.freeze({ muted: 4.5, faint: 3 });

/** The page and the two weaker inks of a display mode. The stronger ink always has more contrast than these.
 *  The ink values are the weakest of the four designed themes, so one rule serves every theme. */
export const backdropPalettes = Object.freeze({
  dark: Object.freeze({ page: '#141211', muted: '#b6afae', faint: '#918a89', worst: '#FFFFFF' }),
  light: Object.freeze({ page: '#f7f5f4', muted: '#56524d', faint: '#666e6b', worst: '#000000' }),
});

/** Added on top of the computed amount, so rounding a channel to a whole number never drops below the target. */
const margin = 0.02;

export function isBackdropRevision(value) {
  return typeof value === 'string' && revisionRegex.test(value);
}

/** A backdrop that shows a colour or an image needs one: the saved profile never points at a choice it cannot draw.
 *  Takes the values the profile would hold after a change. */
export function isBackdropSelection(values) {
  const mode = values.backdrop ?? 'dots';
  if (mode === 'color') return typeof values['backdrop-color'] === 'string';
  if (mode === 'image') return typeof values['backdrop-image'] === 'string';
  return mode === 'dots';
}

function channels(hex) {
  if (typeof hex !== 'string' || !hexRegex.test(hex)) throw new TypeError('Expected a #RRGGBB colour');
  return [1, 3, 5].map(at => Number.parseInt(hex.slice(at, at + 2), 16));
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(value => {
    const unit = value / 255;
    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(first, second) {
  const [high, low] = [luminance(typeof first === 'string' ? channels(first) : first),
    luminance(typeof second === 'string' ? channels(second) : second)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

function mix(page, other, amount) {
  return page.map((value, index) => Math.round(value * amount + other[index] * (1 - amount)));
}

const hexOf = rgb => '#' + rgb.map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();

function readable(rgb, palette) {
  return contrastRatio(rgb, palette.muted) >= backdropContrast.muted &&
    contrastRatio(rgb, palette.faint) >= backdropContrast.faint;
}

/** How much of the page colour must be mixed into `worst` (0 to 1) so the weaker inks stay readable on the result.
 *  0 when `worst` is readable as it is; 1 when it needs the page itself. */
export function backdropPageAmount(worst, mode) {
  const palette = backdropPalettes[mode];
  if (!palette) throw new TypeError('Unknown display mode');
  const page = channels(palette.page), other = channels(worst);
  if (readable(other, palette)) return 0;
  let low = 0, high = 1;
  for (let step = 0; step < 24; step += 1) {
    const middle = (low + high) / 2;
    if (readable(mix(page, other, middle), palette)) high = middle; else low = middle;
  }
  return Math.min(1, Math.ceil((high + margin) * 1000) / 1000);
}

/** The colour to show for a chosen backdrop colour: the colour itself, or the nearest shade of it with readable text. */
export function readableBackdropColor(color, mode) {
  const amount = backdropPageAmount(color, mode);
  if (amount === 0) return color.toUpperCase();
  return hexOf(mix(channels(backdropPalettes[mode].page), channels(color), amount));
}

/** The opacity of the page-coloured layer over an uploaded image when nothing is known about the image. It is worked out for the worst
 *  pixel an image can hold: white in the dark modes and black in the light modes. It is what a picture that cannot be measured is shown
 *  under, so an unmeasured picture never makes the text unreadable; a measured one uses `backdropVeil` and keeps far more of itself. */
export function backdropScrimOpacity(mode) {
  const palette = backdropPalettes[mode];
  if (!palette) throw new TypeError('Unknown display mode');
  return backdropPageAmount(palette.worst, mode);
}

/** A picture is measured after it is reduced to this many pixels on its longest side, in cells of about this many reduced pixels.
 *  A cell is then a few dozen screen pixels: the size of a word, so the layer follows the picture and not the glyphs. */
export const backdropVeilGrid = Object.freeze({ longestEdge: 256, cell: 8 });

/**
 * What the readability layer needs to know about a picture. The grid spans the whole picture; every cell holds the lightest and the
 * darkest colour (by luminance) among the pixels it covers. The picture is reduced by the client first, so noise and hairlines
 * are averaged away the way the eye averages them behind a word. Pixels are taken as opaque, which a stored picture always is.
 * @param {ArrayLike<number>} rgba 8-bit sRGB RGBA, row by row @param {number} width @param {number} height
 * @returns {{ columns: number, rows: number, lightest: Uint8Array, darkest: Uint8Array }} the colours are r, g, b per cell, row by row
 */
export function backdropToneGrid(rgba, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || rgba.length < width * height * 4) {
    throw new TypeError('Expected width x height RGBA pixels');
  }
  const columns = Math.ceil(width / backdropVeilGrid.cell), rows = Math.ceil(height / backdropVeilGrid.cell);
  const cells = columns * rows;
  const lightest = new Uint8Array(cells * 3), darkest = new Uint8Array(cells * 3);
  const high = new Float64Array(cells).fill(-1), low = new Float64Array(cells).fill(2);
  for (let y = 0; y < height; y += 1) {
    const rowStart = Math.floor(y * rows / height) * columns;
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const red = rgba[at], green = rgba[at + 1], blue = rgba[at + 2];
      const tone = luminance([red, green, blue]);
      const cell = rowStart + Math.floor(x * columns / width);
      if (tone > high[cell]) { high[cell] = tone; lightest[cell * 3] = red; lightest[cell * 3 + 1] = green; lightest[cell * 3 + 2] = blue; }
      if (tone < low[cell]) { low[cell] = tone; darkest[cell * 3] = red; darkest[cell * 3 + 1] = green; darkest[cell * 3 + 2] = blue; }
    }
  }
  return { columns, rows, lightest, darkest };
}

/**
 * The page-coloured layer to draw over a measured picture, as the opacity (0 to 255) of the page colour in each cell of its grid.
 * Each cell is covered just enough that the weaker inks stay readable on the lightest (dark modes) or darkest (light modes) colour
 * in it, so a dark picture in a dark mode is left almost untouched and only the part of a picture that would drown the text is veiled.
 * A cell also takes the strongest need of its neighbours, so a layer stretched smoothly over the picture is never weaker than the
 * cell under a word asks for. Drawn with the grid stretched over the whole picture, the layer needs no other fit.
 * @param {{ columns: number, rows: number, lightest: Uint8Array, darkest: Uint8Array }} grid @param {"dark" | "light"} mode
 * @returns {{ columns: number, rows: number, alpha: Uint8Array }}
 */
export function backdropVeil(grid, mode) {
  if (!backdropPalettes[mode]) throw new TypeError('Unknown display mode');
  const { columns, rows } = grid;
  const colours = mode === 'dark' ? grid.lightest : grid.darkest;
  const known = new Map();
  const need = new Float64Array(columns * rows);
  for (let cell = 0; cell < need.length; cell += 1) {
    const key = (colours[cell * 3] << 16) | (colours[cell * 3 + 1] << 8) | colours[cell * 3 + 2];
    let amount = known.get(key);
    if (amount === undefined) { amount = backdropPageAmount(hexOf([colours[cell * 3], colours[cell * 3 + 1], colours[cell * 3 + 2]]), mode); known.set(key, amount); }
    need[cell] = amount;
  }
  const alpha = new Uint8Array(need.length);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      let strongest = 0;
      for (let y = Math.max(0, row - 1); y <= Math.min(rows - 1, row + 1); y += 1) {
        for (let x = Math.max(0, column - 1); x <= Math.min(columns - 1, column + 1); x += 1) strongest = Math.max(strongest, need[y * columns + x]);
      }
      alpha[row * columns + column] = Math.min(255, Math.ceil(strongest * 255));
    }
  }
  return { columns, rows, alpha };
}
