// The Home layout: which widgets are shown, in what order and size, and each widget's own settings.
// Pure functions so the rules can be tested without a window.

/**
 * @typedef {"activity"|"calendar"|"tasks"|"notes"|"factory"|"usage"} WidgetId
 * @typedef {2|3|4|"free"} Grid
 * @typedef {{id:WidgetId,w:number,h:number,x:number,y:number,hidden:boolean,title:string,chart:string,parts:Record<string,string>,colours:Record<string,number>,off:string[],view:string}} Item
 * `chart` is the chart type of the widget; `parts` holds the type of a single chart in it that was given its own,
 * and `colours` the slot of the theme's chart colours (2 to 5) of a single chart that does not use the first.
 * `off` lists the parts of the widget (the Activity tiles, the parts of a task or note row) that are not shown.
 * `x` and `y` are the column and row of the top left corner in the Free grid, from 1; 0 means not placed yet.
 * @typedef {{grid:Grid,items:Item[]}} Layout
 */

export const columns = 12;
export const minSpan = 3;
export const maxRows = 12;

/** @type {Record<WidgetId,{title:string,w:number,h:number,charts:string[],views:string[],pieces?:Record<string,string>,bare?:boolean,autoHeight?:boolean}>}
 * `pieces` are the parts of a widget that can be left out. One always stays, unless the widget is `bare`: its rows keep their title when every part is off. */
export const widgets = {
  activity: { title: "Activity", w: 12, h: 2, charts: ["auto", "bars", "line", "area", "dots", "heat", "numbers"], views: ["Day", "Week", "Month"], autoHeight: true,
    pieces: { gym: "Gym", run: "Runs", steps: "Steps", sleep: "Sleep", active: "Active", budget: "Budget", deficit: "Deficit", resting: "Resting HR" } },
  calendar: { title: "Calendar", w: 5, h: 4, charts: [], views: ["agenda", "week", "month"] },
  tasks: { title: "Tasks", w: 4, h: 4, charts: [], views: ["All", "Work", "Personal"], pieces: { priority: "Priority", list: "List", due: "Due" }, bare: true },
  notes: { title: "Notes", w: 3, h: 4, charts: [], views: [], pieces: { changed: "Changed", text: "Text", folder: "Folder" }, bare: true },
  factory: { title: "Factory", w: 7, h: 5, charts: ["bars", "table", "numbers"], views: [] },
  usage: { title: "Usage", w: 5, h: 5, charts: ["stacked", "grouped", "bars", "line", "area", "heat", "numbers", "table"], views: [] },
};
export const chartNames = { auto: "Best for each", stacked: "Stacked bars", grouped: "Grouped bars", bars: "Bars", line: "Line", area: "Area", dots: "Dots", heat: "Heatmap", numbers: "Numbers only", table: "Table" };
const defaultView = { activity: "Week", calendar: "agenda", tasks: "All" };
const ids = /** @type {WidgetId[]} */ (Object.keys(widgets));

/** @param {WidgetId} id @returns {Item} */
function fresh(id) {
  const spec = widgets[id];
  return { id, w: spec.w, h: spec.h, x: 0, y: 0, hidden: false, title: "", chart: spec.charts[0] ?? "", parts: {}, colours: {}, off: [], view: defaultView[id] ?? "" };
}

/** @returns {Layout} */
export function defaultLayout() {
  return normalize({ grid: "free", items: ids.map(fresh) });
}

const whole = (value, low, high, fallback) =>
  Number.isInteger(value) ? Math.max(low, Math.min(high, value)) : fallback;

/** Accepts anything read from storage and returns a usable layout. Unknown widgets are dropped and new ones are added at the end.
 * In the Free grid every shown widget gets a place; `lead` is the widget being moved or resized, which keeps its place when two collide.
 * @param {unknown} saved @param {string} [lead] @returns {Layout} */
export function normalize(saved, lead) {
  const source = saved && typeof saved === "object" ? /** @type {Record<string,unknown>} */ (saved) : {};
  const grid = /** @type {Grid} */ ([2, 3, 4, "free"].includes(/** @type {never} */ (source.grid)) ? source.grid : "free");
  /** @type {Item[]} */
  const items = [];
  for (const raw of Array.isArray(source.items) ? source.items : []) {
    const id = raw?.id;
    if (!ids.includes(id) || items.some(item => item.id === id)) continue;
    const base = fresh(id), spec = widgets[/** @type {WidgetId} */ (id)];
    items.push({
      id,
      w: whole(raw.w, minSpan, columns, base.w),
      h: whole(raw.h, 1, maxRows, base.h),
      x: whole(raw.x, 0, columns, 0),
      y: whole(raw.y, 0, 999, 0),
      hidden: raw.hidden === true,
      title: typeof raw.title === "string" ? raw.title.trim().slice(0, 60) : "",
      chart: spec.charts.includes(raw.chart) ? raw.chart : base.chart,
      parts: Object.fromEntries(Object.entries(raw.parts && typeof raw.parts === "object" ? raw.parts : {}).filter(([key, chart]) => /^[a-z]{1,20}$/.test(key) && spec.charts.includes(chart)).slice(0, 12)),
      colours: Object.fromEntries(Object.entries(raw.colours && typeof raw.colours === "object" ? raw.colours : {}).filter(([key, slot]) => spec.charts.length > 0 && /^[a-z]{1,20}$/.test(key) && [2, 3, 4, 5].includes(slot)).slice(0, 12)),
      off: Object.keys(spec.pieces ?? {}).filter(piece => Array.isArray(raw.off) && raw.off.includes(piece)).slice(0, Math.max(0, Object.keys(spec.pieces ?? {}).length - (spec.bare ? 0 : 1))),
      view: spec.views.includes(raw.view) ? raw.view : base.view,
    });
  }
  for (const id of ids) if (!items.some(item => item.id === id)) items.push(fresh(id));
  return { grid, items: grid === "free" ? arrange(items, lead) : items };
}

const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Places the shown widgets in the Free grid without overlap. A widget stays where it was put, empty cells around it
 * included; one that is in the way of the lead, or of a widget higher up, moves down. A widget without a place (a layout saved
 * before places existed, or a widget just added) takes the first gap that fits, in the order of the list.
 * @param {Item[]} items @param {string} [lead] @returns {Item[]} */
function arrange(items, lead) {
  /** @type {Item[]} */
  const settled = [];
  const free = box => !settled.some(other => hit(box, other));
  const shown = items.filter(item => !item.hidden), isPlaced = item => item.x >= 1 && item.y >= 1;
  const rank = item => item.y - (item.id === lead ? 0.5 : 0);
  const placed = shown.filter(isPlaced).map(item => ({ ...item, x: Math.min(item.x, columns - item.w + 1) }));
  for (const item of placed.sort((a, b) => rank(a) - rank(b) || a.x - b.x)) {
    let y = item.y;
    while (!free({ ...item, y })) y++;
    settled.push({ ...item, y });
  }
  let x = 1, y = 1;
  for (const item of shown.filter(item => !isPlaced(item))) {
    while (x + item.w - 1 > columns || !free({ ...item, x, y })) { if (++x + item.w - 1 > columns) { x = 1; y++; } }
    settled.push({ ...item, x, y });
  }
  return items.map(item => settled.find(other => other.id === item.id) ?? { ...item, x: 0, y: 0 });
}

/** The shown widgets in reading order: by place in the Free grid, by the list otherwise.
 * @param {Layout} layout */
export function shownItems(layout) {
  const shown = layout.items.filter(item => !item.hidden);
  return layout.grid === "free" ? shown.sort((a, b) => a.y - b.y || a.x - b.x) : shown;
}

/** Columns a widget takes in the current grid: its own width in Free, an equal share otherwise.
 * @param {Layout} layout @param {Item} item */
export function span(layout, item) {
  return layout.grid === "free" ? item.w : columns / layout.grid;
}

/** @param {Layout} layout @param {WidgetId} id @param {Partial<Item>} changes @returns {Layout} */
export function change(layout, id, changes) {
  return normalize({ ...layout, items: layout.items.map(item => item.id === id ? { ...item, ...changes } : item) }, id);
}

/** Resizes a widget from one corner; the opposite corner stays where it is. Width changes only in the Free grid.
 * @param {Layout} layout @param {WidgetId} id @param {"nw"|"ne"|"sw"|"se"} corner @param {{w:number,h:number}} size @returns {Layout} */
export function resize(layout, id, corner, size) {
  const item = layout.items.find(item => item.id === id);
  if (!item) return layout;
  if (layout.grid !== "free") return change(layout, id, { h: size.h });
  const west = corner.endsWith("w"), north = corner.startsWith("n"), right = item.x + item.w - 1, bottom = item.y + item.h - 1;
  const w = Math.max(minSpan, Math.min(size.w, west ? right : columns - item.x + 1));
  const h = Math.max(1, Math.min(size.h, maxRows, north ? bottom : maxRows));
  return change(layout, id, { w, h, x: west ? right - w + 1 : item.x, y: north ? bottom - h + 1 : item.y });
}

/** Moves a widget one step with the keyboard. In the Free grid it moves one column sideways, or past the nearest
 * widget below it or up one row; in the other grids it moves one place in the order.
 * @param {Layout} layout @param {WidgetId} id @param {-1|0|1} dx @param {-1|0|1} dy @returns {Layout} */
export function shift(layout, id, dx, dy) {
  const item = layout.items.find(item => item.id === id);
  if (!item) return layout;
  if (layout.grid !== "free") return step(layout, id, /** @type {-1|1} */ (dx || dy));
  if (dx) return change(layout, id, { x: Math.max(1, Math.min(columns - item.w + 1, item.x + dx)) });
  if (dy < 0) return change(layout, id, { y: Math.max(1, item.y - 1) });
  // Down: one row, or past the widget directly below, which then keeps its rows.
  const below = layout.items.find(other => !other.hidden && other.id !== id && other.x < item.x + item.w && item.x < other.x + other.w && other.y === item.y + item.h);
  return change(layout, id, { y: below ? below.y + 1 : item.y + 1 });
}

/** Moves a widget so it takes the place of another one.
 * @param {Layout} layout @param {WidgetId} id @param {WidgetId} target @returns {Layout} */
export function move(layout, id, target) {
  const from = layout.items.findIndex(item => item.id === id), to = layout.items.findIndex(item => item.id === target);
  if (from < 0 || to < 0 || from === to) return layout;
  const items = layout.items.slice();
  items.splice(to, 0, ...items.splice(from, 1));
  return { ...layout, items };
}

/** Moves a widget one place among the widgets that are shown.
 * @param {Layout} layout @param {WidgetId} id @param {-1|1} direction @returns {Layout} */
export function step(layout, id, direction) {
  const shown = layout.items.filter(item => !item.hidden);
  const target = shown[shown.findIndex(item => item.id === id) + direction];
  return target ? move(layout, id, target.id) : layout;
}

/** Size in grid units for a pointer at (x, y) from the widget's top left corner.
 * @param {{x:number,y:number,column:number,row:number,gap:number}} pointer */
export function snap({ x, y, column, row, gap }) {
  return {
    w: Math.max(minSpan, Math.min(columns, Math.round((x + gap) / (column + gap)))),
    h: Math.max(1, Math.min(maxRows, Math.round((y + gap) / (row + gap)))),
  };
}

/** A layout saved before the Activity widget could draw each tile in the way that suits it had "bars" as the type nobody
 * chose. It takes the new default once; a type picked for a single tile is kept.
 * @param {Layout} layout @returns {Layout} */
export function adoptAuto(layout) {
  return { ...layout, items: layout.items.map(item => item.id === "activity" && item.chart === "bars" ? { ...item, chart: "auto" } : item) };
}

/** @param {Item} item */
export const titleOf = item => item.title || widgets[item.id].title;
