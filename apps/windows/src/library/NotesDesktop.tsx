import { usePageState, usePageTopic } from "../design/PageMemory";
import { Loading, refreshLine } from "../design/Loading";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowUpRight, Link, ArrowsInSimple, ArrowsOutSimple, CaretRight, Check, FileText, FolderOpen, FolderPlus, FolderSimple, ListNumbers, MagnifyingGlass, PencilSimple, Plus, PushPin, SlidersHorizontal, Stack, X } from "@phosphor-icons/react";
import { DateTimeInput } from "../design/DateInput";
import { resolveNoteLink } from "../../shared/markdown-links.mjs";
import { MarkdownText } from "../ui/MarkdownText";
import { noteKeys, NoteToolbar } from "./NoteToolbar";
import { DeleteRecord, ListState, MoveButtons, Seg, useChange, VaultFresh, type RecordPane } from "./DesktopParts";
import { gymSession, liftError, readLifts, sessions, sessionTitle } from "./gym-note";
import { wordCount } from "./task-week.mjs";
import { formatDate, type Library, type Note } from "./useLibrary";
import { useNoteSearch } from "./useNoteSearch";
import { NoteContextMenu, useNoteMenu } from "./NoteMenu";
import { FolderContextMenu, useFolderMenu } from "./FolderMenu";
import { useControl, useControlPart, useVisibleKeys } from "../control/useWorkspaceControl";
import { useGuidedNote, useNoteCommands } from "../control/useNoteCommands";
import { isRowVisibleInBox, isSelectedNoteRow, noteControlItems, noteControlState, noteListSignature } from "./notes-control.mjs";
import "../design/library.css";

type Mode = "edit" | "read";
type View = "folder" | "root" | "pinned" | "unsaved";
// A note opens for writing; reading is the view someone turns to, and the choice is kept.
const modeKey = "jarvis.windows.notes.mode";
/** The next note opened in Notes opens for writing, for an action that says Edit. */
export function keepEditing() { try { localStorage.setItem(modeKey, "edit"); } catch { /* The note then opens in the view that was last used. */ } }
// A long vault is drawn a page at a time, so opening Notes stays quick.
const page = 200;

export const parent = (path: string) => path.split("/").slice(0, -1).join("/");
export const folderName = (folder: string) => folder ? folder.split("/").join(" / ") : "Vault";
const plural = (count: number, word: string) => count + " " + word + (count === 1 ? "" : "s");
/** The first line of a note that says something, without its markdown marks. */
export function firstLine(body: string) {
  const line = body.split("\n").map(text => text.replace(/^[#>\-*\s]+|\[[ xX]\]\s*|[*_`]/g, "").trim()).find(Boolean) ?? "";
  return line.length > 120 ? line.slice(0, 120) + "…" : line;
}
/** The start of a note as running text, without its markdown marks or its front matter, for a card. */
function excerpt(body: string) {
  const text = body.replace(/^---\n[\s\S]*?\n---\n/, "").split("\n").map(line => line.replace(/^[#>\-*\s]+|\[[ xX]\]\s*|[*_`]/g, "").trim()).filter(Boolean).join(" · ");
  return text.length > 240 ? text.slice(0, 240) + "…" : text;
}

/** Whether a note opens for writing or for reading. The choice is kept, and is the same wherever a note is shown. */
export function useNoteMode() {
  const [mode, setModeState] = useState<Mode>(() => { try { return localStorage.getItem(modeKey) === "read" ? "read" : "edit"; } catch { return "edit"; } });
  function setMode(next: Mode) { setModeState(next); try { localStorage.setItem(modeKey, next); } catch { /* The choice then lasts for this visit only. */ } }
  return [mode, setMode] as const;
}

export function NoteDetail({ library, note, existing, mode, setMode, pane, onFocusChange }: { library: Library; note: Note; existing: boolean; mode: Mode; setMode: (mode: Mode) => void; pane?: RecordPane; onFocusChange?: (focused: boolean) => void }) {
  const { notes } = library;
  const { anchor } = notes;
  const title = useRef<HTMLInputElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [linksOpen, setLinksOpen] = useState(false);
  const links = useMemo(() => {
    const found = [];
    // The editor keeps the Markdown intact. Resolve only vault targets, using the reader's lookup.
    for (const match of note.body.matchAll(/\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]|\[([^\]\n]*)\]\(([^)\n]+)\)/g)) {
      const target = match[1] ?? match[4];
      if (!target || /^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(target) || note.body[match.index - 1] === "!") continue;
      found.push({ target, title: match[2] || match[3] || target, start: match.index, end: match.index + match[0].length });
    }
    return found;
  }, [note.body]);
  const titleBeforeTyping = useRef(note.title);
  const [linkError, setLinkError] = useState("");
  const [focused, setFocused] = useState(false);
  const [properties, setProperties] = useState(false);
  useEffect(() => {
    onFocusChange?.(focused);
    return () => { onFocusChange?.(false); };
  }, [focused, onFocusChange]);
  // A note that does not exist yet has nothing to read.
  const shown: Mode = existing ? mode : "edit";
  const write = (text: string) => notes.change({ ...note, body: text });
  useLayoutEffect(() => { if (!existing) title.current?.focus({ preventScroll: true }); }, [existing, note.id]);

  useLayoutEffect(() => {
    const restore = library.returning.current;
    if (!restore || restore.id !== note.id) return;
    const pos = restore.position;
    if (focused !== pos.focused) setFocused(pos.focused);
    if (shown !== pos.mode) setMode(pos.mode);
    if (focused !== pos.focused || shown !== pos.mode) return;
    library.returning.current = null;
    body.current?.focus({ preventScroll: true });
    body.current?.setSelectionRange(pos.start, pos.end);
    if (sheet.current) sheet.current.scrollTop = pos.scroll;
  }, [note.id, shown, focused, library.returning, setMode]);

  const lifts = readLifts(note), session = gymSession(note);
  const problem = lifts.map(lift => liftError(lift.values)).find(Boolean);
  function changeSession(name: string, stamp: string) {
    if (!session || !note.parts || !stamp) return;
    const [day, time] = stamp.split("T");
    const { head, body } = session.change(name, day, time);
    const next = note.title === "Gym log: " + sessionTitle(session.name) ? "Gym log: " + sessionTitle(name) : note.title;
    notes.change({ ...note, title: next, parts: { ...note.parts, head }, body });
  }
  const pinned = library.remote ? library.prefs.pinnedNotePaths.includes(note.id) : note.pinned;
  const changed = existing && library.remote && (note.title !== anchor?.title || note.body !== anchor?.body || note.folder !== anchor?.folder);
  const unsaved = !existing || notes.edits.has(note.id);
  const tasks = library.tasks.items.filter(task => task.noteId === note.id);
  const openTasks = tasks.filter(task => !task.done).length;
  const head = note.parts?.head.trim() ?? "";

  // Ticking a task rewrites the note in the vault, so the open copy is read again once the library has caught up.
  const ticked = useRef(false);
  useEffect(() => {
    if (!ticked.current) return;
    ticked.current = false;
    if (library.remote && existing && !notes.edits.has(note.id)) void notes.open(note.id);
  }, [library.revision]);
  const locked = library.remote && notes.edits.has(note.id);

  function submit() {
    if (!existing) {
      if (!note.title.trim()) return;
      library.setFolder(note.folder);
      notes.create();
    } else if (changed) library.saveNote();
  }
  function openLink(target: string) {
    const path = resolveNoteLink(target, note.id, notes.items);
    if (path) {
      setLinkError(""); setLinksOpen(false);
      library.openSource(path, { scroll: sheet.current?.scrollTop ?? 0, start: body.current?.selectionStart ?? 0,
        end: body.current?.selectionEnd ?? 0, mode: shown, focused });
    }
    else setLinkError("This link does not identify a unique note in your vault.");
  }
  const back = library.previousNote && library.previousNote.id !== note.id ? library.previousNote : null;
  const close = !existing ? notes.discard : pane?.close ?? (() => { library.clearNoteTrail(); notes.close(); });

  return <form className={"jv-lib-detail jv-note-sheet" + (focused ? " is-focused" : "")} aria-label={existing ? note.title || "Note" : "New note"} inert={library.saving || undefined}
    onSubmit={event => { event.preventDefault(); submit(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (focused && event.key === "Escape" && !(event.target instanceof HTMLSelectElement)) {
        event.preventDefault(); event.stopPropagation(); setFocused(false); return;
      }
      const save = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s";
      if (save || event.key === "Enter" && (event.ctrlKey || event.metaKey || event.target === title.current)) { event.preventDefault(); submit(); }
      else if (existing && event.key === "Escape" && (event.target === title.current || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault(); event.stopPropagation();
        if (changed) library.saveNote(); else { notes.finishTitle(titleBeforeTyping.current); close(); }
      }
    }}>
    <header className="jv-panel__head">
      {back && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-label={"Back to " + (back.title || "previous note")}
        title={"Back to " + (back.title || "previous note")} onClick={library.backFromNote}><ArrowLeft size={14} />Back</button>}
      {!back && pane?.back && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={pane.back.label} title={pane.back.label} onClick={pane.back.go}><ArrowLeft size={14} aria-hidden="true" /></button>}
      <span className="jv-sub jv-trunc">{existing ? folderName(anchor?.folder ?? note.folder) : "New note"}</span>
      {unsaved && <span className="jv-status jv-status--caution"><PencilSimple aria-hidden="true" />{existing ? "Unsaved changes" : "Not saved yet"}</span>}
      <span className="jv-grow" />
      {!pane && <button type="button" className="jv-icon-btn jv-icon-btn--sm jv-note-focus" data-control-toggle="Focus on note" aria-pressed={focused}
        aria-label={focused ? "Show folders and notes" : "Focus on note"} title={focused ? "Show folders and notes (Esc)" : "Focus on note"}
        onClick={() => setFocused(!focused)}>{focused ? <ArrowsInSimple size={15} /> : <ArrowsOutSimple size={15} />}</button>}
      {existing && <Seg label="Note view" value={shown} options={[["edit", "Edit"], ["read", "Read"]]} onChange={setMode} control />}
      {existing && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-pressed={pinned} title={pinned ? "Unpin note" : "Pin note"} aria-label={pinned ? "Unpin note" : "Pin note"}
        onClick={() => library.remote ? void library.preference({ op: pinned ? "unpinNote" : "pinNote", path: note.id }) : library.togglePreviewNotePin(note)}>
        <PushPin size={15} weight={pinned ? "fill" : "regular"} aria-hidden="true" /></button>}
      <label className="jv-lib-movefield" title="Move to another folder"><FolderSimple size={13} aria-hidden="true" />
        <select className="jv-select" aria-label="Folder" value={note.folder} onChange={event => notes.change({ ...note, folder: event.target.value })}>
          {[...new Set(["", ...library.directories, note.folder])].map(path => <option key={path} value={path}>{folderName(path)}</option>)}</select></label>
      {existing && <DeleteRecord kind="note" title={note.title} library={library} />}
      {pane && existing && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={pane.open.label} title={pane.open.label} onClick={pane.open.go}><ArrowUpRight size={14} aria-hidden="true" /></button>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close note" title="Close note" onClick={close}><X size={14} aria-hidden="true" /></button>
    </header>
    <div ref={sheet} className="jv-panel__body jv-scroll jv-lib-sheet">
      {library.noteConflict?.id === note.id && <div className="jv-lib-conflict" role="alert"><p>{library.noteConflict.message}</p>
        <details><summary>Current server copy</summary><pre>{library.noteConflict.content ?? "The note is unavailable."}</pre></details>
        <button type="button" className="jv-btn jv-btn--sm" onClick={library.stageConflictCopy}>Keep my edits as a new note</button></div>}
      {shown === "edit" && <input ref={title} className="jv-titlein record-name" aria-label="Note title" value={note.title} required maxLength={180} placeholder="Note title"
        onChange={event => notes.change({ ...note, title: event.target.value })}
        onFocus={event => { titleBeforeTyping.current = event.currentTarget.value; }}
        onBlur={() => notes.finishTitle(titleBeforeTyping.current)} />}
      {shown === "read" && <h2 className="jv-lib-title">{note.title || "Untitled note"}</h2>}
      {(lifts.length > 0 || session) && <div className="jv-lib-gym" role="group" aria-label="Gym log">
        {session && <div className="jv-form">
          <span className="jv-form__label">Session</span>
          <select className="jv-select" aria-label="Session" value={session.name} onChange={event => changeSession(event.target.value, session.date + "T" + session.time)}>
            {sessions.map(name => <option key={name} value={name}>{sessionTitle(name)}</option>)}</select>
          <span className="jv-form__label">Performed</span>
          <span className="jv-field jv-lib-stamp"><DateTimeInput label="Performed" value={session.date + "T" + session.time} onChange={value => changeSession(session.name, value)} /></span>
        </div>}
        {lifts.map((lift, index) => <div className="jv-lib-lift" key={index}>
          <label>Exercise<span className="jv-field"><input maxLength={80} value={lift.values.exercise} onChange={event => notes.change({ ...note, body: lift.change("exercise", event.currentTarget.value) })} /></span></label>
          {(["weight", "reps", "sets"] as const).map(field => <label key={field}>{{ weight: "Weight (kg)", reps: "Reps", sets: "Sets" }[field]}
            <span className="jv-field"><input value={lift.values[field]} inputMode={field === "weight" ? "decimal" : "numeric"} onChange={event => {
              const value = event.currentTarget.value.replace(",", ".");
              if (/^[0-9.]*$/.test(value)) notes.change({ ...note, body: lift.change(field, value) });
            }} /></span></label>)}
        </div>)}
        {problem && <small role="status">{problem}</small>}
      </div>}
      {shown === "edit" ? <label className="body-field"><span className="jv-sr">Note body</span>
        <textarea ref={body} className="jv-area" placeholder="Write a note…" value={note.body} onChange={event => { setLinkError(""); write(event.target.value); }}
          onClick={event => {
            if (!event.ctrlKey && !event.metaKey) return;
            const at = event.currentTarget.selectionStart;
            const link = links.find(item => at >= item.start && at < item.end);
            if (link) openLink(link.target);
          }}
          onKeyDown={event => noteKeys(event, write)} /></label>
        : <article className="jv-doc">
          {note.body.trim() ? <MarkdownText notePath={library.remote?anchor?.id:undefined} source={note.body} onNote={openLink} />
            : <p className="jv-faint">This note has no text yet. <button type="button" className="jv-link jv-lib-inline" onClick={() => setMode("edit")}>Write the note</button></p>}
          {tasks.length > 0 && <section aria-label="Tasks in this note"><h3>Tasks</h3>
            {tasks.map(task => <div className="jv-doc__task" key={task.id} data-done={task.done}>
              <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} disabled={locked} title={locked ? "Save or discard the note changes first" : undefined}
                aria-label={(task.done ? "Reopen task: " : "Complete task: ") + task.title} onClick={() => { ticked.current = true; library.toggleTask(task.id); }}><Check weight="bold" aria-hidden="true" /></button>
              <span>{task.title}</span><span className="jv-task__meta">{task.done ? "Done" : task.due ? formatDate(task.due) + (task.time ? " · " + task.time : "") : "No date"}</span></div>)}
          </section>}
        </article>}
      {properties && head && <pre className="jv-lib-props" aria-label="Properties">{head}</pre>}
    </div>
    {linkError && <p className="jv-lib-note" role="status">{linkError}</p>}
    {shown === "edit" && linksOpen && links.length > 0 && <div className="jv-note-links jv-scroll" role="group" aria-label="Linked notes">
      {[...new Map(links.map(link => [link.target, link])).values()].map(link => <button type="button" className="jv-menu-row" key={link.target}
        title={link.target} onClick={() => openLink(link.target)}><FileText size={14} /><span className="jv-trunc">{link.title}</span></button>)}
    </div>}
    {shown === "edit" && <NoteToolbar field={body} onChange={write} />}
    <footer className="jv-panel__foot">
      <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" data-control-toggle="Properties" aria-expanded={properties && !!head} disabled={!head} title={head ? undefined : "This note has no properties"} onClick={() => setProperties(!properties)}>
        <SlidersHorizontal size={13} aria-hidden="true" />Properties</button>
      {shown === "edit" && links.length > 0 && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" title="Linked notes (Ctrl+click a link in the text to open it)" data-control-toggle="Links" aria-expanded={linksOpen} onClick={() => setLinksOpen(!linksOpen)}><Link size={14} />Links</button>}
      <span className="jv-trunc">{plural(wordCount(note.body), "word")}{tasks.length ? " · " + plural(openTasks, "open task") : ""}</span>
      <span className="jv-grow" />
      {existing ? <>
        {notes.edits.has(note.id) && <button type="button" className="jv-btn jv-btn--sm" onClick={() => { notes.discard(); library.refresh(); }}>Discard</button>}
        {library.remote ? <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!changed || library.saving}>{library.saving ? "Saving…" : "Save"}</button>
          : <span>Sample data: edits apply at once</span>}
      </> : <>
        <button type="button" className="jv-btn jv-btn--sm" onClick={notes.discard}>Cancel</button>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={library.saving || !note.title.trim()}>Save</button>
      </>}
    </footer>
  </form>;
}

export function NotesDesktop({ library }: { library: Library }) {
  useGuidedNote(library);
  const { notes, folder, setFolder, newNote } = library;
  const { draft, anchor, query } = notes;
  const indexed = useNoteSearch(library.account, query, library.revision);
  const menu = useNoteMenu(), folderMenu = useFolderMenu();
  const [view, setView] = usePageState<View>("view", "folder");
  usePageTopic(notes.draft?.title || folder || "Vault");
  const [ordering, setOrdering] = useState(false);
  const [adding, setAdding] = useState(false), [name, setName] = useState("");
  const [limit, setLimit] = usePageState("limit", page);
  const [opening, setOpening] = useState("");
  const [detailFocused, setDetailFocused] = useState(false);
  const [mode, setMode] = useNoteMode();
  useNoteCommands(library,()=>setMode("edit"));
  const change = useChange();
  const errorState = useRef({ last: "", tick: 0 });
  if (library.error !== errorState.current.last) {
    if (library.error) errorState.current.tick += 1;
    errorState.current.last = library.error;
  }
  // A folder chosen from elsewhere (a link in a note, Search, a task's source note) brings the list back to that folder.
  const [lastFolder, setLastFolder] = usePageState("folder", folder);
  useLayoutEffect(() => {
    if (folder !== lastFolder) { setView("folder"); setLimit(page); setLastFolder(folder); }
  }, [folder, lastFolder, setLastFolder, setLimit, setView]);
  useEffect(() => { if (opening && (anchor?.id === opening || draft?.id === opening || library.error)) setOpening(""); }, [opening, anchor?.id, draft?.id, library.error]);

  const search = query.trim().toLowerCase();
  const pins = library.prefs.pinnedNotePaths;
  const pinned = notes.rows.filter(note => note.pinned).sort((a, b) => pins.indexOf(a.id) - pins.indexOf(b.id));
  const pending = [...notes.edits.values()];
  const rootNotes = notes.rows.filter(note => !note.folder);
  if (library.prefs.noteSort === "title") rootNotes.sort((a, b) => a.title.localeCompare(b.title));
  const dirs = new Set<string>();
  for (const directory of [...library.directories, ...notes.rows.map(note => note.folder)]) {
    for (let path = directory; path && !dirs.has(path); path = parent(path)) dirs.add(path);
  }
  const children = new Map<string, string[]>(), counts = new Map<string, number>(), openTasks = new Map<string, number>();
  for (const path of dirs) {
    const key = parent(path);
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(path);
  }
  for (const [key, rows] of children) {
    const ranks = new Map((library.orders[key] ?? []).map((id, index) => [id, index]));
    rows.sort((a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity) || a.localeCompare(b));
  }
  for (const note of notes.rows) for (let path = note.folder; path; path = parent(path)) counts.set(path, (counts.get(path) ?? 0) + 1);
  for (const task of library.tasks.items) if (!task.done) openTasks.set(task.noteId, (openTasks.get(task.noteId) ?? 0) + 1);

  const listed = search
    ? library.remote && indexed.connected ? menu.visible(indexed.rows, notes.items).map(note => ({ ...note, pinned: pins.includes(note.id) }))
      : notes.rows.filter(note => [note.title, note.body, note.folder].some(text => text.toLowerCase().includes(search)))
    : view === "root" ? rootNotes
    : view === "pinned" ? pinned
      : view === "unsaved" ? pending.map(edit => edit.draft)
        : folder ? notes.rows.filter(note => note.folder === folder) : [...notes.rows];
  if (library.prefs.noteSort === "title" && (search || view === "folder")) listed.sort((a, b) => a.title.localeCompare(b.title));
  const heading = search ? "Search results" : view === "root" ? "Root notes" : view === "pinned" ? "Pinned" : view === "unsaved" ? "Unsaved changes" : folder ? folder.split("/").at(-1)! : "All notes";
  const searching = !!search && indexed.pending;
  // Beside the list while no note is open: the pinned notes, or the first of the list when none is pinned.
  const pickUp = (pinned.length ? pinned : notes.rows).slice(0, 6);
  const pinOrder = !search && view === "pinned" && ordering ? pinned.map(note => note.id) : undefined;
  const selection = { anchorId: anchor?.id ?? null, draftId: draft?.id ?? null };
  const away = Boolean(search || view !== "folder" || !folder);
  const editedIds = new Set(notes.edits.keys());
  // Voice and Chat can open a note row in sight, by its title only, with the current visible selection marked.
  const scroller = useRef<HTMLDivElement>(null);
  const shownRows = searching || search && indexed.error ? [] : listed.slice(0, limit);
  const listSignature = noteListSignature({
    rows: shownRows, hasDraft: Boolean(draft), focused: detailFocused, openingId: opening, away, pinOrder: Boolean(pinOrder),
    editedIds, openTaskCount: id => openTasks.get(id) ?? 0, hasPreview: note => Boolean(firstLine(note.body)),
  });
  const visible = useVisibleKeys(scroller, listSignature);
  const live = useRef({ shownIds: new Set<string>(), localIds: new Set<string>(), remote: false, hidden: false });
  live.current = {
    shownIds: new Set(shownRows.map(note => note.id)),
    localIds: new Set([...notes.items.map(note => note.id), ...notes.edits.keys()]),
    remote: library.remote,
    hidden: detailFocused,
  };
  useControlPart(useControl(), "notes", noteControlItems({
    shownRows, visibleKeys: visible, listHidden: detailFocused, selection,
    isDraftOnly: id => notes.edits.get(id)?.anchor === null,
    open,
    isAvailable: (id, key) => !live.current.hidden && live.current.shownIds.has(id)
      && (live.current.remote || live.current.localIds.has(id)) && isRowVisibleInBox(scroller.current, key),
  }), noteControlState({ anchorId: anchor?.id ?? null, draftId: draft?.id ?? null, error: library.error, errorTick: errorState.current.tick }));

  function chooseRoot(note?: Note) {
    notes.setQuery("");
    setLastFolder(""); setFolder(""); setView("root"); setLimit(page);
    if (note) open(note);
  }
  function choose(path: string) {
    notes.setQuery("");
    if (view === "folder" && !search && folder === path && path) {
      const expanded = new Set(library.branches);
      if (!expanded.delete(path)) expanded.add(path);
      library.setBranches(expanded);
    } else { setView("folder"); setFolder(path); }
  }
  function expand(path: string, open: boolean) {
    const expanded = new Set(library.branches);
    if (open) expanded.add(path);
    else {
      expanded.delete(path);
      // The chosen folder must stay in sight, so closing a folder above it moves the choice up.
      if (folder.startsWith(path + "/")) setFolder(parent(path));
    }
    library.setBranches(expanded);
  }
  function treeKeys(event: React.KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.target;
    if (!(row instanceof HTMLButtonElement) || !row.matches(".jv-lib-row")) return;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.jv-lib-row"));
    const index = rows.indexOf(row), path = row.dataset.path ?? "", open = row.ariaExpanded === "true";
    switch (event.key) {
      case "ArrowDown": rows[index + 1]?.focus(); break;
      case "ArrowUp": rows[index - 1]?.focus(); break;
      case "Home": rows[0]?.focus(); break;
      case "End": rows.at(-1)?.focus(); break;
      case "ArrowRight":
        if (!path) break;
        if (!open) expand(path, true);
        else if (rows[index + 1]?.dataset.path?.startsWith(path + "/")) rows[index + 1].focus();
        break;
      case "ArrowLeft":
        if (!path) break;
        if (open) expand(path, false);
        else rows.find(other => other.dataset.path === parent(path))?.focus();
        break;
      default: return;
    }
    event.preventDefault();
  }
  function open(note: Pick<Note, "id">) {
    library.clearNoteTrail();
    if (library.remote && note.id !== anchor?.id && !notes.edits.has(note.id)) setOpening(note.id);
    void notes.open(note.id);
  }
  function branch(path: string, depth: number): React.ReactNode {
    const folders = children.get(path) ?? [];
    return folders.map((item, index) => {
      const expanded = library.branches.has(item), kids = !!children.get(item)?.length, leaf = item.split("/").at(-1)!;
      return <div className="jv-lib-branch" key={item}>
        <div className="jv-lib-folder" style={{ paddingLeft: depth * 14 }}>
          {kids ? <button type="button" className="jv-lib-twist" tabIndex={-1} aria-label={(expanded ? "Collapse " : "Expand ") + leaf} data-open={expanded} onClick={() => expand(item, !expanded)}><CaretRight size={11} weight="bold" aria-hidden="true" /></button>
            : <span className="jv-lib-twist" aria-hidden="true" />}
          <button type="button" className={"jv-menu-row jv-lib-row" + (view === "folder" && !search && folder === item ? " is-active" : "")} data-path={item} aria-expanded={expanded}
            aria-current={view === "folder" && folder === item || undefined} aria-label={"Folder: " + item} title={item} onClick={() => choose(item)} {...folderMenu.bind(item)}>
            {expanded && kids ? <FolderOpen size={15} aria-hidden="true" /> : <FolderSimple size={15} aria-hidden="true" />}
            <span className="jv-grow jv-trunc">{leaf}</span><span className="jv-faint">{counts.get(item) ?? 0}</span></button>
          {ordering && folders.length > 1 && <MoveButtons name={leaf} ids={folders} index={index} disabled={change.busy} onChange={list => void change.perform(() => library.orderFolders(path, list))} />}
        </div>
        {expanded && kids && branch(item, depth + 1)}
      </div>;
    });
  }
  function noteRow(note: Note) {
    const draftOnly = notes.edits.get(note.id)?.anchor === null;
    const selected = isSelectedNoteRow(note.id, draftOnly, selection), edited = notes.edits.has(note.id), tasks = openTasks.get(note.id) ?? 0;
    const text = firstLine(note.body);
    const meta = [note.id === opening ? "Opening…" : "", away ? folderName(note.folder) : "", tasks ? plural(tasks, "open task") : "", note.body.trim() ? plural(wordCount(note.body), "word") : ""].filter(Boolean).join(" · ");
    return <div className="jv-lib-noterow" key={note.id}>
      <button type="button" className={"jv-note" + (selected ? " is-selected" : "")} data-record-id={note.id} data-control-key={"note:" + note.id} aria-current={selected || undefined} aria-label={`Open note: ${note.title || "Untitled note"}`} onClick={() => open(note)} {...(draftOnly ? {} : menu.bind(note))}>
        <span className="jv-note__top"><b className="jv-trunc">{note.title || "Untitled note"}</b></span>
        {text && <span className="jv-note__text jv-trunc">{text}</span>}
        {(note.pinned || edited || meta) && <span className="jv-note__meta">{note.pinned && <PushPin weight="fill" aria-label="Pinned" />}{edited && <PencilSimple aria-label="Unsaved changes" />}<span className="jv-trunc">{meta}</span></span>}
      </button>
      {pinOrder && <MoveButtons name={note.title} ids={pinOrder} index={pinOrder.indexOf(note.id)} disabled={change.busy} onChange={paths => void change.perform(() => library.preference({ op: "orderNotes", paths }))} />}
    </div>;
  }

  return <div className="jv jv-page jv-lib-page jv-notes-page">
    <header className="jv-pagehead"><h1>Notes</h1>
      <VaultFresh library={library} />
      <span className="jv-sub">{plural(notes.rows.length, "note")}</span>
      <span className="jv-grow" />
      <label className="jv-field jv-lib-search"><MagnifyingGlass size={14} aria-hidden="true" />
        <input type="search" placeholder="Search notes" aria-label="Search notes" value={query} onChange={event => notes.setQuery(event.target.value)} />
        {query && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Clear search" onClick={() => notes.setQuery("")}><X size={13} aria-hidden="true" /></button>}</label>
      <button type="button" className="jv-btn jv-btn--primary" onClick={newNote}><Plus size={14} weight="bold" aria-hidden="true" />New note</button>
    </header>
    <div className={"jv-lib-cols" + (draft ? " has-detail" : "")}>
      <section className="jv-panel jv-lib-folders" aria-label="Folders">
        <div className="jv-panel__body jv-panel__body--flush jv-scroll">
          <div className="jv-menu-head">Quick</div>
          <div className="jv-lib-quick">
            <button type="button" className={"jv-menu-row" + (!search && view === "unsaved" ? " is-active" : "")} aria-current={!search && view === "unsaved" || undefined} onClick={() => { notes.setQuery(""); setView("unsaved"); }}>
              <PencilSimple size={15} aria-hidden="true" /><span className="jv-grow jv-trunc">Unsaved changes</span><span className="jv-faint">{pending.length}</span></button>
            <button type="button" className={"jv-menu-row" + (!search && view === "pinned" ? " is-active" : "")} aria-current={!search && view === "pinned" || undefined} onClick={() => { notes.setQuery(""); setView("pinned"); }}>
              <PushPin size={15} aria-hidden="true" /><span className="jv-grow jv-trunc">Pinned</span><span className="jv-faint">{pinned.length}</span></button>
          </div>
          <div className="jv-menu-head">Vault</div>
          <div className="jv-lib-tree" onKeyDown={treeKeys} role="group" aria-label="Vault folders">
            <div className="jv-lib-folder"><span className="jv-lib-twist" aria-hidden="true" />
              <button type="button" className={"jv-menu-row jv-lib-row" + (view === "folder" && !search && !folder ? " is-active" : "")} data-path="" aria-current={view === "folder" && !folder && !search || undefined} aria-label="Select Vault root" onClick={() => choose("")}>
                <Stack size={15} aria-hidden="true" /><span className="jv-grow jv-trunc">All notes</span><span className="jv-faint">{notes.rows.length}</span></button></div>
            {branch("", 0)}
            {rootNotes.length > 0 && <>
              <button type="button" className={"jv-menu-row jv-lib-row jv-root-notes" + (view === "root" && !search ? " is-active" : "")}
                aria-label="Root notes" aria-current={view === "root" && !search || undefined} onClick={() => chooseRoot()}>
                <span className="jv-grow jv-trunc">Root notes</span><span className="jv-faint">{rootNotes.length}</span>
              </button>
              {rootNotes.map(note => {
                const selected = isSelectedNoteRow(note.id, false, selection);
                const title = note.title || "Untitled note";
                return <button type="button" key={note.id} title={title} aria-label={"Open root note: " + title}
                  className={"jv-menu-row jv-lib-row" + (selected ? " is-active" : "")} aria-current={selected || undefined}
                  onClick={() => chooseRoot(note)} {...menu.bind(note)}>
                  <FileText size={15} aria-hidden="true" /><span className="jv-grow jv-trunc">{title}</span>
                  {notes.edits.has(note.id) ? <PencilSimple size={13} aria-label="Unsaved changes" /> : note.pinned && <PushPin size={13} weight="fill" aria-label="Pinned" />}
                </button>;
              })}
            </>}
            {!dirs.size && !rootNotes.length && <ListState library={library} shape="text" rows={5}><p className="jv-lib-note">No folders yet.</p></ListState>}
          </div>
        </div>
        {change.error && <p className="jv-lib-note" role="alert">{change.error}</p>}
        {adding && <form className="jv-lib-newfolder" onSubmit={event => {
          event.preventDefault();
          void change.perform(async () => { const path = await library.createFolder(folder, name); setFolder(path); notes.setQuery(""); setAdding(false); setName(""); });
        }}>
          <label className="jv-field jv-grow"><input autoFocus aria-label="New folder name" placeholder={"New folder in " + folderName(folder)} required maxLength={150} value={name} onChange={event => setName(event.target.value)}
            onKeyDown={event => { if (event.key === "Escape") { setAdding(false); change.clear(); } }} /></label>
          <button type="submit" className="jv-icon-btn jv-icon-btn--fill" aria-label="Create folder" disabled={!name.trim() || change.busy}><Check size={14} weight="bold" aria-hidden="true" /></button>
        </form>}
        <footer className="jv-panel__foot">
          <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-expanded={adding} onClick={() => { setAdding(!adding); change.clear(); }}><FolderPlus size={14} aria-hidden="true" />New folder</button>
          <span className="jv-grow" />
          <button type="button" className={"jv-icon-btn jv-icon-btn--sm" + (ordering ? " is-on" : "")} aria-pressed={ordering} aria-label="Folder order" title="Change the order of folders and pinned notes" onClick={() => setOrdering(!ordering)}><ListNumbers size={14} aria-hidden="true" /></button>
        </footer>
      </section>
      <section className="jv-panel jv-lib-notes" aria-label={"Notes: " + heading}>
        <header className={"jv-panel__head" + (searching || library.loading && listed.length ? refreshLine : "")}><h3 className="jv-trunc" title={heading}>{heading}</h3><span className="jv-sub">{searching ? "" : plural(listed.length, "note")}</span><span className="jv-grow" />
          {!search && view === "pinned" ? pinned.length > 1 && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-pressed={ordering} onClick={() => setOrdering(!ordering)}>{ordering ? "Done" : "Pinned order"}</button>
            : <Seg label="Sort notes" value={library.prefs.noteSort} options={[["updated", "Updated"], ["title", "Title"], ["manual", "Manual"]]} onChange={value => void change.perform(() => library.preference({ op: "noteSort", value }))} />}
        </header>
        <div ref={scroller} className="jv-panel__body jv-panel__body--flush jv-scroll">
          {search && indexed.error ? <p className="jv-lib-note" role="alert">{indexed.error} <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={indexed.retry}>Retry search</button></p>
            : searching ? <Loading rows={5} />
              : listed.length ? <>
                {listed.slice(0, limit).map(noteRow)}
                {listed.length > limit && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost jv-lib-more" onClick={() => setLimit(limit + page)}>Show more notes</button>}
              </> : <ListState library={library}>
                <div className="jv-empty"><FileText aria-hidden="true" />
                  <strong>{search ? "No matching notes" : view === "pinned" ? "No pinned notes" : view === "unsaved" ? "No unsaved changes" : "No notes in this folder yet"}</strong>
                  {!search && view === "folder" && <button type="button" className="jv-btn jv-btn--sm" onClick={newNote}>New note here</button>}</div>
              </ListState>}
        </div>
      </section>
      {draft ? <NoteDetail key={draft.id} library={library} note={draft} existing={!!anchor} mode={mode} setMode={setMode} onFocusChange={setDetailFocused} />
        : pickUp.length ? <section className="jv-panel jv-lib-detail jv-pickup" aria-label="Notes to pick up">
          <header className="jv-panel__head"><h3>{pinned.length ? "Pinned" : "Latest"}</h3><span className="jv-sub">pick up where you left off</span></header>
          <div className="jv-panel__body jv-scroll"><div className="jv-pickup__grid">{pickUp.map(note => { const text = excerpt(note.body); return <button type="button" className="jv-pickup__card" key={note.id} aria-label={"Open note: " + (note.title || "Untitled note")} onClick={() => open(note)}>
            <b className="jv-trunc">{note.title || "Untitled note"}</b>{text && <span>{text}</span>}
            <small className="jv-trunc">{note.pinned && <PushPin weight="fill" aria-hidden="true" />}{[folderName(note.folder), note.id === opening ? "Opening…" : "", note.body.trim() ? plural(wordCount(note.body), "word") : ""].filter(Boolean).join(" · ")}</small></button>; })}</div></div>
          <footer className="jv-panel__foot"><span>Select a note to read and edit it here.</span></footer>
        </section>
        : <section className="jv-panel jv-lib-detail" aria-label="Note detail"><div className="jv-empty"><FileText aria-hidden="true" /><strong>Select a note</strong><span>It opens here to read and edit.</span></div></section>}
    </div>
    <NoteContextMenu menu={menu} library={library} onEdit={note => { setMode("edit"); open(note); }} onDeleted={note => { if (opening === note.id) setOpening(""); }} />
    <FolderContextMenu menu={folderMenu} library={library} notesIn={path => notes.items.filter(note => note.folder === path || note.folder.startsWith(path + "/")).length} />
  </div>;
}
