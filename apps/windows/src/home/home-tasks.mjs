// The rows of Home's Tasks widget: what is due first, then the pins, then what else is open. Each task appears once.

/** @typedef {{due:string,time:string,done:boolean}} TaskRow */

/** The size of the compact list. Due and pinned tasks are always listed; other open tasks only fill what is left of it. */
export const previewRows = 8;

/**
 * @template {TaskRow} T
 * @param {{tasks:T[],today:string,pinRank:(task:T)=>number,addedRank?:(task:T)=>number}} input `pinRank` is the place in the pin
 *   order, or -1 when not pinned. `addedRank` is 0 for the task just added on this PC, or -1 for one that was not added here.
 */
export function homeTasks({ tasks, today, pinRank, addedRank = () => -1 }) {
  const open = tasks.filter(task => !task.done);
  const soonest = (/** @type {T} */ a, /** @type {T} */ b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time);
  const overdue = open.filter(task => !!task.due && task.due < today).sort(soonest);
  const dueToday = open.filter(task => task.due === today).sort(soonest);
  const notDue = open.filter(task => !task.due || task.due > today);
  const pinned = notDue.filter(task => pinRank(task) >= 0).sort((a, b) => pinRank(a) - pinRank(b));
  const later = notDue.filter(task => !!task.due && pinRank(task) < 0)
    .sort((a, b) => a.due.localeCompare(b.due) || (a.time || "99").localeCompare(b.time || "99"));
  const noDate = notDue.filter(task => !task.due && pinRank(task) < 0);
  // A task just added without a date is listed even in a full list: the vault puts it last, behind every older one.
  const added = noDate.filter(task => addedRank(task) >= 0).sort((a, b) => addedRank(a) - addedRank(b));
  const older = noDate.filter(task => addedRank(task) < 0);
  // With room for two or more, one place is kept for a task without a date.
  const spare = Math.max(0, previewRows - overdue.length - dueToday.length - pinned.length - added.length);
  const upcoming = later.slice(0, spare >= 2 && older.length && !added.length ? spare - 1 : spare);
  const undated = [...added, ...older.slice(0, spare - upcoming.length)];
  return {
    overdue, today: dueToday, pinned, upcoming, undated,
    done: tasks.filter(task => task.done && task.due === today),
    open: open.length,
    more: later.length - upcoming.length + noDate.length - undated.length,
  };
}
