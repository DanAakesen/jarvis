// The owner's choice of columns for a table: their order, the hidden ones and the widths that were dragged. Kept per table on this PC.

/** @typedef {{ order: string[], hidden: string[], widths: Record<string, number> }} ColumnChoice */
const storageKey = "jarvis.windows.table-columns.v1";
const empty = () => ({ order: [], hidden: [], widths: {} });

/** A stored choice made safe to use. @param {unknown} value @returns {ColumnChoice} */
export function validChoice(value) {
  const v = /** @type {any} */ (value), names = list => Array.isArray(list) ? [...new Set(list.filter(name => typeof name === "string" && name.length <= 200))].slice(0, 64) : [];
  const widths = Object.fromEntries(Object.entries(v && typeof v.widths === "object" && v.widths ? v.widths : {}).filter(([, w]) => typeof w === "number" && w >= 40 && w <= 900).slice(0, 64));
  return { order: names(v?.order), hidden: names(v?.hidden), widths };
}
function all() { try { const value = JSON.parse(localStorage.getItem(storageKey) ?? "{}"); return value && typeof value === "object" ? value : {}; } catch { return {}; } }
/** @param {string} id @returns {ColumnChoice} */
export const readColumns = id => typeof localStorage === "undefined" ? empty() : validChoice(all()[id]);
/** @param {string} id @param {ColumnChoice} choice */
export function writeColumns(id, choice) {
  try {
    const store = all(), plain = !choice.order.length && !choice.hidden.length && !Object.keys(choice.widths).length;
    if (plain) delete store[id]; else store[id] = choice;
    localStorage.setItem(storageKey, JSON.stringify(store));
  } catch { /* The arrangement then lasts for this visit only. */ }
}

/** The columns to draw, in order: the chosen order first, then columns the choice does not know (a new column keeps its
 *  place after the one before it), without the hidden ones. At least one column always shows.
 *  @param {string[]} keys the table's own columns in its own order @param {ColumnChoice} choice */
export function arrange(keys, choice) {
  const order = choice.order.filter(key => keys.includes(key));
  for (const [i, key] of keys.entries()) if (!order.includes(key)) order.splice(i ? order.indexOf(keys[i - 1]) + 1 : 0, 0, key);
  const shown = order.filter(key => !choice.hidden.includes(key));
  return shown.length ? shown : order.slice(0, 1);
}
/** The choice after a column is dropped on another: it takes that column's place. @param {string[]} keys @param {ColumnChoice} choice @param {string} from @param {string} to */
export function moveColumn(keys, choice, from, to) {
  const order = arrange(keys, { ...choice, hidden: [] }), at = order.indexOf(to);
  if (!order.includes(from) || at < 0 || from === to) return choice;
  const next = order.filter(key => key !== from);
  next.splice(at, 0, from);
  return { ...choice, order: next };
}
