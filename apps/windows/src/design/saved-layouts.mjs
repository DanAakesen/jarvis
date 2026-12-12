// Named arrangements of a page (Home, Health), kept on this PC beside the arrangement in use.

export const layoutLimit = 12;
/** @param {unknown} value */
export const layoutName = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, 40) : "";

/** Whatever was read from storage as a usable list: named, one per name, at most twelve.
 * @param {unknown} value @returns {{name:string,layout:object}[]} */
export function validLayouts(value) {
  const list = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const name = layoutName(entry?.name);
    if (!name || !entry.layout || typeof entry.layout !== "object" || list.some(other => other.name.toLowerCase() === name.toLowerCase())) continue;
    list.push({ name, layout: entry.layout });
  }
  return list.slice(0, layoutLimit);
}

/** @param {string} key */
export function readLayouts(key, store = globalThis.localStorage) {
  try { return validLayouts(JSON.parse(store?.getItem(key) ?? "[]")); } catch { return []; }
}

/** @param {string} key @param {{name:string,layout:object}[]} list @returns {boolean} whether it was kept */
export function writeLayouts(key, list, store = globalThis.localStorage) {
  try { store?.setItem(key, JSON.stringify(validLayouts(list))); return true; } catch { return false; }
}

/** The list with this arrangement under this name; a name that exists is replaced, and the oldest goes when the list is full.
 * @param {{name:string,layout:object}[]} list @param {string} name @param {object} layout */
export function withLayout(list, name, layout) {
  const clean = layoutName(name);
  if (!clean) return list;
  return [...list.filter(entry => entry.name.toLowerCase() !== clean.toLowerCase()), { name: clean, layout }].slice(-layoutLimit);
}

/** @param {{name:string,layout:object}[]} list @param {string} name */
export const withoutLayout = (list, name) => list.filter(entry => entry.name !== name);
