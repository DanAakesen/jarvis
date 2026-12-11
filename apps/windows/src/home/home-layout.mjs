// The Home layout: which widgets are shown, in what order and size, and each widget's own settings.
// Pure functions so the rules can be tested without a window.

/**
 * @typedef {"activity"|"calendar"|"tasks"|"notes"|"factory"|"usage"} WidgetId
 * @typedef {2|3|4|"free"} Grid
 * @typedef {{id:WidgetId,w:number,h:number,hidden:boolean,title:string,chart:string,view:string}} Item
 * @typedef {{grid:Grid,items:Item[]}} Layout
 */

export const columns = 12;
export const minSpan = 3;
export const maxRows = 12;

/** @type {Record<WidgetId,{title:string,w:number,h:number,charts:string[],views:string[],autoHeight?:boolean}>} */
export const widgets = {
  activity: { title: "Activity", w: 12, h: 2, charts: ["bars", "line", "area", "numbers"], views: ["Day", "Week", "Month"], autoHeight: true },
  calendar: { title: "Calendar", w: 5, h: 4, charts: [], views: ["agenda", "week", "month"] },
  tasks: { title: "Tasks", w: 4, h: 4, charts: [], views: ["All", "Work", "Personal"] },
  notes: { title: "Notes", w: 3, h: 4, charts: [], views: [] },
  factory: { title: "Factory", w: 7, h: 5, charts: ["bars", "table", "numbers"], views: [] },
  usage: { title: "Usage", w: 5, h: 5, charts: ["stacked", "bars", "line", "area", "numbers", "table"], views: [] },
};
export const chartNames = { stacked: "Stacked bars", bars: "Bars", line: "Line", area: "Area", numbers: "Numbers only", table: "Table" };
const defaultView = { activity: "Week", calendar: "agenda", tasks: "All" };
const ids = /** @type {WidgetId[]} */ (Object.keys(widgets));

/** @param {WidgetId} id @returns {Item} */
function fresh(id) {
  const spec = widgets[id];
  return { id, w: spec.w, h: spec.h, hidden: false, title: "", chart: spec.charts[0] ?? "", view: defaultView[id] ?? "" };
}

/** @returns {Layout} */
export function defaultLayout() {
  return { grid: "free", items: ids.map(fresh) };
}

const whole = (value, low, high, fallback) =>
  Number.isInteger(value) ? Math.max(low, Math.min(high, value)) : fallback;

/** Accepts anything read from storage and returns a usable layout. Unknown widgets are dropped and new ones are added at the end.
 * @param {unknown} saved @returns {Layout} */
export function normalize(saved) {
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
      hidden: raw.hidden === true,
      title: typeof raw.title === "string" ? raw.title.trim().slice(0, 60) : "",
      chart: spec.charts.includes(raw.chart) ? raw.chart : base.chart,
      view: spec.views.includes(raw.view) ? raw.view : base.view,
    });
  }
  for (const id of ids) if (!items.some(item => item.id === id)) items.push(fresh(id));
  return { grid, items };
}

/** Columns a widget takes in the current grid: its own width in Free, an equal share otherwise.
 * @param {Layout} layout @param {Item} item */
export function span(layout, item) {
  return layout.grid === "free" ? item.w : columns / layout.grid;
}

/** @param {Layout} layout @param {WidgetId} id @param {Partial<Item>} changes @returns {Layout} */
export function change(layout, id, changes) {
  return normalize({ ...layout, items: layout.items.map(item => item.id === id ? { ...item, ...changes } : item) });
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

/** @param {Item} item */
export const titleOf = item => item.title || widgets[item.id].title;
