// Pure rules of the context menu on note rows: which keys open it, where it opens and what a delete asks.

/** The context-menu key and Shift+F10 open the menu of the focused row. */
export function isMenuKey(event) {
  return event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey);
}

/** A right click opens the menu at the pointer; the keyboard (button 0) opens it at the lower left of the row. */
export function menuPoint(event, box) {
  if (event.button === 2 && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) return { x: event.clientX, y: event.clientY };
  return { x: box.left + Math.min(24, box.width / 2), y: box.bottom };
}

/** Left and top of a menu opened at a point, relative to its frame, kept inside the frame and flipped above the point when it would not fit below. */
export function menuPlace(point, size, frame, margin = 8) {
  const left = Math.max(margin, Math.min(point.x - frame.left, frame.width - size.width - margin));
  const below = point.y + size.height <= frame.bottom - margin;
  const top = (below ? point.y : Math.max(frame.top + margin, point.y - size.height)) - frame.top;
  return { left, top };
}

const fixed = ["people", "work", "personal", "general"];

/** Folders the vault never renames or deletes: the top-level scope folders and everything under Inbox and PI. */
export function folderFixed(path) {
  const parts = path.toLowerCase().split("/");
  return parts[0] === "inbox" || parts[0] === "pi" || parts.length === 1 && fixed.includes(parts[0]);
}

/** The path a folder gets with a new name, in the same parent; an error text when the name cannot be used. */
export function renamedFolder(path, name) {
  const leaf = name.trim().normalize("NFC");
  if (!leaf || leaf.startsWith(".") || /[\\/?#%:*<>"|]/.test(leaf) || /[. ]$/.test(leaf)) return { error: "Enter a folder name without a path separator or the characters : * ? < > \" |." };
  const next = [...path.split("/").slice(0, -1), leaf].join("/");
  return next === path ? { error: "Enter a new name." } : { path: next };
}

/** The counts a refusal names when the folder holds something else than the page sent ("it now holds 3 notes", "it now holds 5 files"). */
export function folderCounts(message) {
  const found = /now holds (\d+) (note|file)s?\b/.exec(message);
  return found ? { [found[2] === "note" ? "noteCount" : "fileCount"]: Number(found[1]) } : {};
}

/** What the delete confirmation of a folder says: how many notes go, and how many files when the folder holds more than notes. */
export function folderQuestion(path, notes, files) {
  const name = path.split("/").at(-1);
  const what = notes ? "The folder and its " + notes + (notes === 1 ? " note are" : " notes are") + " deleted from your vault." : "The folder holds no notes and is deleted from your vault.";
  const more = files > notes ? " It holds " + files + (files === 1 ? " file" : " files") + " in all, attachments included; they are deleted too." : "";
  return { title: "Delete folder “" + name + "”?", detail: what + more };
}

/** A path after its folder was renamed: paths in or below the folder follow it, others stay. */
export function movedPath(path, from, to) {
  return path === from ? to : path.startsWith(from + "/") ? to + path.slice(from.length) : path;
}

/** What the delete confirmation names: the note and, when it has changes that were not saved, that those go too. */
export function deleteQuestion(title, unsaved) {
  return { title: "Delete “" + (title.trim() || "Untitled note") + "”?", detail: unsaved ? "The note and its unsaved changes are deleted." : "The note is deleted from your vault." };
}
