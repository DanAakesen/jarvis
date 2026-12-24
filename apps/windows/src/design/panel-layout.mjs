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

/** Panels as tall as what they show: a place keeps their position and width, and the grid grows their rows. */
export const fitsContent = title => title === "Health Briefing";
// Panels that no longer exist. Their saved places are forgotten and the rows they held are given back.
const retired = ["Burned so far"];
const rowsOf = box => Array.from({ length: box.h }, (_, i) => box.y + i);

/** Removes each of `rows` that no box covers, moving the boxes below it up. */
function closeRows(boxes, rows) {
  for (const row of [...new Set(rows)].sort((a, b) => b - a)) {
    if (Object.values(boxes).some(box => box.y <= row && row < box.y + box.h)) continue;
    for (const [title, box] of Object.entries(boxes)) if (box.y > row) boxes[title] = { ...box, y: box.y - 1 };
  }
  return boxes;
}

/** Saved places without retired panels, and without the height once reserved for panels that now fit their content. */
function tidy(items) {
  const kept = {}, freed = [];
  for (const [title, box] of Object.entries(items)) {
    if (retired.includes(title)) { freed.push(...rowsOf(box)); continue; }
    kept[title] = fitsContent(title) ? { ...box, h: shortest } : box;
    if (fitsContent(title)) freed.push(...rowsOf(box).slice(shortest));
  }
  return closeRows(kept, freed);
}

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
    all[tab] = { columns, items: tidy(items), hidden: texts(raw.hidden).filter(title => !retired.includes(title)) };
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
 *  The Health Briefing is the exception: an arrangement saved before it existed gets it at the top.
 *  `compact` closes the rows held only by saved panels that are not drawn (hidden, or belonging to another period). */
export function place(tab, panels, compact = false) {
  const leads = tab.items["Health Briefing"] ? [] : ["Health Briefing"];
  const places = named(settle(panels.filter(panel => !tab.hidden.includes(panel.title)).map(panel => ({ x: 0, y: 0, w: panel.w, h: fitsContent(panel.title) ? shortest : 8, ...(leads.includes(panel.title) ? { x: 1, y: 1 } : {}), ...tab.items[panel.title], id: panel.title })), ...leads));
  if (!compact || !Object.keys(places).length) return places;
  return closeRows(places, Object.entries(tab.items).filter(([title]) => !places[title]).flatMap(([, box]) => rowsOf(box)));
}

/** The same places with one panel changed; it keeps its place and the others make room. */
export function put(places, title, changes) {
  return named(settle(Object.entries(places).map(([id, box]) => ({ ...box, ...(id === title ? changes : {}), id })), title));
}

/** Rows a panel of this height needs, so nothing it shows is cut. */
export const rowsFor = (height, gap) => Math.max(shortest, Math.min(tallest, Math.ceil((height + gap) / rowStep(gap) - .02)));

/** The page's own arrangement as places: the panels in the order and width the page lists them, each as tall as it is drawn. */
export function fromFlow(panels, gap) {
  return named(settle(panels.map(panel => ({ id: panel.title, x: 0, y: 0, w: panel.w, h: fitsContent(panel.title) ? shortest : rowsFor(panel.height, gap) }))));
}

/** Resizes a panel from one corner; the opposite corner stays where it is. */
export function resize(places, title, corner, size) {
  const item = places[title];
  if (!item) return places;
  return put(places, title, resizedBox(item, corner, fitsContent(title) ? { ...size, h: item.h } : size, tallest));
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
