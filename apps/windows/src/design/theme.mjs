// The design system ships four accent themes. The app lets the user pick any accent colour,
// so a design-system page takes the theme whose hue is nearest to that colour.
const hues = { red: 5, orange: 33, teal: 172, blue: 216 };

/** Hue of a #rgb or #rrggbb colour in degrees; null for greys and anything else.
 * @param {string} colour */
export function hueOf(colour) {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(colour.trim())?.[1];
  if (!hex) return null;
  const [r, g, b] = (hex.length === 3 ? [...hex].map(c => c + c) : hex.match(/../g) ?? []).map(part => parseInt(part, 16) / 255);
  const max = Math.max(r, g, b), spread = max - Math.min(r, g, b);
  if (spread < .08) return null;
  const hue = max === r ? ((g - b) / spread) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
  return (hue * 60 + 360) % 360;
}

/** The design theme for an accent colour. Violet lands on blue: the design system has no violet.
 * @param {string} colour @returns {"orange"|"red"|"teal"|"blue"} */
export function nearestTheme(colour) {
  const hue = hueOf(colour);
  if (hue === null) return "orange";
  const distance = (/** @type {number} */ to) => Math.min(Math.abs(hue - to), 360 - Math.abs(hue - to));
  return /** @type {"orange"|"red"|"teal"|"blue"} */ (Object.entries(hues).sort((a, b) => distance(a[1]) - distance(b[1]))[0][0]);
}

/** Whether two colours are the same hex value, whatever their capitals. */
export function sameColour(a, b) {
  return typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** The owner's own theme, when the accent in use is not the colour of a standard theme: the accent, the secondary
 * colour as saved (null when it follows the default) and the orb. Null while a standard theme is in use.
 * @param {Record<string, unknown>} effective @param {Record<string, unknown>} saved @param {{primary:string}[]} presets */
export function customTheme(effective, saved, presets) {
  const accent = effective.accent;
  if (typeof accent !== "string" || !/^#[0-9a-f]{6}$/i.test(accent) || presets.some(preset => sameColour(preset.primary, accent))) return null;
  const second = saved["accent-secondary"];
  return { accent: accent.toUpperCase(), "accent-secondary": typeof second === "string" ? second : null, "app-icon": String(effective["app-icon"] ?? "orange") };
}
