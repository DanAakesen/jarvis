// Home and the panel dashboards use one grid. The distance between two row starts includes the gutter.
// Halving that distance (also in components.css) keeps both edges of an existing widget in place at every density.
export const columns = 24, narrowest = 6, shortest = 2, tallest = 32;
export const rowStep = gap => (72 + gap) / 2;
export const emptyTab = () => ({ columns, items: {}, hidden: [] });

/** Old positions start at 1, while lengths start at 0. Unplaced widgets keep their zero sentinel. */
export function finerBox(box) {
  const edge = n => Number.isInteger(n) && n > 0 ? 2 * n - 1 : 0;
  const length = n => Number.isInteger(n) ? n * 2 : undefined;
  return { x: edge(box.x), y: edge(box.y), w: length(box.w), h: length(box.h) };
}

const texts = value => Array.isArray(value) ? [...new Set(value.filter(item => typeof item === "string" && item && item.length <= 80))].slice(0, 60) : [];
const whole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;

/** A stored arrangement made safe: unknown shapes are dropped. */
export function normalize(value) {
  const all = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return all;
  for (const [tab, raw] of Object.entries(value).slice(0, 12)) {
    if (!raw || typeof raw !== "object") continue;
    const items = {};
    for (const [title, saved] of Object.entries(raw.items && typeof raw.items === "object" ? raw.items : {}).slice(0, 60)) {
      if (!saved) continue;
      const box = raw.columns === columns ? saved : finerBox(saved);
      if (whole(box.x, 1, columns) && whole(box.y, 1, 1999) && whole(box.w, narrowest, columns) && whole(box.h, shortest, tallest)) items[title] = { x: box.x, y: box.y, w: box.w, h: box.h };
    }
    all[tab] = { columns, items, hidden: texts(raw.hidden) };
  }
  return all;
}

const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const named = list => Object.fromEntries(list.map(({ id, ...box }) => [id, box]));

/** Places panels without overlap, as Home does: a panel stays where it was put; one in the way of a lead (the panel
 *  being moved or resized, settled in the order given) or of a panel higher up moves down. A panel without a place takes the first gap that fits. */
export function settle(list, ...leads) {
  const settled = [], free = box => !settled.some(other => hit(box, other));
  const isPlaced = item => item.x >= 1 && item.y >= 1, rank = item => leads.includes(item.id) ? leads.indexOf(item.id) - leads.length : item.y;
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
 *  `panels` are the panels on the tab as the page lists them, with the width the page gives them.
 *  The Health Briefing and today's energy are the exceptions: an arrangement saved before they existed gets them at the top. */
export function place(tab, panels) {
  const briefing = tab.items["Health Briefing"];
  const pins = { "Health Briefing": { x: 1, y: 1 }, "Burned so far": { x: 1, y: briefing ? briefing.y + briefing.h : 1 } };
  const leads = Object.keys(pins).filter(title => !tab.items[title]);
  return named(settle(panels.filter(panel => !tab.hidden.includes(panel.title)).map(panel => ({ x: 0, y: 0, w: panel.w, h: 8, ...(leads.includes(panel.title) ? pins[panel.title] : {}), ...tab.items[panel.title], id: panel.title })), ...leads));
}

/** The same places with one panel changed; it keeps its place and the others make room. */
export function put(places, title, changes) {
  return named(settle(Object.entries(places).map(([id, box]) => ({ ...box, ...(id === title ? changes : {}), id })), title));
}

/** Rows a panel of this height needs, so nothing it shows is cut. */
export const rowsFor = (height, gap) => Math.max(shortest, Math.min(tallest, Math.ceil((height + gap) / rowStep(gap) - .02)));

/** The page's own arrangement as places: the panels in the order and width the page lists them, each as tall as it is drawn. */
export function fromFlow(panels, gap) {
  return named(settle(panels.map(panel => ({ id: panel.title, x: 0, y: 0, w: panel.w, h: rowsFor(panel.height, gap) }))));
}

/** Resizes a panel from one corner; the opposite corner stays where it is. */
export function resize(places, title, corner, size) {
  const item = places[title];
  if (!item) return places;
  return put(places, title, resizedBox(item, corner, size, tallest));
}

export function resizedBox(item, corner, size, limit) {
  const west = corner.endsWith("w"), north = corner.startsWith("n"), right = item.x + item.w - 1, bottom = item.y + item.h - 1;
  const w = Math.max(narrowest, Math.min(size.w, west ? right : columns - item.x + 1));
  const h = Math.max(shortest, Math.min(size.h, limit, north ? bottom : limit));
  return { w, h, x: west ? right - w + 1 : item.x, y: north ? bottom - h + 1 : item.y };
}

/** Work from pointer travel, not the exact pixel grabbed inside a handle. */
export function snap({ x, y, column, gap }) {
  return { dx: Math.round(x / (column + gap)), dy: Math.round(y / rowStep(gap)) };
}

/** Whether a tab still has the page's own arrangement. */
export const untouched = tab => !tab || !Object.keys(tab.items).length && !tab.hidden.length;
