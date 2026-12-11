// Row height and padding of the design system, kept on this PC. The design names four steps; cosy is its default.
// The server's Appearance profile has no density yet, so the choice does not follow the owner to other devices.

/** @type {[string, string, number][]} id, name, the scale of row height and padding */
export const densities = [["compact", "Compact", .8], ["cosy", "Cosy", .9], ["standard", "Standard", 1], ["spacious", "Spacious", 1.12]];
const key = "jarvis.windows.density.v1", event = "jarvis-density";

/** @param {unknown} value */
export const validDensity = value => densities.some(([id]) => id === value) ? /** @type {string} */ (value) : "cosy";

export function readDensity(store = globalThis.localStorage) {
  try { return validDensity(store?.getItem(key)); } catch { return "cosy"; }
}

/** Puts the choice on the page; components.css reads it from the root. */
export function applyDensity(name = readDensity(), root = globalThis.document?.documentElement) {
  if (root) root.dataset.density = validDensity(name);
}

/** @param {string} name */
export function setDensity(name, store = globalThis.localStorage) {
  const next = validDensity(name);
  try { store?.setItem(key, next); } catch { /* The choice then lasts until the app closes. */ }
  applyDensity(next);
  globalThis.dispatchEvent?.(new Event(event));
}

/** @param {() => void} change */
export function watchDensity(change) {
  globalThis.addEventListener?.(event, change);
  return () => globalThis.removeEventListener?.(event, change);
}
