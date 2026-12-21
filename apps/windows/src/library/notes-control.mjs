// Pure control helpers for the Windows Notes page: visible row labels, real-vs-draft selection,
// layout measurement signature, live visibility checks, and observed open/failure verification.
import { ControlRefusal } from "../control/workspace-control.mjs";

/**
 * @typedef {import("../control/workspace-control.mjs").ControlItem} ControlItem
 * @typedef {import("../control/workspace-control.mjs").ControlState} ControlState
 * @typedef {{id:string,title:string,body:string,folder:string,pinned:boolean}} NoteRow
 * @typedef {{anchorId:string|null,draftId:string|null}} NoteSelection
 * @typedef {{selected:string|null,anchor:string|null,draft:string|null,error:string,errorTick:number}} NotesPartState
 * @typedef {{getBoundingClientRect():{top:number,bottom:number,width:number,height:number},dataset?:{controlKey?:string}}} MeasurableRow
 * @typedef {{getBoundingClientRect():{top:number,bottom:number,width:number,height:number},querySelectorAll(selector:string):Iterable<MeasurableRow>}} MeasurableBox
 */

/** The note title as drawn in the list row. */
export function noteRowTitle(/** @type {string} */ title) {
  return title || "Untitled note";
}

/** Label for a visible note row; marks the currently selected visible row so the server can infer relative rows. */
export function noteRowLabel(/** @type {string} */ title, /** @type {boolean} */ selected) {
  return (selected ? "Note (selected) · " : "Note · ") + noteRowTitle(title);
}

/**
 * Whether a row is the currently selected note on screen.
 * Real existing notes require both anchor and draft to match (a brand-new unsaved draft has anchorId === null);
 * brand-new unsaved draft rows (only shown under Unsaved changes) match when anchorId is null and draftId matches.
 * @param {string} noteId @param {boolean} draftOnly @param {NoteSelection} selection
 */
export function isSelectedNoteRow(noteId, draftOnly, selection) {
  return draftOnly
    ? selection.anchorId === null && selection.draftId === noteId
    : selection.anchorId === noteId && selection.draftId === noteId;
}

/**
 * State published for the "notes" control part.
 * Keeps `selected` for recent-edit resume checks while exposing `anchor` vs `draft` and a monotonic `errorTick`.
 * @param {{anchorId:string|null,draftId:string|null,error:string,errorTick:number}} input
 * @returns {NotesPartState}
 */
export function noteControlState({ anchorId, draftId, error, errorTick }) {
  return { selected: anchorId ?? draftId ?? null, anchor: anchorId, draft: draftId, error, errorTick };
}

/**
 * Confirms the observed opened note (distinguishing real notes from new drafts) or fails immediately on a new error,
 * including repeated identical error strings.
 * @param {string} noteId @param {boolean} draftOnly @param {ControlState} state @param {ControlState} before
 * @returns {boolean|string}
 */
export function checkNoteOpened(noteId, draftOnly, state, before) {
  if (state.surface !== "notes") return false;
  const notes = state.parts.notes, prev = before.parts.notes;
  if (draftOnly ? notes?.anchor === null && notes?.draft === noteId : notes?.anchor === noteId && notes?.draft === noteId) return true;
  if (notes?.error && (notes.error !== prev?.error || (notes.errorTick ?? 0) > (prev?.errorTick ?? 0))) return "The note could not be opened.";
  return false;
}

/**
 * Signature passed to `useVisibleKeys` so visibility re-measures immediately whenever row heights or list visibility
 * can change (for example, opening a remote summary note fills its body/preview, or narrow/focus mode hides the list).
 * @template {NoteRow} T
 * @param {{rows:T[],hasDraft:boolean,focused:boolean,openingId:string,away:boolean,pinOrder:boolean,
 *   editedIds:ReadonlySet<string>,openTaskCount:(id:string)=>number,hasPreview:(row:T)=>boolean}} input
 */
export function noteListSignature({ rows, hasDraft, focused, openingId, away, pinOrder, editedIds, openTaskCount, hasPreview }) {
  const head = `${hasDraft ? 1 : 0}:${focused ? 1 : 0}:${pinOrder ? 1 : 0}:${away ? 1 : 0}`;
  return [head, ...rows.map(row => {
    const preview = hasPreview(row) ? 1 : 0;
    const meta = row.pinned || editedIds.has(row.id) || row.id === openingId || away || openTaskCount(row.id) > 0 || Boolean(row.body.trim()) ? 1 : 0;
    return `${row.id}\t${preview}${meta}`;
  })].join("\n");
}

/**
 * Live check that a note row is still at least half visible inside a non-collapsed list container.
 * Returns false when the list container is hidden (display: none in narrow detail or focus mode) or the row scrolled out.
 * @param {MeasurableBox|null|undefined} area @param {string} key
 */
export function isRowVisibleInBox(area, key) {
  if (!area) return false;
  const frame = area.getBoundingClientRect();
  if (frame.width < 1 || frame.height < 1) return false;
  for (const row of area.querySelectorAll("[data-control-key]")) {
    if (row.dataset?.controlKey !== key) continue;
    const rect = row.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0
      && Math.min(rect.bottom, frame.bottom) - Math.max(rect.top, frame.top) >= rect.height / 2;
  }
  return false;
}

/**
 * Builds open-capable control items for the visible rows of the Notes list in exact display order.
 * Offers only visible rows, never invents rows, preserves note titles, marks the selected visible row,
 * and refuses execution if a target vanished or is no longer visible when the command runs.
 * @template {NoteRow} T
 * @param {{shownRows:T[],visibleKeys:ReadonlySet<string>,listHidden?:boolean,selection:NoteSelection,
 *   isDraftOnly:(id:string)=>boolean,open:(note:T)=>void,isAvailable:(id:string,key:string)=>boolean}} input
 * @returns {ControlItem[]}
 */
export function noteControlItems({ shownRows, visibleKeys, listHidden = false, selection, isDraftOnly, open, isAvailable }) {
  if (listHidden) return [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {ControlItem[]} */
  const items = [];
  for (const note of shownRows) {
    const key = "note:" + note.id;
    if (!visibleKeys.has(key) || seen.has(note.id)) continue;
    seen.add(note.id);
    const draftOnly = isDraftOnly(note.id);
    const selected = isSelectedNoteRow(note.id, draftOnly, selection);
    items.push({
      key,
      label: noteRowLabel(note.title, selected),
      action: "open",
      run: () => {
        if (!isAvailable(note.id, key)) throw new ControlRefusal("That note is no longer visible on screen.");
        open(note);
      },
      check: (state, before) => checkNoteOpened(note.id, draftOnly, state, before),
    });
  }
  return items;
}
