// The owner's own arrangement of the Health page, on the same grid as Home: twelve columns and fixed rows, each panel
// with its own place and size. Kept per tab; a panel is known by its title. A tab without places is drawn as the page
// lists it, with each panel as tall as its content. Pure rules, no DOM.

export const columns = 12, narrowest = 3, tallest = 16, rowHeight = 72;
export const emptyTab = () => ({ items: {}, hidden: [] });
const texts = value => Array.isArray(value) ? [...new Set(value.filter(item => typeof item === "string" && item && item.length <= 80))].slice(0, 60) : [];
const whole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

/** A stored arrangement made safe: unknown shapes are dropped. */
export function normalize(value) {
  const all = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return all;
  for (const [tab, raw] of Object.entries(value).slice(0, 12)) {
    if (!raw || typeof raw !== "object") continue;
    const items = {};
    for (const [title, box] of Object.entries(raw.items && typeof raw.items === "object" ? raw.items : {}).slice(0, 60))
      if (box && whole(box.x, 1, columns) && whole(box.y, 1, 999) && whole(box.w, narrowest, columns) && whole(box.h, 1, tallest)) items[title] = { x: box.x, y: box.y, w: box.w, h: box.h };
    all[tab] = { items, hidden: texts(raw.hidden) };
  }
  return all;
}

const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const named = list => Object.fromEntries(list.map(({ id, ...box }) => [id, box]));

/** Places panels without overlap, as Home does: a panel stays where it was put; one in the way of the lead (the panel
 *  being moved or resized) or of a panel higher up moves down. A panel without a place takes the first gap that fits. */
function settle(list, lead) {
  const settled = [], free = box => !settled.some(other => hit(box, other));
  const isPlaced = item => item.x >= 1 && item.y >= 1, rank = item => item.y - (item.id === lead ? .5 : 0);
  const placed = list.filter(isPlaced).map(item => ({ ...item, x: Math.min(item.x, columns - item.w + 1) }));
  for (const item of placed.sort((a, b) => rank(a) - rank(b) || a.x - b.x)) {
    let y = item.y;
    while (!free({ ...item, y })) y++;
    settled.push({ ...item, y });
  }
  let x = 1, y = 1;
  for (const item of list.filter(item => !isPlaced(item))) {
    while (x + item.w - 1 > columns || !free({ ...item, x, y })) { if (++x + item.w - 1 > columns) { x = 1; y++; } }
    settled.push({ ...item, x, y });
  }
  return settled;
}

/** The place of every shown panel: the stored one, or the first gap for a panel the arrangement does not know.
 *  `panels` are the panels on the tab as the page lists them, with the width the page gives them. */
export function place(tab, panels) {
  return named(settle(panels.filter(panel => !tab.hidden.includes(panel.title)).map(panel => ({ x: 0, y: 0, w: panel.w, h: 4, ...tab.items[panel.title], id: panel.title }))));
}

/** The same places with one panel changed; it keeps its place and the others make room. */
export function put(places, title, changes) {
  return named(settle(Object.entries(places).map(([id, box]) => ({ ...box, ...(id === title ? changes : {}), id })), title));
}

/** Rows a panel of this height needs, so nothing it shows is cut. */
export const rowsFor = (height, gap) => Math.max(1, Math.min(tallest, Math.ceil((height + gap) / (rowHeight + gap) - .05)));

/** The page's own arrangement as places: the panels in the order and width the page lists them, each as tall as it is drawn. */
export function fromFlow(panels, gap) {
  return named(settle(panels.map(panel => ({ id: panel.title, x: 0, y: 0, w: panel.w, h: rowsFor(panel.height, gap) }))));
}

/** Resizes a panel from one corner; the opposite corner stays where it is. */
export function resize(places, title, corner, size) {
  const item = places[title];
  if (!item) return places;
  const west = corner.endsWith("w"), north = corner.startsWith("n"), right = item.x + item.w - 1, bottom = item.y + item.h - 1;
  const w = Math.max(narrowest, Math.min(size.w, west ? right : columns - item.x + 1)), h = Math.max(1, Math.min(size.h, tallest, north ? bottom : tallest));
  return put(places, title, { w, h, x: west ? right - w + 1 : item.x, y: north ? bottom - h + 1 : item.y });
}

/** Size in grid units for a pointer at (x, y) from the fixed corner. */
export function snap({ x, y, column, gap }) {
  return { w: Math.max(narrowest, Math.min(columns, Math.round((x + gap) / (column + gap)))), h: Math.max(1, Math.min(tallest, Math.round((y + gap) / (rowHeight + gap)))) };
}

/** Whether a tab still has the page's own arrangement. */
export const untouched = tab => !tab || !Object.keys(tab.items).length && !tab.hidden.length;
