import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Library } from "../library/useLibrary";
import { gymSession, liftError, readLifts } from "../library/gym-note";
import { useControl, useControlPart } from "./useWorkspaceControl";
import { useGuidedView } from "./useGuidedView";
import {
  buildNoteCommands,
  createGuidedNoteTracker,
  createNoteCommandTracker,
  documentNotesEnv,
  expectedSavePath,
  isNoteDraftDirty,
  NOTE_COMMAND_ERRORS,
  resolveGuidedNote,
  type CommittedNoteDraft,
  type GuidedNoteRequest,
  type NoteCommandSnapshot,
} from "./note-commands.mjs";

const watchedDomAttrs = ["aria-modal", "aria-hidden", "open", "hidden", "inert", "class"];

function computeGymFilename(draft: Library["notes"]["draft"], anchor: Library["notes"]["anchor"]): string | null {
  if (!draft || !anchor || draft.id !== anchor.id) return null;
  const next = gymSession(draft);
  const prev = gymSession(anchor);
  return next && next.filename !== prev?.filename ? next.filename : null;
}

function computeSaveBlockedReason(draft: Library["notes"]["draft"]): string {
  if (!draft) return "";
  return readLifts(draft).some(lift => liftError(lift.values)) ? NOTE_COMMAND_ERRORS.saveBlocked : "";
}

function readSurface(control: ReturnType<typeof useControl>): string {
  return control ? control.state().surface : "";
}

function readScreenModal(control: ReturnType<typeof useControl>): boolean {
  return Boolean(control?.state().parts.screen?.modal);
}

/**
 * Publishes `noteCommands` (`append`, `replace`, and explicit `save` when dirty) for the active visible existing
 * note draft on Notes desktop only, with no modal open. Mount inside `ControlScope.Provider`.
 */
export function useNoteCommands(library: Library, edit:()=>void) {
  const pending = useRef<{id:string;body:string;start:number;length:number}|null>(null);
  const control = useControl();
  const trackerRef = useRef<ReturnType<typeof createNoteCommandTracker> | null>(null);
  if (!trackerRef.current) trackerRef.current = createNoteCommandTracker();

  const envRef = useRef<ReturnType<typeof documentNotesEnv> | null>(null);
  if (!envRef.current && typeof document !== "undefined") envRef.current = documentNotesEnv(document);

  const savingRef = useRef(library.saving);
  savingRef.current = library.saving;

  const readEnv = () => {
    const surface = readSurface(control);
    const screenModal = readScreenModal(control);
    const liveModal = envRef.current ? envRef.current.isModalOpen() : false;
    const modal = screenModal || liveModal;
    const sheetVisible = surface === "notes" && !modal && envRef.current ? envRef.current.isNoteSheetVisible(savingRef.current) : false;
    return { surface, modal, sheetVisible, key: `${surface}:${modal ? 1 : 0}:${sheetVisible ? 1 : 0}` };
  };

  // Use the latest env during render so surface/modal flips reflect immediately.
  const renderEnv = readEnv();
  const [, setEnvKey] = useState(renderEnv.key);
  const renderKeyRef = useRef(renderEnv.key);

  const { notes } = library;
  const { draft, anchor } = notes;
  const editEntry = draft ? notes.edits.get(draft.id) : undefined;
  const hasConflict = Boolean(draft && (library.noteConflict?.id === draft.id || editEntry?.conflict));
  const gymFilename = computeGymFilename(draft, anchor);

  const snapshot: NoteCommandSnapshot = {
    surface: renderEnv.surface,
    account: library.account,
    remote: library.remote,
    connected: library.connected,
    saving: library.saving,
    modal: renderEnv.modal,
    sheetVisible: renderEnv.sheetVisible,
    anchor,
    draft,
    selectedId: notes.selected(),
    hasEdit: Boolean(draft && notes.edits.has(draft.id)),
    queued: Boolean(editEntry?.queued),
    hasConflict,
    saveBlockedReason: computeSaveBlockedReason(draft),
    expectedSavePath: expectedSavePath(draft, anchor, gymFilename),
    libraryRevision: library.revision,
    error: library.error,
  };

  const liveRef = useRef<NoteCommandSnapshot & { draftRev: number }>({
    ...snapshot,
    draftRev: trackerRef.current.current().draftRev,
  });
  const committedRef = useRef<CommittedNoteDraft | null>(null);

  const built = buildNoteCommands({
    snapshot,
    tracker: trackerRef.current,
    getLive: () => {
      const nowEnv = readEnv();
      return {
        ...liveRef.current,
        surface: nowEnv.surface,
        modal: nowEnv.modal,
        sheetVisible: nowEnv.sheetVisible,
      };
    },
    getCommitted: () => committedRef.current,
    actions: {
      change: (next,start,length) => {
        pending.current={id:next.id,body:next.body,start,length};
        edit();
        library.notes.change(next as NonNullable<Library["notes"]["draft"]>);
      },
      save: () => { library.saveNote(); },
      domMatchesDraft: expectedBody => (envRef.current ? envRef.current.domMatchesDraft(expectedBody) : true),
    },
  });

  useLayoutEffect(() => {
    renderKeyRef.current = renderEnv.key;
    liveRef.current = { ...snapshot, draftRev: built.state.draftRev };
  });

  // Immediately re-sync after any commit where DOM visibility or control surface flipped during render/mount.
  useEffect(() => {
    const next = readEnv();
    if (next.key !== renderKeyRef.current) {
      renderKeyRef.current = next.key;
      setEnvKey(next.key);
    }
  });

  // Re-sync when control surface/account/screen modal or DOM visibility changes outside a library render.
  useEffect(() => {
    const sync = () => {
      const next = readEnv();
      if (next.key !== renderKeyRef.current) {
        renderKeyRef.current = next.key;
        setEnvKey(next.key);
      }
    };
    const unsubscribe = control?.subscribe(sync);
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return () => { unsubscribe?.(); };
    }
    let timer = 0;
    const schedule = () => {
      if (timer) return;
      timer = window.setTimeout(() => { timer = 0; sync(); }, 60);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: watchedDomAttrs });
    window.addEventListener("resize", schedule);
    return () => {
      unsubscribe?.();
      window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [control]);

  // Committed draft updates strictly after React commits and immediately before `useControlPart` publishes `state`.
  useEffect(() => {
    committedRef.current = built.committed;
  });

  useEffect(()=>{
    const change=pending.current;
    pending.current=null;
    if(!change||draft?.id!==change.id||draft.body!==change.body)return;
    const area=document.querySelector<HTMLTextAreaElement>(".jv-notes-page textarea.jv-area");
    if(!area||!area.parentElement)return;
    // Measure wrapped lines in the editor's own font without selecting text or taking keyboard focus.
    const mirror=document.createElement("div"), style=getComputedStyle(area);
    Object.assign(mirror.style,{position:"absolute",visibility:"hidden",whiteSpace:"pre-wrap",overflowWrap:"break-word",
      width:area.clientWidth+"px",font:style.font,lineHeight:style.lineHeight,tabSize:style.tabSize,letterSpacing:style.letterSpacing});
    const changed=document.createElement("span");
    changed.textContent=change.body.slice(change.start,change.start+change.length);
    mirror.append(change.body.slice(0,change.start),changed,change.body.slice(change.start+change.length));
    area.parentElement.append(mirror);
    const bounds=changed.getBoundingClientRect(), offset=bounds.top-mirror.getBoundingClientRect().top;
    mirror.remove();
    const band=document.createElement("span");
    band.className="jv-note-change";
    band.setAttribute("aria-hidden","true");
    Object.assign(band.style,{top:(area.offsetTop+offset-2)+"px",height:(bounds.height+4)+"px"});
    area.parentElement.append(band);
    band.scrollIntoView({block:"nearest",behavior:"instant"});
    const timer=setTimeout(()=>band.remove(),4000);
    return ()=>{clearTimeout(timer);band.remove();};
  },[draft?.id,draft?.body]);
  useControlPart(control, "noteCommands", built.items, built.state);
}

/**
 * Registers the guided-view `"note"` resolver so Voice and Chat can open an authorized vault-relative `.md` note
 * once by exact path on Notes desktop without losing unsaved drafts or accepting ambiguous matches.
 * Mount once inside `ControlScope.Provider`.
 */
export function useGuidedNote(library: Library) {
  const control = useControl();
  const trackerRef = useRef<ReturnType<typeof createGuidedNoteTracker> | null>(null);
  if (!trackerRef.current) trackerRef.current = createGuidedNoteTracker();

  const envRef = useRef<ReturnType<typeof documentNotesEnv> | null>(null);
  if (!envRef.current && typeof document !== "undefined") envRef.current = documentNotesEnv(document);

  const errorState = useRef({ last: "", tick: 0 });
  if (library.error !== errorState.current.last) {
    if (library.error) errorState.current.tick += 1;
    errorState.current.last = library.error;
  }

  useGuidedView("note", request => {
    const noteRequest: GuidedNoteRequest = request;
    const surface = readSurface(control);
    const modal = readScreenModal(control) || Boolean(envRef.current?.isModalOpen());
    const notesPageMounted = Boolean(envRef.current?.isNotesPageMounted());
    const { notes } = library;
    const { draft, anchor } = notes;
    const targetEdit = typeof noteRequest.notePath === "string" ? notes.edits.get(noteRequest.notePath) : undefined;

    return resolveGuidedNote({
      request: noteRequest,
      tracker: trackerRef.current!,
      snapshot: {
        surface,
        notesPageMounted,
        account: library.account,
        remote: library.remote,
        loading: library.loading,
        saving: library.saving,
        modal,
        anchor,
        draft,
        items: notes.items,
        activeDirty: isNoteDraftDirty(draft, anchor),
        targetEditAnchorNull: Boolean(targetEdit && targetEdit.anchor === null),
        targetEditConflict: Boolean(targetEdit?.conflict),
        noteConflictId: library.noteConflict?.id ?? null,
        errorTick: errorState.current.tick,
      },
      actions: {
        open: notePath => {
          library.clearNoteTrail();
          void library.notes.open(notePath);
        },
        findRenderedNote: activeDraft =>
          envRef.current ? envRef.current.findRenderedNoteSheet(activeDraft) : { count: 0, element: null },
      },
    });
  });
}
