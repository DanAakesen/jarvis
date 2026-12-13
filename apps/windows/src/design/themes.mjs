// Themes: the four designed ones, each of which the owner may edit, and the ones the owner makes. A theme is a name
// and look values of the Appearance profile. Choosing one writes those values to the profile, which every device draws
// from. The list is kept on the account (appearance.themes and appearance.theme-id). A server from before that keeps
// nothing, so the list is then kept on this PC in the same shape, and moved to the account once the server has it.

const colourKeys = ["accent", "accent-secondary", "card-glow-color"];
/** Every setting a theme may hold. Display mode, motion, density and the opening screen are not part of a theme. */
export const lookKeys = [...colourKeys, "card-glow", "gradient", "frost", "glass", "glow", "radius", "background", "app-icon"];
/** What a theme draws with where it sets nothing. The glow colour left out is cleared, which gives the accent. */
export const lookDefaults = Object.freeze({ "card-glow-color": null, "card-glow": "primary", gradient: 85, frost: 60, glass: 48, glow: 1, radius: 24, background: "living-aurora" });

// The designed themes: id, name, accent and second colour.
const designed = [["orange", "Orange", "#FFB45C", "#5F9FF9"], ["red", "Red", "#F66E5D", "#5F9FF9"], ["teal", "Teal", "#14CBA5", "#F0B24F"], ["blue", "Blue", "#629DFD", "#FFB45C"]];
const key = "jarvis.windows.themes.v1", legacy = "jarvis.windows.custom-theme.v1", event = "jarvis-themes", limit = 24;
const isHex = (/** @type {unknown} */ value) => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** @typedef {Record<string, string | number | boolean | null>} Look */
/** @typedef {{ id: string, name: string, values: Look }} Theme */
/** @typedef {{ themes: Theme[], "theme-id": string | null }} Saved */

/** The look values in a set of Appearance values, without the ones that are not set. @param {Record<string, unknown>} values @returns {Look} */
export function lookOf(values) {
  /** @type {Look} */ const look = {};
  for (const name of lookKeys) {
    const value = values[name];
    // The fourth theme's icon was called violet before it was called blue.
    if (colourKeys.includes(name) ? isHex(value) : typeof value === "string" || typeof value === "number") look[name] = isHex(value) ? /** @type {string} */ (value).toUpperCase() : name === "app-icon" && value === "violet" ? "blue" : /** @type {string | number} */ (value);
  }
  return look;
}

/** A stored list, cut to the agreed shape: at most 24 themes, an id of letters, digits, - and _, a name of 1 to 40.
 * @param {unknown} value @returns {Saved} */
export function cleanThemes(value) {
  const from = /** @type {{ themes?: unknown, "theme-id"?: unknown }} */ (value && typeof value === "object" ? value : {});
  /** @type {Theme[]} */ const themes = [];
  for (const item of Array.isArray(from.themes) ? from.themes : []) {
    const id = typeof item?.id === "string" ? item.id : "", name = typeof item?.name === "string" ? item.name.trim().slice(0, 40) : "";
    // An id is unique without regard to case, as the account requires.
    if (!/^[a-z0-9_-]{1,40}$/i.test(id) || !name || themes.some(theme => theme.id.toLowerCase() === id.toLowerCase()) || themes.length >= limit) continue;
    themes.push({ id, name, values: lookOf(item.values && typeof item.values === "object" ? item.values : {}) });
  }
  const chosen = from["theme-id"];
  return { themes, "theme-id": typeof chosen === "string" && (themes.some(theme => theme.id === chosen) || designed.some(([id]) => id === chosen.toLowerCase())) ? chosen : null };
}

/** The themes the account holds, or null when its server does not keep themes.
 * @param {{ effective?: Record<string, unknown>, options?: { fields?: Record<string, unknown> } } | null | undefined} profile @returns {Saved | null} */
export function accountThemes(profile) {
  if (!profile?.options?.fields?.themes) return null;
  return cleanThemes({ themes: profile.effective?.themes, "theme-id": profile.effective?.["theme-id"] });
}

/** The same list written the same way, to tell whether a save would change it. @param {unknown} value */
export const themesText = value => JSON.stringify(cleanThemes({ themes: value }).themes.map(theme =>
  ({ id: theme.id, name: theme.name, values: Object.fromEntries(Object.entries(theme.values).sort(([a], [b]) => a.localeCompare(b))) })));

let cache = { raw: /** @type {string | null | undefined} */ (undefined), value: cleanThemes(null) };
/** The themes kept on this PC. The same list comes back until it changes, so it can be watched. @returns {Saved} */
export function readThemes(store = globalThis.localStorage) {
  let raw = null;
  try {
    raw = store?.getItem(key) ?? null;
    // The one custom theme an earlier version remembered becomes the first of the owner's themes.
    const old = raw === null ? JSON.parse(store?.getItem(legacy) ?? "null") : null;
    if (old && isHex(old.accent)) raw = JSON.stringify({ themes: [{ id: "custom", name: "Custom", values: old }], "theme-id": null });
  } catch { raw = null; }
  if (raw !== cache.raw) { let parsed = null; try { parsed = JSON.parse(raw ?? "null"); } catch { /* An unreadable list is an empty one. */ } cache = { raw, value: cleanThemes(parsed) }; }
  return cache.value;
}

/** @param {Saved} saved */
export function writeThemes(saved, store = globalThis.localStorage) {
  try { store?.setItem(key, JSON.stringify(cleanThemes(saved))); } catch { /* The list then lasts until the app closes. */ }
  globalThis.dispatchEvent?.(new Event(event));
}

/** @param {() => void} change */
export function watchThemes(change) {
  globalThis.addEventListener?.(event, change);
  return () => globalThis.removeEventListener?.(event, change);
}

/** The themes on offer: the four designed ones, with the owner's edits where there are any, then the owner's own.
 * @param {Saved} saved @returns {(Theme & { builtIn: boolean, edited: boolean })[]} */
export function themeList(saved) {
  const own = (/** @type {string} */ id) => saved.themes.find(theme => theme.id === id);
  return [
    ...designed.map(([id = "", name = "", accent = "", second = ""]) => ({ id, name, values: own(id)?.values ?? { accent, "accent-secondary": second, "app-icon": id }, builtIn: true, edited: !!own(id) })),
    ...saved.themes.filter(theme => !designed.some(([id]) => id === theme.id)).map(theme => ({ ...theme, builtIn: false, edited: false })),
  ];
}

/** The id of the theme in use: the one chosen, or the designed theme whose accent is the colour in use.
 * @param {Saved} saved @param {unknown} accent @returns {string | null} */
export function themeInUse(saved, accent) {
  return saved["theme-id"] ?? designed.find(theme => typeof accent === "string" && theme[2]?.toLowerCase() === accent.toLowerCase())?.[0] ?? null;
}

/** The list with a theme added or replaced; null when it is full. @param {Saved} saved @param {Theme} theme @returns {Saved | null} */
export function withTheme(saved, theme) {
  const at = saved.themes.findIndex(item => item.id === theme.id), entry = { id: theme.id, name: theme.name.trim().slice(0, 40), values: lookOf(theme.values) };
  if (at < 0 && saved.themes.length >= limit) return null;
  return { ...saved, themes: at < 0 ? [...saved.themes, entry] : saved.themes.map((item, index) => index === at ? entry : item) };
}

/** The list without a theme. For a designed theme this drops the owner's edits. @param {Saved} saved @param {string} id @returns {Saved} */
export function withoutTheme(saved, id) {
  return { themes: saved.themes.filter(theme => theme.id !== id), "theme-id": saved["theme-id"] === id && !designed.some(([name]) => name === id) ? null : saved["theme-id"] };
}

/** An id for a new theme: `theme-` and eight random hex digits, so a theme made on the phone at the same time never gets the same id.
 * @param {string[]} taken @param {() => number} [random] */
export function themeId(taken, random = () => crypto.getRandomValues(new Uint32Array(1))[0]) {
  const used = [...taken.map(id => id.toLowerCase()), ...designed.map(([id]) => id)];
  for (;;) { const id = "theme-" + (random() >>> 0).toString(16).padStart(8, "0"); if (!used.includes(id)) return id; }
}

/** The account's list as it is now, with this PC's edits applied as steps: each theme added or changed since `base` is put in,
 * each one removed since `base` is taken out, and everything else stays as the account has it, so a theme the phone saved
 * meanwhile is kept. The theme in use is this PC's choice if it made one, and none if that theme is gone.
 * @param {Saved} fresh @param {Saved} base @param {Saved} next @returns {Saved} */
export function applyThemeEdits(fresh, base, next) {
  const key = (/** @type {string} */ id) => id.toLowerCase(), text = (/** @type {Theme | undefined} */ theme) => theme ? themesText([theme]) : "";
  const before = new Map(base.themes.map(theme => [key(theme.id), theme])), after = new Set(next.themes.map(theme => key(theme.id)));
  let themes = fresh.themes.filter(theme => !(before.has(key(theme.id)) && !after.has(key(theme.id))));
  for (const theme of next.themes) {
    if (text(theme) === text(before.get(key(theme.id)))) continue;
    const at = themes.findIndex(item => key(item.id) === key(theme.id));
    themes = at < 0 ? [...themes, theme] : themes.map((item, index) => index === at ? theme : item);
  }
  return cleanThemes({ themes, "theme-id": next["theme-id"] !== base["theme-id"] ? next["theme-id"] : fresh["theme-id"] });
}

/** What choosing a theme writes to the profile: every look setting, so nothing of the theme before is left behind.
 * The second colour is always written, for the devices that read only the profile.
 * Only what this server takes is written: a key it does not know is left out, and so is a value outside its choices.
 * @param {Look} values @param {Record<string, { enum?: string[], minimum?: number, maximum?: number }>} fields @returns {Look} */
export function themeChange(values, fields) {
  /** @type {Look} */ const change = {};
  for (const [name, value] of Object.entries({ ...lookDefaults, ...lookOf(values) })) {
    const field = fields[name];
    if (!field) continue;
    if (field.enum) {
      // A server from before the fourth theme was named blue knows it as violet.
      const choice = field.enum.includes(String(value)) ? value : name === "app-icon" && value === "blue" && field.enum.includes("violet") ? "violet" : undefined;
      if (choice !== undefined) change[name] = choice;
    } else if (typeof value === "number") change[name] = Math.min(field.maximum ?? value, Math.max(field.minimum ?? value, value));
    else change[name] = value;
  }
  return change;
}

/** Whether two looks draw the same. @param {Look} a @param {Look} b */
export function sameLook(a, b) {
  const one = { ...lookDefaults, ...lookOf(a) }, other = { ...lookDefaults, ...lookOf(b) };
  return lookKeys.every(name => one[name] === other[name]);
}
