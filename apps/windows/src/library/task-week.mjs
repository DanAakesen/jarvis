// The figures of the Tasks page that are derived from the tasks themselves: the week strip and the word count of a note.
// Pure functions, so the counts can be tested without the page.

/**
 * @typedef {{due:string,time:string,priority:string,done:boolean}} TaskIn
 * @typedef {{key:string,date:string,today:boolean,count:number,foot:string}} Tile
 */

const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
const parse = (/** @type {string} */ day) => { const [y, m, d] = day.split("-").map(Number); return new Date(y, m - 1, d); };
const format = (/** @type {Date} */ date) => date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate());

/** The seven local dates from `today` on (YYYY-MM-DD): days that have passed are the overdue tile's business.
 * @param {string} today @returns {string[]} */
export function weekDays(today) {
  const start = parse(today);
  return Array.from({ length: 7 }, (_, i) => { const day = new Date(start); day.setDate(start.getDate() + i); return format(day); });
}

/** One tile for overdue tasks and one per day of the seven days from today, each with its count of open tasks and a short note.
 * @param {TaskIn[]} tasks @param {string} today @returns {Tile[]} */
export function weekStrip(tasks, today) {
  const late = tasks.filter(task => !task.done && task.due && task.due < today);
  const oldest = late.reduce((min, task) => task.due < min ? task.due : min, today);
  const age = Math.round((parse(today).getTime() - parse(oldest).getTime()) / 86400000);
  /** @type {Tile[]} */
  const tiles = [{ key: "overdue", date: "", today: false, count: late.length, foot: late.length ? "oldest " + age + (age === 1 ? " day" : " days") : "none" }];
  for (const date of weekDays(today)) {
    const due = tasks.filter(task => task.due === date), open = due.filter(task => !task.done);
    const high = open.filter(task => task.priority === "High").length, done = due.length - open.length;
    const first = open.map(task => task.time).filter(Boolean).sort()[0];
    const parts = [high ? high + " high" : "", done ? done + " done" : ""].filter(Boolean);
    tiles.push({ key: date, date, today: date === today, count: open.length, foot: parts.length ? parts.join(" · ") : first ? first + " first" : due.length ? "" : "free" });
  }
  return tiles;
}

/** Words in a piece of text, counted on white space.
 * @param {string} text @returns {number} */
export function wordCount(text) {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}
