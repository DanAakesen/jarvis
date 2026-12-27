// Ticking a task inside an open note. The vault completes and reopens tasks (it continues a repeat, writes the done date and keeps the
// reminder), so the tick goes there and never becomes a text edit of the note. These helpers find the line the vault means, and carry
// its result into a note the writer has unsaved changes in, without touching what the writer typed.
import { editedMarkdown } from "../../shared/vault-note.mjs";

const lines = text => text.split("\n");
const marker = "\u0000";

/** The repeat mark counts, but not inside the hidden task metadata, as in the vault. */
export const isRepeating = line => line.replace(/<!-- jarvis-task:[A-Za-z0-9_-]{1,16000} -->/gu, "").includes("🔁");

/**
 * Whether the vault reads tasks from this note: notes under Personal and Work (not in a hidden or archive folder) and a root
 * task.md or tasks.md. It only chooses the words for a task the vault does not list, as the backend's `inScope` in
 * `todo-discovery.ts` decides what is listed; it never decides whether a tick is allowed.
 */
export const inTaskFolder = path => !path.split("/").some(part => part.startsWith(".") || part.toLowerCase() === "archive")
  && (/^(?:Personal|Work)\//u.test(path) || /^tasks?\.md$/iu.test(path));

/** How many lines of the file come before the body, which turns a body line into the line number the vault uses. */
export function fileLineOffset(parts, title) {
  const text = editedMarkdown(parts, title, marker);
  return lines(text.slice(0, text.indexOf(marker))).length - 1;
}

/** The vault's version of a task line is the SHA-256 of its text without the line ending. */
export async function lineVersion(line) {
  const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(line.replace(/\r$/u, "")));
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether the line the writer sees on `fileLine` is, byte for byte, the line the task record was read from. */
export async function sameTaskLine(saved, fileLine, version) {
  const line = lines(saved.body)[fileLine - fileLineOffset(saved.parts, saved.title) - 1];
  return line !== undefined && await lineVersion(line) === version;
}

/**
 * Pairs lines of the saved body with lines of the edited body. Only a line that is written exactly once on each side is paired: a
 * line that was edited, or that has a twin, is never guessed.
 */
export function lineMap(savedBody, editedBody) {
  const saved = lines(savedBody), edited = lines(editedBody);
  const count = (rows, line) => rows.reduce((sum, row) => sum + (row === line ? 1 : 0), 0);
  const toEdited = new Map(), toSaved = new Map();
  saved.forEach((line, at) => {
    if (count(saved, line) !== 1 || count(edited, line) !== 1) return;
    const to = edited.indexOf(line);
    toEdited.set(at, to);
    toSaved.set(to, at);
  });
  return { toEdited: at => toEdited.get(at) ?? -1, toSaved: at => toSaved.get(at) ?? -1 };
}

/**
 * Carries the vault's change of one task line into an edited note. The vault replaced one saved line by one or two (a repeat adds
 * the next occurrence); the same lines replace it in the edited body, so every other edit stays. Answers null, and changes
 * nothing, when the saved note changed in any other way, so a Save then meets the vault's own conflict check.
 */
export function rebaseTick({ saved, edited, fresh, savedLine, editedLine }) {
  const before = lines(saved.body), after = lines(fresh.body), mine = lines(edited.body);
  const sp = saved.parts, fp = fresh.parts;
  if (sp.head !== fp.head || sp.originalTitle !== fp.originalTitle || sp.title !== fp.title || sp.ending !== fp.ending) return null;
  const added = after.length - before.length + 1;
  if (added < 1 || added > 2 || mine[editedLine] !== before[savedLine]) return null;
  const sameStart = before.slice(0, savedLine).every((line, at) => after[at] === line);
  const sameEnd = before.slice(savedLine + 1).every((line, at) => after[savedLine + added + at] === line);
  if (!sameStart || !sameEnd) return null;
  const body = [...mine.slice(0, editedLine), ...after.slice(savedLine, savedLine + added), ...mine.slice(editedLine + 1)].join("\n");
  const anchor = { ...fresh, pinned: saved.pinned };
  // The new revision supplies the saved body, but the draft may have a pending front matter edit (e.g. gym time).
  const head = edited.parts?.head ?? sp.head;
  const parts = head === sp.head ? fp : { ...fp, head };
  return { anchor, draft: { ...edited, body, parts, sha: anchor.sha } };
}

/** The line of the file that an edited body line stands for, or -1 when the line was edited, so the vault cannot be pointed at it. */
export function fileLineOf(saved, edited, editedLine) {
  const savedLine = saved.body === edited.body ? editedLine : lineMap(saved.body, edited.body).toSaved(editedLine);
  return savedLine < 0 ? -1 : fileLineOffset(saved.parts, saved.title) + savedLine + 1;
}

/**
 * Decides which lines a tick of the task on `fileLine` changes. With unsaved edits the task line must be the same line on both
 * sides, so the vault's result can be carried over exactly. `saved` and `edited` are the note as opened and as it is now.
 */
export function planTick(saved, edited, fileLine) {
  const savedLine = fileLine - fileLineOffset(saved.parts, saved.title) - 1;
  if (!Number.isInteger(savedLine) || savedLine < 0 || savedLine >= lines(saved.body).length) return { refused: "This task is not in the body of the note, so it cannot be ticked here." };
  const editedLine = saved.body === edited.body ? savedLine : lineMap(saved.body, edited.body).toEdited(savedLine);
  return editedLine < 0 ? { refused: "This task's line has unsaved changes. Save or discard them, then tick the task." } : { savedLine, editedLine };
}
