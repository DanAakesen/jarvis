// Pure rules of a record opened over a page: where it opens, and where Tab moves inside the floating note.

const hosts = ["calendar", "home", "health"];

/** A note opened from Home floats over the page in a compact dialog. A task, a note reached from a task, and a record
 *  opened from Calendar or Health open in the pane beside the page. Other pages show no record over them (null). */
export function recordPlacement(page, record) {
  if (!record || !hosts.includes(page)) return null;
  return page === "home" && record.kind === "Note" && !record.parent ? "float" : "pane";
}

/** The control Tab moves to inside a dialog with `count` controls, from the control at `index` (-1 when the dialog
 *  itself or something that is not a control has focus). Null lets the browser move focus; -1 keeps it where it is. */
export function trapIndex(count, index, back) {
  if (count === 0) return -1;
  if (back) return index <= 0 ? count - 1 : null;
  return index === -1 || index === count - 1 ? 0 : null;
}
