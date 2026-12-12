// Row height and padding of the design system. The design names four steps; cosy is its default.
// The account holds the step (appearance.density) and every device follows it. This PC keeps a copy, so the first page
// is drawn at the right size before the account answers. An older account holds only compact or comfortable; this PC
// then keeps its finer step.

/** @type {[string, string, number][]} id, name, the scale of row height and padding */
export const densities = [["compact", "Compact", .8], ["cosy", "Cosy", .9], ["standard", "Standard", 1], ["spacious", "Spacious", 1.12]];
const key = "jarvis.windows.density.v1", sharedKey = "jarvis.windows.density.shared.v1", event = "jarvis-density";

/** @param {unknown} value */
export const validDensity = value => densities.some(([id]) => id === value) ? /** @type {string} */ (value) : "cosy";

export function readDensity(store = globalThis.localStorage) {
  try { return validDensity(store?.getItem(key)); } catch { return "cosy"; }
}

/** What the account holds for a step: the step itself, or for a server that knows only two, compact or comfortable.
 * @param {string} step @param {string[]} [choices] the values the server takes */
export const sharedDensity = (step, choices = ["compact", "comfortable"]) => choices.includes(step) ? step : step === "compact" ? "compact" : "comfortable";

/** The step to draw with: the one kept on this PC, unless the account says the other of compact and comfortable.
 * @param {unknown} shared @param {string} local */
export function stepFor(shared, local = readDensity()) {
  if (shared !== "compact" && shared !== "comfortable") return validDensity(local);
  return sharedDensity(validDensity(local)) === shared ? validDensity(local) : shared === "compact" ? "compact" : "cosy";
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

/** Follows the account: when its value changes (on another device, or once a choice here is saved) this PC takes it.
 * A first look at a step takes it too. The old comfortable moves this PC to the nearest step only when it changes.
 * @param {unknown} shared */
export function followShared(shared, store = globalThis.localStorage) {
  if (typeof shared !== "string" || shared !== "comfortable" && !densities.some(([id]) => id === shared)) return;
  let seen = null;
  try { seen = store?.getItem(sharedKey) ?? null; store?.setItem(sharedKey, shared); } catch { return; }
  if (seen === shared) return;
  if (shared === "comfortable") { if (seen !== null) setDensity(stepFor(shared, readDensity(store)), store); }
  else if (readDensity(store) !== shared) setDensity(shared, store);
}

const choice = "jarvis-density-choice";
/** The owner picks a step: it is drawn at once, and the account is asked to keep it (useAppearance listens). @param {string} name */
export function chooseDensity(name) {
  setDensity(name);
  globalThis.dispatchEvent?.(new CustomEvent(choice, { detail: validDensity(name) }));
}
/** @param {(step: string) => void} change */
export function watchDensityChoice(change) {
  const listener = (/** @type {Event} */ e) => change(/** @type {CustomEvent<string>} */ (e).detail);
  globalThis.addEventListener?.(choice, listener);
  return () => globalThis.removeEventListener?.(choice, listener);
}

/** @param {() => void} change */
export function watchDensity(change) {
  globalThis.addEventListener?.(event, change);
  return () => globalThis.removeEventListener?.(event, change);
}
