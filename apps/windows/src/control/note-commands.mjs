// Pure helpers for Windows Notes desktop draft commands (append, replace, save) and guided note opening.
// Keeps all text, paths, SHAs, frontmatter and account identifiers out of control keys, labels and state;
// verifies committed draft state and native save receipts rather than accepting optimistic outcomes.
import { ControlRefusal, controlLabel } from "./workspace-control.mjs";
import { documentScreen, overlayOpen } from "./screen-controls.mjs";

/**
 * @typedef {"append"|"replace"|"save"} NoteCommandAction
 * @typedef {{text?:string,match?:string,relativeRef?:string}} NoteCommandInput
 * @typedef {import("./workspace-control.mjs").ControlState} ControlState
 * @typedef {import("./workspace-control.mjs").ControlCheck} ControlCheck
 * @typedef {{key:string,label:string,action:NoteCommandAction,run:(cmd?:NoteCommandInput)=>void,check:ControlCheck}} NoteCommandItem
 * @typedef {{id:string,title:string,body:string,folder:string,sha?:string,parts?:{head:string}}} NoteLike
 * @typedef {{
 *   surface:string,
 *   account:string|null,
 *   remote:boolean,
 *   connected:boolean,
 *   saving:boolean,
 *   modal:boolean,
 *   sheetVisible:boolean,
 *   anchor:NoteLike|null,
 *   draft:NoteLike|null,
 *   selectedId:string|undefined,
 *   hasEdit:boolean,
 *   queued:boolean,
 *   hasConflict:boolean,
 *   saveBlockedReason:string,
 *   expectedSavePath:string|null,
 *   libraryRevision:number,
 *   error:string,
 * }} NoteCommandSnapshot
 * @typedef {{
 *   active:boolean,
 *   dirty:boolean,
 *   saving:boolean,
 *   connected:boolean,
 *   conflict:boolean,
 *   modal:boolean,
 *   draftRev:number,
 *   noteToken:number,
 *   versionToken:number,
 *   accountToken:number,
 *   libraryRevision:number,
 *   errorTick:number,
 * }} NoteCommandState
 * @typedef {{
 *   account:string|null,
 *   surface:string,
 *   modal:boolean,
 *   sheetVisible:boolean,
 *   anchorId:string|null,
 *   draftId:string|null,
 *   sha:string|null,
 *   title:string,
 *   body:string,
 *   folder:string,
 *   dirty:boolean,
 *   hasEdit:boolean,
 *   queued:boolean,
 *   hasConflict:boolean,
 *   saving:boolean,
 *   connected:boolean,
 *   draftRev:number,
 *   libraryRevision:number,
 *   errorTick:number,
 * }} CommittedNoteDraft
 * @typedef {{
 *   topic?:string,
 *   notePath?:string,
 * }} GuidedNoteRequest
 * @typedef {{
 *   surface:string,
 *   notesPageMounted:boolean,
 *   account:string|null,
 *   remote:boolean,
 *   loading:boolean,
 *   saving:boolean,
 *   modal:boolean,
 *   anchor:NoteLike|null,
 *   draft:NoteLike|null,
 *   items:Array<{id:string}>,
 *   activeDirty:boolean,
 *   targetEditAnchorNull:boolean,
 *   targetEditConflict:boolean,
 *   noteConflictId:string|null,
 *   errorTick:number,
 * }} GuidedNoteSnapshot
 */

const disallowedControl = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const anyControl = /[\u0000-\u001f\u007f-\u009f]/;

export const NOTE_COMMAND_ERRORS = Object.freeze({
  notOnNotes: "Open a note in Notes desktop first.",
  modalOpen: "Close the open dialog before changing the note.",
  notVisible: "The open note is no longer visible on screen.",
  signedOut: "Sign in before changing this note.",
  accountChanged: "The signed-in account changed.",
  saving: "Wait for the current save to finish.",
  conflict: "This note changed on another device. Resolve the conflict first.",
  staleDraft: "The note changed before this command arrived. Ask again.",
  emptyAppend: "Specify the text to append.",
  emptyMatch: "Specify the text to replace.",
  emptyReplacement: "Specify the replacement text.",
  missingMatch: "The text to replace was not found in the open note.",
  ambiguousMatch: "That text appears more than once in the open note.",
  unchangedReplacement: "The replacement text is the same as the current text.",
  notDirty: "There are no unsaved changes to save.",
  notRemote: "Sample notes do not have a vault save action.",
  offline: "Connect to save this note to your vault.",
  emptyTitle: "Give the note a title before saving.",
  saveBlocked: "Fix the invalid fields in this note before saving.",
  editInterrupted: "The note draft changed before the edit could be confirmed.",
  leftNotes: "Left Notes before the command could be confirmed.",
  saveFailed: "The note could not be saved.",
  saveQueuedOffline: "Cannot confirm save while offline; the change was only queued locally.",
  saveIncomplete: "The save did not complete.",
  saveNoteChanged: "The open note changed before the save was confirmed.",
  saveNoteClosed: "The note closed before the save could be confirmed.",
});

export const GUIDED_NOTE_ERRORS = Object.freeze({
  invalidPath: "A valid vault note path is required.",
  signedOut: "Sign in to open a note.",
  accountChanged: "The signed-in account changed.",
  modalOpen: "Finish the current edit or dialog first.",
  saving: "Wait for the current save to finish.",
  dirtyDraft: "Finish the current note edit first.",
  conflict: "Resolve the current note conflict first.",
  ambiguousNote: "More than one note matches that path.",
  ambiguousView: "More than one note view matches.",
  notFound: "That note could not be found.",
  openFailed: "The note could not be opened.",
  pageChanged: "The page changed before the note appeared.",
  noteSwitched: "Another note was opened before the requested note appeared.",
});

/** Whether an existing open note draft differs from its anchor snapshot. */
export function isNoteDraftDirty(/** @type {NoteLike|null} */ draft, /** @type {NoteLike|null} */ anchor) {
  if (!draft || !anchor || draft.id !== anchor.id) return false;
  return draft.title !== anchor.title
    || draft.body !== anchor.body
    || draft.folder !== anchor.folder
    || (draft.parts?.head ?? "") !== (anchor.parts?.head ?? "");
}

/** Label for the active visible existing note draft; carries only the visible title and unsaved state, never body text or path. */
export function noteCommandLabel(/** @type {string} */ title, /** @type {boolean} */ dirty) {
  const clean = controlLabel(title.trim() || "Untitled note");
  return controlLabel((dirty ? "Open note (unsaved) · " : "Open note · ") + clean);
}

/** Appends text to a note body with a newline boundary when needed. */
export function appendNoteBody(/** @type {string} */ body, /** @type {unknown} */ text) {
  if (typeof text !== "string" || !text.trim() || disallowedControl.test(text)) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.emptyAppend });
  }
  if (typeof body !== "string") {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.staleDraft });
  }
  if (!body.length || body.endsWith("\n") || body.endsWith("\r") || text.startsWith("\n") || text.startsWith("\r")) {
    return /** @type {const} */ ({ ok: true, body: body + text });
  }
  const newline = body.includes("\r\n") ? "\r\n" : "\n";
  return /** @type {const} */ ({ ok: true, body: body + newline + text });
}

/** Replaces an exact match in a note body only when it appears once (including overlapping checks). */
export function replaceNoteBody(/** @type {string} */ body, /** @type {unknown} */ match, /** @type {unknown} */ text) {
  if (typeof body !== "string") {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.staleDraft });
  }
  if (typeof match !== "string" || !match.trim() || disallowedControl.test(match)) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.emptyMatch });
  }
  if (typeof text !== "string" || !text.trim() || disallowedControl.test(text)) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.emptyReplacement });
  }
  const first = body.indexOf(match);
  if (first === -1) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.missingMatch });
  }
  if (body.indexOf(match, first + 1) !== -1) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.ambiguousMatch });
  }
  if (match === text) {
    return /** @type {const} */ ({ ok: false, reason: NOTE_COMMAND_ERRORS.unchangedReplacement });
  }
  return /** @type {const} */ ({ ok: true, body: body.slice(0, first) + text + body.slice(first + match.length) });
}

/** Computes the vault path that `useLibrary.submitNote` expects in the server save receipt. */
export function expectedSavePath(
  /** @type {NoteLike|null} */ draft,
  /** @type {NoteLike|null} */ anchor,
  /** @type {string|null} */ gymFilename = null,
) {
  if (!draft || !anchor || draft.id !== anchor.id) return null;
  const original = anchor.id.split("/").at(-1) ?? "";
  const filename = gymFilename || original;
  const moved = anchor.folder !== draft.folder || filename !== original;
  return moved ? [draft.folder, filename].filter(Boolean).join("/") : anchor.id;
}

/** Whether a snapshot represents an active existing note with a verified version (for remote accounts). */
function hasActiveExistingNote(/** @type {NoteCommandSnapshot} */ snap) {
  if (!snap.anchor || !snap.draft || snap.anchor.id !== snap.draft.id) return false;
  if (snap.selectedId !== undefined && snap.selectedId !== snap.draft.id) return false;
  if (snap.remote) {
    if (!snap.account) return false;
    if (typeof snap.anchor.sha !== "string" || !snap.anchor.sha) return false;
  }
  return true;
}

/**
 * Tracks local opaque revision and identity tokens for the open note draft.
 * Idempotent for identical inputs (safe under React StrictMode double renders) and never exposes text, paths, SHAs or accounts.
 */
export function createNoteCommandTracker() {
  let draftRev = 0, noteSeq = 0, versionSeq = 0, accountToken = 0, errorTick = 0;
  let noteToken = 0, versionToken = 0;
  let initialized = false;
  let last = {
    account: /** @type {string|null} */ (null),
    noteId: /** @type {string|null} */ (null),
    sha: /** @type {string|null} */ (null),
    title: "",
    body: "",
    folder: "",
    head: "",
    dirty: false,
    conflict: false,
    error: "",
  };

  return {
    /** @param {NoteCommandSnapshot} snap */
    sync(snap) {
      const existing = hasActiveExistingNote(snap);
      const noteId = existing ? snap.draft.id : null;
      const sha = existing ? (snap.anchor.sha ?? null) : null;
      const title = existing ? snap.draft.title : "";
      const body = existing ? snap.draft.body : "";
      const folder = existing ? snap.draft.folder : "";
      const head = existing ? (snap.draft.parts?.head ?? "") : "";
      const dirty = existing ? isNoteDraftDirty(snap.draft, snap.anchor) : false;
      const conflict = existing ? snap.hasConflict : false;
      const error = snap.error || "";

      if (!initialized) {
        initialized = true;
        if (snap.account !== null) accountToken = 1;
        if (noteId !== null) noteToken = ++noteSeq;
        if (sha !== null) versionToken = ++versionSeq;
        if (noteId !== null) draftRev = 1;
        if (error) errorTick = 1;
        last = { account: snap.account, noteId, sha, title, body, folder, head, dirty, conflict, error };
      } else {
        if (snap.account !== last.account) accountToken += 1;
        if (noteId !== last.noteId) noteToken = noteId ? ++noteSeq : 0;
        if (sha !== last.sha) versionToken = sha ? ++versionSeq : 0;
        if (error !== last.error) {
          if (error) errorTick += 1;
        }
        const draftChanged = snap.account !== last.account
          || noteId !== last.noteId
          || sha !== last.sha
          || title !== last.title
          || body !== last.body
          || folder !== last.folder
          || head !== last.head
          || dirty !== last.dirty
          || conflict !== last.conflict;
        if (draftChanged) draftRev += 1;
        last = { account: snap.account, noteId, sha, title, body, folder, head, dirty, conflict, error };
      }
      return { draftRev, noteToken, versionToken, accountToken, errorTick, dirty, existing };
    },
    current() {
      return { draftRev, noteToken, versionToken, accountToken, errorTick };
    },
  };
}

/**
 * Builds the `noteCommands` control items and safe non-text state for Notes desktop.
 * Offers `append`, `replace`, and (when dirty and saveable) `save` under one shared opaque key so the registry
 * emits a single ControlEntry with combined actions and rotates revision whenever the draft changes.
 * @param {{
 *   snapshot: NoteCommandSnapshot,
 *   tracker: ReturnType<typeof createNoteCommandTracker>,
 *   getLive: () => NoteCommandSnapshot & { draftRev: number },
 *   getCommitted: () => CommittedNoteDraft | null,
 *   actions: {
 *     change: (next: NoteLike, start:number, length:number) => void,
 *     save: () => void,
 *     domMatchesDraft?: (expectedBody: string) => boolean,
 *   },
 * }} options
 * @returns {{ items: NoteCommandItem[], state: NoteCommandState, committed: CommittedNoteDraft }}
 */
export function buildNoteCommands({ snapshot, tracker, getLive, getCommitted, actions }) {
  const tokens = tracker.sync(snapshot);
  const onNotes = snapshot.surface === "notes";
  const active = onNotes && !snapshot.modal && snapshot.sheetVisible && tokens.existing;
  const canOfferMutate = active && !snapshot.saving && !snapshot.hasConflict;
  const canOfferSave = canOfferMutate
    && tokens.dirty
    && snapshot.remote
    && snapshot.connected
    && Boolean(snapshot.draft?.title.trim())
    && !snapshot.saveBlockedReason
    && Boolean(snapshot.expectedSavePath);

  /** @type {NoteCommandState} */
  const state = {
    active,
    dirty: tokens.dirty,
    saving: snapshot.saving,
    connected: snapshot.connected,
    conflict: snapshot.hasConflict,
    modal: snapshot.modal,
    draftRev: tokens.draftRev,
    noteToken: tokens.noteToken,
    versionToken: tokens.versionToken,
    accountToken: tokens.accountToken,
    libraryRevision: snapshot.libraryRevision,
    errorTick: tokens.errorTick,
  };

  /** @type {CommittedNoteDraft} */
  const committed = {
    account: snapshot.account,
    surface: snapshot.surface,
    modal: snapshot.modal,
    sheetVisible: snapshot.sheetVisible,
    anchorId: snapshot.anchor?.id ?? null,
    draftId: snapshot.draft?.id ?? null,
    sha: snapshot.anchor?.sha ?? null,
    title: snapshot.draft?.title ?? "",
    body: snapshot.draft?.body ?? "",
    folder: snapshot.draft?.folder ?? "",
    dirty: tokens.dirty,
    hasEdit: snapshot.hasEdit,
    queued: snapshot.queued,
    hasConflict: snapshot.hasConflict,
    saving: snapshot.saving,
    connected: snapshot.connected,
    draftRev: tokens.draftRev,
    libraryRevision: snapshot.libraryRevision,
    errorTick: tokens.errorTick,
  };

  if (!canOfferMutate || !snapshot.draft || !snapshot.anchor) {
    return { items: [], state, committed };
  }

  const offered = {
    account: snapshot.account,
    noteId: snapshot.draft.id,
    sha: snapshot.anchor.sha ?? null,
    draftRev: tokens.draftRev,
  };

  const key = "note-draft:r" + offered.draftRev;
  const label = noteCommandLabel(snapshot.draft.title, tokens.dirty);

  /** Guards every live precondition before applying a draft command. */
  function guardLive() {
    const live = getLive();
    if (live.surface !== "notes") throw new ControlRefusal(NOTE_COMMAND_ERRORS.notOnNotes);
    if (live.modal) throw new ControlRefusal(NOTE_COMMAND_ERRORS.modalOpen);
    if (!live.sheetVisible) throw new ControlRefusal(NOTE_COMMAND_ERRORS.notVisible);
    if (live.remote && !live.account) throw new ControlRefusal(NOTE_COMMAND_ERRORS.signedOut);
    if (live.account !== offered.account) throw new ControlRefusal(NOTE_COMMAND_ERRORS.accountChanged);
    if (live.saving) throw new ControlRefusal(NOTE_COMMAND_ERRORS.saving);
    if (live.hasConflict) throw new ControlRefusal(NOTE_COMMAND_ERRORS.conflict);
    if (!hasActiveExistingNote(live) || live.draft.id !== offered.noteId || live.anchor.id !== offered.noteId) {
      throw new ControlRefusal(NOTE_COMMAND_ERRORS.staleDraft);
    }
    if ((live.anchor.sha ?? null) !== offered.sha || live.draftRev !== offered.draftRev) {
      throw new ControlRefusal(NOTE_COMMAND_ERRORS.staleDraft);
    }
    return live;
  }

  /** @param {"append"|"replace"} action @returns {NoteCommandItem} */
  function makeEditItem(action) {
    /** @type {{account:string|null,noteId:string,sha:string|null,title:string,body:string,folder:string}|null} */
    let expected = null;
    return {
      key,
      label,
      action,
      run: cmd => {
        const live = guardLive();
        const result = action === "append"
          ? appendNoteBody(live.draft.body, cmd?.text)
          : replaceNoteBody(live.draft.body, cmd?.match, cmd?.text);
        if (!result.ok) throw new ControlRefusal(result.reason);
        expected = {
          account: live.account,
          noteId: live.draft.id,
          sha: live.anchor.sha ?? null,
          title: live.draft.title,
          body: result.body,
          folder: live.draft.folder,
        };
        const length = cmd?.text?.length ?? 0;
        const start = action === "append" ? result.body.length - length : live.draft.body.indexOf(cmd?.match ?? "");
        actions.change({ ...live.draft, body: result.body },start,length);
      },
      check: (nextState, beforeState) => {
        if (!expected) return false;
        const prev = /** @type {NoteCommandState|undefined} */ (beforeState.parts.noteCommands);
        const cur = /** @type {NoteCommandState|undefined} */ (nextState.parts.noteCommands);
        if (nextState.surface !== "notes") return NOTE_COMMAND_ERRORS.leftNotes;
        if (!cur) return false;
        if (prev && cur.accountToken !== prev.accountToken) return NOTE_COMMAND_ERRORS.accountChanged;
        if (cur.modal) return NOTE_COMMAND_ERRORS.modalOpen;
        if (cur.conflict) return NOTE_COMMAND_ERRORS.conflict;
        if (prev && cur.noteToken !== prev.noteToken) return NOTE_COMMAND_ERRORS.editInterrupted;
        if (prev && cur.draftRev === prev.draftRev) return false;

        const now = getCommitted();
        if (!now || now.draftRev !== cur.draftRev) return false;
        if (now.account !== expected.account) return NOTE_COMMAND_ERRORS.accountChanged;
        if (now.anchorId !== expected.noteId || now.draftId !== expected.noteId || now.sha !== expected.sha) {
          return NOTE_COMMAND_ERRORS.editInterrupted;
        }
        if (now.body !== expected.body || now.title !== expected.title || now.folder !== expected.folder) {
          return NOTE_COMMAND_ERRORS.editInterrupted;
        }
        if (!cur.active || !now.sheetVisible) return NOTE_COMMAND_ERRORS.notVisible;
        if (actions.domMatchesDraft && !actions.domMatchesDraft(expected.body)) return false;
        return true;
      },
    };
  }

  /** @type {NoteCommandItem[]} */
  const items = [makeEditItem("append"), makeEditItem("replace")];

  if (canOfferSave) {
    /** @type {{
     *   account:string|null,noteId:string,expectedPath:string,beforeSha:string,
     *   title:string,body:string,folder:string,contentChanged:boolean,sawSaving:boolean
     * }|null} */
    let pendingSave = null;
    items.push({
      key,
      label,
      action: "save",
      run: () => {
        const live = guardLive();
        if (!live.remote) throw new ControlRefusal(NOTE_COMMAND_ERRORS.notRemote);
        if (!live.connected) throw new ControlRefusal(NOTE_COMMAND_ERRORS.offline);
        if (!isNoteDraftDirty(live.draft, live.anchor)) throw new ControlRefusal(NOTE_COMMAND_ERRORS.notDirty);
        if (!live.draft.title.trim()) throw new ControlRefusal(NOTE_COMMAND_ERRORS.emptyTitle);
        if (live.saveBlockedReason) throw new ControlRefusal(live.saveBlockedReason);
        const targetPath = live.expectedSavePath;
        if (!targetPath || !live.anchor.sha) throw new ControlRefusal(NOTE_COMMAND_ERRORS.staleDraft);
        pendingSave = {
          account: live.account,
          noteId: live.draft.id,
          expectedPath: targetPath,
          beforeSha: live.anchor.sha,
          title: live.draft.title.trim(),
          body: live.draft.body,
          folder: live.draft.folder,
          contentChanged: live.draft.body !== live.anchor.body || live.draft.title.trim() !== live.anchor.title.trim()
            || (live.draft.parts?.head ?? "") !== (live.anchor.parts?.head ?? ""),
          sawSaving: false,
        };
        actions.save();
      },
      check: (nextState, beforeState) => {
        if (!pendingSave) return false;
        const prev = /** @type {NoteCommandState|undefined} */ (beforeState.parts.noteCommands);
        const cur = /** @type {NoteCommandState|undefined} */ (nextState.parts.noteCommands);
        if (nextState.surface !== "notes") return NOTE_COMMAND_ERRORS.leftNotes;
        if (!cur || !prev) return false;
        if (cur.accountToken !== prev.accountToken) return NOTE_COMMAND_ERRORS.accountChanged;
        if (cur.conflict) return NOTE_COMMAND_ERRORS.conflict;
        if (cur.errorTick > prev.errorTick) return NOTE_COMMAND_ERRORS.saveFailed;

        const now = getCommitted();
        if (now && now.account !== pendingSave.account) return NOTE_COMMAND_ERRORS.accountChanged;
        if (now?.hasConflict) return NOTE_COMMAND_ERRORS.conflict;
        if (now?.queued) return NOTE_COMMAND_ERRORS.saveQueuedOffline;

        if (cur.saving) {
          pendingSave.sawSaving = true;
          return false;
        }
        if (!cur.connected) return NOTE_COMMAND_ERRORS.saveQueuedOffline;

        // Still waiting for the native save to start and finish; never confirm optimistically.
        if (cur.libraryRevision <= prev.libraryRevision) {
          if (pendingSave.sawSaving) return NOTE_COMMAND_ERRORS.saveIncomplete;
          return false;
        }

        if (!now || now.libraryRevision !== cur.libraryRevision || now.saving) return false;
        if (now.anchorId === null && now.draftId === null) return NOTE_COMMAND_ERRORS.saveNoteClosed;
        if (now.anchorId !== pendingSave.expectedPath || now.draftId !== pendingSave.expectedPath) {
          return NOTE_COMMAND_ERRORS.saveNoteChanged;
        }
        if (now.dirty || now.hasEdit) return pendingSave.sawSaving ? NOTE_COMMAND_ERRORS.saveIncomplete : false;
        if (!now.sha) return false;
        // Require a new server SHA whenever file bytes changed, or a verified path change on pure folder move.
        const shaAdvanced = now.sha !== pendingSave.beforeSha;
        const pathMoved = pendingSave.expectedPath !== pendingSave.noteId;
        if (pendingSave.contentChanged ? !shaAdvanced : (!shaAdvanced && !pathMoved)) {
          return pendingSave.sawSaving ? NOTE_COMMAND_ERRORS.saveIncomplete : false;
        }
        if (now.body !== pendingSave.body || now.folder !== pendingSave.folder || now.title.trim() !== pendingSave.title) {
          return NOTE_COMMAND_ERRORS.saveNoteChanged;
        }
        return true;
      },
    });
  }

  return { items, state, committed };
}

/** Validates an authorized vault-relative `.md` path; rejects absolute, traversal, backslash, hidden and malformed paths. */
export function validateVaultNotePath(/** @type {unknown} */ value) {
  if (typeof value !== "string" || !value || value.length > 180 || value !== value.trim() || value!==value.normalize("NFC") || value.includes("%")) return null;
  if (anyControl.test(value) || value.includes("\\") || value.startsWith("/") || value.endsWith("/")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || /[?#]/.test(value)) return null;
  if (!/\.md$/i.test(value)) return null;
  const segments = value.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) return null;
  }
  const leaf = segments.at(-1) ?? "";
  if (leaf.length <= 3) return null;
  return value;
}

const foldPath = (/** @type {string} */ value) => value.normalize("NFC").toLowerCase();

/** Per-request tracker keyed strictly by request object identity so each guided request opens at most once. */
export function createGuidedNoteTracker() {
  /** @type {WeakMap<object, {account:string|null,opened:boolean,startErrorTick:number,initialAnchorId:string|null,initialDraftId:string|null}>} */
  const attempts = new WeakMap();
  return {
    /** @param {object} request */
    get(request) { return attempts.get(request); },
    /** @param {object} request @param {{account:string|null,opened:boolean,startErrorTick:number,initialAnchorId:string|null,initialDraftId:string|null}} entry */
    set(request, entry) { attempts.set(request, entry); },
  };
}

/**
 * Pure resolver for `useGuidedView("note", request => ...)`.
 * Opens once per request object via exact vault-relative `.md` path, prevents hidden draft loss and ambiguous matches,
 * returns `null` while pending, returns the rendered `HTMLElement` when ready, or throws a fixed reason on failure.
 * @template TElement
 * @param {{
 *   request: GuidedNoteRequest,
 *   snapshot: GuidedNoteSnapshot,
 *   tracker: ReturnType<typeof createGuidedNoteTracker>,
 *   actions: {
 *     open: (notePath: string) => void,
 *     findRenderedNote: (draft: NoteLike) => { count: number, element: TElement | null },
 *   },
 * }} options
 * @returns {TElement | null}
 */
export function resolveGuidedNote({ request, snapshot, tracker, actions }) {
  if (!request || typeof request !== "object") throw new Error(GUIDED_NOTE_ERRORS.invalidPath);
  const notePath = validateVaultNotePath(request.notePath);
  if (!notePath) throw new Error(GUIDED_NOTE_ERRORS.invalidPath);
  if (snapshot.remote && !snapshot.account) throw new Error(GUIDED_NOTE_ERRORS.signedOut);

  let attempt = tracker.get(request);
  if (attempt) {
    if (attempt.account !== snapshot.account) throw new Error(GUIDED_NOTE_ERRORS.accountChanged);
    if (snapshot.modal) throw new Error(GUIDED_NOTE_ERRORS.modalOpen);
    if (snapshot.surface !== "notes") throw new Error(GUIDED_NOTE_ERRORS.pageChanged);
    if (snapshot.errorTick > attempt.startErrorTick) throw new Error(GUIDED_NOTE_ERRORS.openFailed);
    if (snapshot.noteConflictId === notePath) throw new Error(GUIDED_NOTE_ERRORS.conflict);
  } else {
    if (snapshot.modal) throw new Error(GUIDED_NOTE_ERRORS.modalOpen);
    if (snapshot.saving) throw new Error(GUIDED_NOTE_ERRORS.saving);
    if (snapshot.noteConflictId) throw new Error(GUIDED_NOTE_ERRORS.conflict);
    // Never replace an open brand-new draft or a dirty edit on another note.
    if (snapshot.draft && !snapshot.anchor) throw new Error(GUIDED_NOTE_ERRORS.dirtyDraft);
    if (snapshot.draft && snapshot.anchor && snapshot.draft.id !== notePath && snapshot.activeDirty) {
      throw new Error(GUIDED_NOTE_ERRORS.dirtyDraft);
    }
    if (snapshot.targetEditAnchorNull) throw new Error(GUIDED_NOTE_ERRORS.dirtyDraft);
    if (snapshot.targetEditConflict) throw new Error(GUIDED_NOTE_ERRORS.conflict);

    const exactMatches = snapshot.items.filter(item => item.id === notePath);
    if (exactMatches.length > 1) throw new Error(GUIDED_NOTE_ERRORS.ambiguousNote);
    if (exactMatches.length === 0) {
      const folded = snapshot.items.filter(item => foldPath(item.id) === foldPath(notePath));
      if (folded.length > 1) throw new Error(GUIDED_NOTE_ERRORS.ambiguousNote);
      if (snapshot.loading) return null;
      if (!snapshot.remote || folded.length === 1) throw new Error(GUIDED_NOTE_ERRORS.notFound);
    }

    if (snapshot.surface !== "notes" || !snapshot.notesPageMounted) return null;

    const alreadyOpen = snapshot.anchor?.id === notePath
      && snapshot.draft?.id === notePath
      && (!snapshot.remote || Boolean(snapshot.anchor.sha));
    attempt = {
      account: snapshot.account,
      opened: true,
      startErrorTick: snapshot.errorTick,
      initialAnchorId: snapshot.anchor?.id ?? null,
      initialDraftId: snapshot.draft?.id ?? null,
    };
    tracker.set(request, attempt);
    if (!alreadyOpen) {
      actions.open(notePath);
      return null;
    }
  }

  const isExactOpen = snapshot.anchor?.id === notePath
    && snapshot.draft?.id === notePath
    && (!snapshot.remote || Boolean(snapshot.anchor.sha));

  if (!isExactOpen) {
    if (snapshot.anchor && snapshot.anchor.id !== notePath && snapshot.anchor.id !== attempt.initialAnchorId) {
      throw new Error(GUIDED_NOTE_ERRORS.noteSwitched);
    }
    if (snapshot.draft && snapshot.draft.id !== notePath && snapshot.draft.id !== attempt.initialDraftId) {
      throw new Error(GUIDED_NOTE_ERRORS.noteSwitched);
    }
    return null;
  }

  const rendered = actions.findRenderedNote(snapshot.draft);
  if (rendered.count > 1) throw new Error(GUIDED_NOTE_ERRORS.ambiguousView);
  return rendered.element;
}

/** Whether an element in the live document is connected, unhidden, laid out, and optionally within the viewport and uncovered. */
function isLiveElementVisible(/** @type {Document} */ doc, /** @type {HTMLElement} */ element, /** @type {boolean} */ requireInViewport = true) {
  const view = doc.defaultView;
  if (!element.isConnected || !view) return false;
  for (let node = /** @type {HTMLElement|null} */ (element); node; node = node.parentElement) {
    if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("hidden")) return false;
    if (node !== element && node.hasAttribute("inert")) return false;
  }
  const rect = element.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return false;
  const style = view.getComputedStyle(element);
  if (style.visibility !== "visible" || style.display === "none") return false;
  if (!requireInViewport) return true;
  if (rect.right <= 0 || rect.left >= view.innerWidth || rect.bottom <= 0 || rect.top >= view.innerHeight) return false;
  const x = (Math.max(0, rect.left) + Math.min(view.innerWidth, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(view.innerHeight, rect.bottom)) / 2;
  const hit = doc.elementFromPoint(x, y);
  return Boolean(hit && element.contains(hit));
}

/** Live DOM probe for Notes desktop note detail sheets and modal overlays. */
export function documentNotesEnv(/** @type {Document} */ doc) {
  const screen = documentScreen(doc);
  const querySheets = () => /** @type {HTMLElement[]} */ (Array.from(doc.querySelectorAll(".jv-notes-page form.jv-note-sheet")));
  return {
    isModalOpen: () => overlayOpen(screen),
    isNotesPageMounted: () => Boolean(doc.querySelector(".jv-notes-page")),
    isNoteSheetVisible: (/** @type {boolean} */ allowInert = false) => {
      const sheets = querySheets();
      if (sheets.length !== 1) return false;
      const sheet = sheets[0];
      if (!allowInert && sheet.hasAttribute("inert")) return false;
      return isLiveElementVisible(doc, sheet, true);
    },
    domMatchesDraft: (/** @type {string} */ expectedBody) => {
      const sheets = querySheets();
      if (sheets.length !== 1) return false;
      const sheet = sheets[0];
      const textarea = /** @type {HTMLTextAreaElement|null} */ (sheet.querySelector("textarea.jv-area"));
      if (textarea) return textarea.value === expectedBody;
      return Boolean(sheet.querySelector("article.jv-doc"));
    },
    findRenderedNoteSheet: (/** @type {NoteLike} */ draft) => {
      const sheets = querySheets();
      if (sheets.length !== 1) return { count: sheets.length, element: null };
      const sheet = sheets[0];
      const expectedLabel = draft.title || "Note";
      if (sheet.getAttribute("aria-label") !== expectedLabel) return { count: 1, element: null };
      if (!isLiveElementVisible(doc, sheet, false)) return { count: 1, element: null };
      return { count: 1, element: sheet };
    },
  };
}
