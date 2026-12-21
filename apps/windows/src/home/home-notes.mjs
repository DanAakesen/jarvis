// What the Home Notes widget lists: the latest notes or the pinned ones, and which of the two an owner last chose.
// Pure JS so it can be unit-tested directly without a browser window.

export const notesViewKey = "jarvis.windows.home.notes.v1";
export const notesViews = /** @type {const} */ (["recent", "pinned"]);

/** @typedef {"recent" | "pinned"} NotesView */
/** @typedef {{ getItem(key: string): string | null, setItem(key: string, value: string): void }} Store */

/** @param {unknown} value @returns {value is NotesView} */
const isView = value => value === "recent" || value === "pinned";

/** @param {Store | undefined} store @returns {Record<string, NotesView>} */
function saved(store) {
  try {
    const value = JSON.parse(store?.getItem(notesViewKey) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, view]) => isView(view)));
  } catch { return {}; }
}

/** The view an owner last chose on this PC. Recent until they choose, and for anyone else. @param {Store | undefined} store @param {string | null} account @returns {NotesView} */
export function readNotesView(store, account) {
  return (account && saved(store)[account]) || "recent";
}

/** Keeps the choice for this owner only. Where storage is blocked it lasts until the page closes. @param {Store | undefined} store @param {string | null} account @param {NotesView} view */
export function writeNotesView(store, account, view) {
  if (!account || !isView(view)) return false;
  try { store?.setItem(notesViewKey, JSON.stringify({ ...saved(store), [account]: view })); return true; } catch { return false; }
}

/**
 * The pinned notes as the Notes page lists them: every pinned note of the library, however old, in the order of the pins.
 * A pin whose note is gone is not listed, and nothing here changes a pin.
 * @template {{ id: string, pinned?: boolean }} T
 * @param {T[]} notes @param {string[]} pins @returns {T[]}
 */
export function pinnedNotes(notes, pins) {
  const rank = new Map(pins.map((id, index) => [id, index]));
  return notes.filter(note => rank.has(note.id)).sort((a, b) => /** @type {number} */ (rank.get(a.id)) - /** @type {number} */ (rank.get(b.id)));
}
