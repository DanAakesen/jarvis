import { columns, narrowest, shortest, finerBox, settle, resizedBox } from "../design/panel-layout.mjs";

// The Home layout: which widgets are shown, in what order and size, and each widget's own settings.
// Pure functions so the rules can be tested without a window.

/**
 * @typedef {"briefing"|"activity"|"calendar"|"tasks"|"notes"|"mail"|"factory"|"usage"} WidgetId
 * @typedef {2|3|4|"free"} Grid
 * @typedef {{id:WidgetId,w:number,h:number,x:number,y:number,hidden:boolean,title:string,chart:string,parts:Record<string,string>,colours:Record<string,number>,off:string[],view:string}} Item
 * `chart` is the chart type of the widget; `parts` holds the type of a single chart in it that was given its own,
 * and `colours` the slot of the theme's chart colours (2 to 5) of a single chart that does not use the first.
 * `off` lists the parts of the widget (the Activity tiles, the parts of a task or note row) that are not shown.
 * `x` and `y` are the column and row of the top left corner in the Free grid, from 1; 0 means not placed yet.
 * @typedef {{columns:number,grid:Grid,items:Item[]}} Layout
 */

const maxRows = 24;

/** @type {Record<WidgetId,{title:string,w:number,h:number,charts:string[],views:string[],pieces?:Record<string,string>,bare?:boolean,autoHeight?:boolean}>}
 * `pieces` are the parts of a widget that can be left out. One always stays, unless the widget is `bare`: its rows keep their title when every part is off. */
export const widgets = {
  // The message from Jarvis: full width and shallow, first on Home. It has no header, charts or parts of its own.
  briefing: { title: "Home", w: 12, h: 2, charts: [], views: [] },
  activity: { title: "Activity", w: 12, h: 4, charts: ["auto", "bars", "line", "area", "dots", "heat", "numbers"], views: ["Day", "Week", "Month"], autoHeight: true,
    pieces: { gym: "Gym", run: "Runs", steps: "Steps", sleep: "Sleep", protein: "Protein", active: "Active", budget: "Budget", deficit: "Deficit", resting: "Resting HR" } },
  calendar: { title: "Calendar", w: 5, h: 4, charts: [], views: ["agenda", "week", "month"] },
  tasks: { title: "Tasks", w: 4, h: 4, charts: [], views: ["All", "Work", "Personal"], pieces: { priority: "Priority", list: "List", due: "Due" }, bare: true },
  notes: { title: "Notes", w: 3, h: 4, charts: [], views: [], pieces: { changed: "Changed", text: "Text", folder: "Folder" }, bare: true },
  factory: { title: "Factory", w: 7, h: 5, charts: ["bars", "table", "numbers"], views: [] },
  usage: { title: "Usage", w: 5, h: 5, charts: ["stacked", "grouped", "bars", "line", "area", "heat", "numbers", "table"], views: [] },
  mail: { title: "Mail", w: 4, h: 5, charts: [], views: ["Needs reply", "All", "Unread", "Waiting"], pieces: { sender: "Sender", subject: "Subject", preview: "Preview", time: "Time" } },
};
export const chartNames = { auto: "Best for each", stacked: "Stacked bars", grouped: "Grouped bars", bars: "Bars", line: "Line", area: "Area", dots: "Dots", heat: "Heatmap", numbers: "Numbers only", table: "Table" };
const defaultView = { activity: "Day", calendar: "agenda", tasks: "All", mail: "Needs reply" };
const ids = /** @type {WidgetId[]} */ (Object.keys(widgets));

/** @param {WidgetId} id @returns {Item} */
function fresh(id) {
  const spec = widgets[id];
  return { id, w: 2 * spec.w, h: 2 * spec.h, x: 0, y: 0, hidden: false, title: "", chart: spec.charts[0] ?? "", parts: {}, colours: {}, off: [], view: defaultView[id] ?? "" };
}

/** @returns {Layout} */
export function defaultLayout() {
  return normalize({ columns, grid: "free", items: ids.map(fresh) });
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
    const box = source.columns === columns ? raw : finerBox(raw);
    items.push({
      id,
      w: whole(box.w, narrowest, columns, base.w),
      h: whole(box.h, shortest, maxRows, base.h),
      x: whole(box.x, 0, columns, 0),
      y: whole(box.y, 0, 1999, 0),
      hidden: raw.hidden === true,
      title: typeof raw.title === "string" ? raw.title.trim().slice(0, 60) : "",
      chart: spec.charts.includes(raw.chart) ? raw.chart : base.chart,
      parts: Object.fromEntries(Object.entries(raw.parts && typeof raw.parts === "object" ? raw.parts : {}).filter(([key, chart]) => /^[a-z]{1,20}$/.test(key) && spec.charts.includes(chart)).slice(0, 12)),
      colours: Object.fromEntries(Object.entries(raw.colours && typeof raw.colours === "object" ? raw.colours : {}).filter(([key, slot]) => spec.charts.length > 0 && /^[a-z]{1,20}$/.test(key) && [2, 3, 4, 5].includes(slot)).slice(0, 12)),
      off: Object.keys(spec.pieces ?? {}).filter(piece => Array.isArray(raw.off) && raw.off.includes(piece)).slice(0, Math.max(0, Object.keys(spec.pieces ?? {}).length - (spec.bare ? 0 : 1))),
      view: spec.views.includes(raw.view) ? raw.view : base.view,
    });
  }
  // A layout saved before the Home widget existed gets it first and full width; every placed widget makes room below it.
  if (items.length && !items.some(item => item.id === "briefing")) {
    const lead = fresh("briefing"), room = lead.h;
    items.unshift({ ...lead, w: columns, x: grid === "free" ? 1 : 0, y: grid === "free" ? 1 : 0 });
    if (grid === "free") for (const item of items.slice(1)) if (item.y > 0) item.y += room;
  }
  for (const id of ids) if (!items.some(item => item.id === id)) items.push(fresh(id));
  return { columns, grid, items: grid === "free" ? arrange(items, lead) : items };
}

/** @param {Item[]} items @param {string} [lead] @returns {Item[]} */
function arrange(items, lead) {
  const placed = settle(items.filter(item => !item.hidden), lead);
  return items.map(item => placed.find(other => other.id === item.id) ?? { ...item, x: 0, y: 0 });
}

/** The shown widgets in reading order: by place in the Free grid, by the list otherwise.
 * @param {Layout} layout */
export function shownItems(layout) {
  const shown = layout.items.filter(item => !item.hidden);
  return layout.grid === "free" ? shown.sort((a, b) => a.y - b.y || a.x - b.x) : shown;
}

/** The rows the Free grid shows when one widget takes less room than its saved size: none (the Home message with nothing to say)
 * or `keep` rows (the Day card fitted to its content). Only what lay below it moves up, by at most the rows freed and never into
 * another widget; the saved places stay as they are. Other grids flow by themselves and need no rows.
 * @param {Layout} layout @param {WidgetId} id @returns {Record<string,number>} row of every shown widget that takes room */
export function reclaimRows(layout, id, keep = 0) {
  /** @type {Record<string,number>} */
  const rows = {};
  const gone = layout.items.find(item => item.id === id && !item.hidden);
  if (!gone || layout.grid !== "free" || keep >= gone.h) return rows;
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  /** @type {Item[]} */
  const placed = [];
  for (const item of layout.items.filter(other => !other.hidden && (keep || other.id !== id)).sort((a, b) => a.y - b.y || a.x - b.x)) {
    let y = item.y;
    if (item.y >= gone.y + gone.h) while (y > Math.max(1, item.y - (gone.h - keep)) && !placed.some(other => hit({ ...item, y: y - 1 }, other))) y--;
    placed.push({ ...item, y, h: item.id === id ? keep : item.h });
    rows[item.id] = y;
  }
  return rows;
}

/** Columns a widget takes in the current grid: its own width in Free, an equal share otherwise.
 * @param {Layout} layout @param {Item} item */
export function span(layout, item) {
  return layout.grid === "free" ? item.w : item.id === "briefing" ? columns : columns / layout.grid;
}

/** @param {Layout} layout @param {WidgetId} id @param {Partial<Item>} changes @returns {Layout} */
export function change(layout, id, changes) {
  return normalize({ ...layout, items: layout.items.map(item => item.id === id ? { ...item, ...changes } : item) }, id);
}

/** Hides a widget without deleting it or its settings.
 * @param {Layout} layout @param {WidgetId} id @returns {Layout} */
export function hideWidget(layout, id) {
  return change(layout, id, { hidden: true });
}

/** Restores a hidden widget with its saved settings intact.
 * @param {Layout} layout @param {WidgetId} id @returns {Layout} */
export function restoreWidget(layout, id) {
  return change(layout, id, { hidden: false });
}

/** Resizes a widget from one corner; the opposite corner stays where it is. Width changes only in the Free grid.
 * @param {Layout} layout @param {WidgetId} id @param {"nw"|"ne"|"sw"|"se"} corner @param {{w:number,h:number}} size @returns {Layout} */
export function resize(layout, id, corner, size) {
  const item = layout.items.find(item => item.id === id);
  if (!item) return layout;
  if (layout.grid !== "free") return change(layout, id, { h: size.h });
  return change(layout, id, resizedBox(item, corner, size, maxRows));
}

/** Move by the pointer or keyboard delta, or one place in equal-column grids.
 * @param {Layout} layout @param {WidgetId} id @param {number} dx @param {number} dy @returns {Layout} */
export function shift(layout, id, dx, dy) {
  const item = layout.items.find(item => item.id === id);
  if (!item) return layout;
  if (layout.grid !== "free") return step(layout, id, /** @type {-1|1} */ (dx || dy));
  return change(layout, id, { x: Math.max(1, Math.min(columns - item.w + 1, item.x + dx)), y: Math.max(1, item.y + dy) });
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

/** A layout saved before the Activity widget could draw each tile in the way that suits it had "bars" as the type nobody
 * chose. It takes the new default once; a type picked for a single tile is kept.
 * @param {Layout} layout @returns {Layout} */
export function adoptAuto(layout) {
  return { ...layout, items: layout.items.map(item => item.id === "activity" && item.chart === "bars" ? { ...item, chart: "auto" } : item) };
}

/** @param {Layout} layout @returns {Layout} */
export function adoptDay(layout) {
  const item = layout.items.find(item => item.id === "activity");
  if (!item || item.view !== "Week") return layout;
  // Untouched widgets also take the taller default the Day card is drawn for; a resized one keeps its height.
  return change(layout, "activity", { view: "Day", ...(item.h === 4 ? { h: 2 * widgets.activity.h } : {}) });
}

/** @param {Item} item */
export const titleOf = item => item.title || widgets[item.id].title;
