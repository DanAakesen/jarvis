// The rows of the Tasks list in the order the page draws them. TasksDesktop renders from this, and the
// workspace control context reads the same result, so "the second one" is the second row on screen.

/** @typedef {{id:string,title:string,noteId:string,due:string,time:string,priority:string,done:boolean}} TaskRow */

export const groupNames = /** @type {const} */ (["Pinned", "Overdue", "Today", "Upcoming", "No date", "Completed"]);
/** @param {{due:string,done:boolean}} task @param {string} today */
export function groupOf(task, today) {
  if (task.done) return "Completed";
  if (!task.due) return "No date";
  return task.due === today ? "Today" : task.due < today ? "Overdue" : "Upcoming";
}
// Completed tasks pile up, so the group starts short and opens on request.
export const doneShown = 5;

/**
 * @template {TaskRow} T
 * @param {{rows:T[],scope:string,scopeOf:(task:T)=>string,sourceName:(noteId:string)=>string,query:string,day:string,today:string,
 *   sort:string,pinned:(task:T)=>boolean,pinRank:(task:T)=>number,allDone:boolean}} input
 */
export function taskList({ rows, scope, scopeOf, sourceName, query, day, today, sort, pinned, pinRank, allDone }) {
  const needle = query.trim().toLowerCase();
  const scoped = rows.filter(task => scope === "All" || scopeOf(task) === scope);
  const matching = scoped.filter(task => [task.title, sourceName(task.noteId)].some(text => text.toLowerCase().includes(needle)));
  const active = matching.filter(task => !task.done);
  /** @param {T} task @param {string} key */
  const matchesDay = (task, key) => key === "undated" ? !task.due : key === "overdue" ? !!task.due && task.due < today : task.due === key;
  const filtered = matching
    .filter(task => !day || !task.done && matchesDay(task, day))
    .sort((a, b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  if (sort === "priority") {
    /** @type {Record<string, number>} */
    const ranks = { High: 0, Medium: 1, Normal: 2 };
    filtered.sort((a, b) => ranks[a.priority] - ranks[b.priority]);
  }
  const groups = groupNames.map(name => {
    const all = filtered.filter(task => pinned(task) ? name === "Pinned" : groupOf(task, today) === name);
    if (name === "Pinned") all.sort((a, b) => pinRank(a) - pinRank(b));
    const short = name === "Completed" && !allDone && !needle && all.length > doneShown;
    return { name, rows: all, shown: short ? all.slice(0, doneShown) : all };
  }).filter(group => group.rows.length);
  return { needle, matching, active, filtered, groups, matchesDay };
}
