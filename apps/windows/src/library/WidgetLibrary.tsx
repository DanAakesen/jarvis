import { useReflow } from "../design/useReflow";
import { Loading } from "../design/Loading";
import { tick } from "../design/motion";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DateInput, DateTimeInput, TimeInput } from "../design/DateInput";
import { ArrowUpRight, Bell, CaretLeft, Check, CheckCircle, CheckSquare, FileText, FolderSimple, Link, ListBullets, MagnifyingGlass, NoteBlank, PencilSimple, Plus, PushPin, TextB, TextH, WarningCircle, X } from "@phosphor-icons/react";
import { resolveNoteLink } from "../../shared/markdown-links.mjs";
import { MarkdownText } from "../ui/MarkdownText";
import { DeleteRecord } from "./DesktopParts";
import { gymSession, liftError, readLifts, sessions, sessionTitle } from "./gym-note";
import { markLine, wrapSelection } from "./note-marks.mjs";
import { firstLine, folderName, parent } from "./NotesDesktop";
import { dueText, groupNames, groupOf } from "./TasksDesktop";
import { localDate, type Library, type Note, type Scope, type Task } from "./useLibrary";
import { useNoteSearch } from "./useNoteSearch";
import "../design/library.css";

// A long vault is drawn a page at a time, so the widget opens Notes quickly.
const page = 120;
// Completed tasks pile up, so the group starts short and opens on request.
const doneShown = 5;

/** What the list shows instead of rows while the library loads, after it failed, or when it is empty. */
function Empty({ library, icon, children }: { library: Library; icon: ReactNode; children: ReactNode }) {
  if (library.loading) return <Loading rows={5} />;
  if (library.error) return <div className="jv-empty"><WarningCircle className="is-critical" aria-hidden="true" /><strong>The vault could not be read</strong>
    <button type="button" className="jv-btn jv-btn--sm" onClick={library.refresh}>Retry</button></div>;
  return <div className="jv-empty">{icon}{children}</div>;
}

/** The search field that takes the place of the chips while it is open. */
function Search({ label, query, change, close }: { label: string; query: string; change: (text: string) => void; close: () => void }) {
  return <>
    <label className="jv-field"><MagnifyingGlass size={14} aria-hidden="true" />
      <input type="search" autoFocus placeholder={label} aria-label={label} value={query} onChange={event => change(event.target.value)}
        onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); } }} /></label>
    <button type="button" className="jv-icon-btn" aria-label="Close search" title="Close search" onClick={close}><X size={14} aria-hidden="true" /></button>
  </>;
}

/** A note, written in the list's place. The back link returns to the list; an unsaved edit stays in the list until it is saved or discarded. */
function WidgetNote({ library, note, existing }: { library: Library; note: Note; existing: boolean }) {
  const { notes } = library;
  const { anchor } = notes;
  const title = useRef<HTMLInputElement>(null), body = useRef<HTMLTextAreaElement>(null);
  const titleBeforeTyping = useRef(note.title);
  const caret = useRef<[number, number] | null>(null);
  const [reading, setReading] = useState(false);
  const [linkError, setLinkError] = useState("");
  useLayoutEffect(() => { if (!existing) title.current?.focus({ preventScroll: true }); }, [existing, note.id]);
  // A toolbar mark rewrites the text; the caret goes back to where the writing continues.
  useLayoutEffect(() => {
    if (!caret.current || !body.current) return;
    body.current.focus();
    body.current.setSelectionRange(...caret.current);
    caret.current = null;
  });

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

  function submit() {
    if (!existing) {
      if (!note.title.trim()) return;
      library.setFolder(note.folder);
      notes.create();
    } else if (changed) library.saveNote();
  }
  function mark(edit: (text: string, start: number, end: number) => { text: string; start: number; end: number }) {
    const field = body.current;
    if (!field) return;
    const next = edit(note.body, field.selectionStart, field.selectionEnd);
    caret.current = [next.start, next.end];
    notes.change({ ...note, body: next.text });
  }
  function openLink(target: string) {
    const path = resolveNoteLink(target, note.id, notes.items);
    if (path) { setLinkError(""); library.openSource(path); }
    else setLinkError("This link does not identify a unique note in your vault.");
  }
  const back = existing ? library.backFromNote : notes.discard;
  const marks = [
    { label: "Task line", text: "Task", Icon: CheckSquare, run: () => mark((text, start) => markLine(text, start, "- [ ] ")) },
    { label: "Heading", Icon: TextH, run: () => mark((text, start) => markLine(text, start, "## ")) },
    { label: "List item", Icon: ListBullets, run: () => mark((text, start) => markLine(text, start, "- ")) },
    { label: "Link to a note", Icon: Link, run: () => mark((text, start, end) => wrapSelection(text, start, end, "[[", "]]")) },
    { label: "Bold", Icon: TextB, run: () => mark((text, start, end) => wrapSelection(text, start, end, "**")) },
  ];

  return <form className="jv-wlib" aria-label={existing ? note.title || "Note" : "New note"} inert={library.saving || undefined}
    onSubmit={event => { event.preventDefault(); submit(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey || event.target === title.current)) { event.preventDefault(); submit(); }
      else if (existing && event.key === "Escape" && (event.target === title.current || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault(); event.stopPropagation();
        if (changed) library.saveNote(); else { notes.finishTitle(titleBeforeTyping.current); library.backFromNote(); }
      }
    }}>
    <div className="jv-wg__sub">
      <button type="button" className="jv-wg__back" aria-label="Back to the notes list" onClick={back}><CaretLeft size={14} aria-hidden="true" />Notes</button>
      {unsaved ? <span className="jv-wg__state"><PencilSimple size={12} aria-hidden="true" /> {existing ? "Unsaved changes" : "Not saved yet"}</span>
        : !library.remote && <span className="jv-wg__state">Sample note</span>}
      <span className="jv-grow" />
      {existing && <button type="button" className={"jv-icon-btn" + (reading ? " is-on" : "")} aria-pressed={reading} aria-label="Read the note" title={reading ? "Back to writing" : "Read the note"} onClick={() => setReading(!reading)}>
        <FileText size={15} aria-hidden="true" /></button>}
      {existing && <button type="button" className={"jv-icon-btn" + (pinned ? " is-on" : "")} aria-pressed={pinned} aria-label={pinned ? "Unpin note" : "Pin note"} title={pinned ? "Unpin note" : "Pin note"}
        onClick={() => library.remote ? void library.preference({ op: pinned ? "unpinNote" : "pinNote", path: note.id }) : library.togglePreviewNotePin(note)}>
        <PushPin size={15} weight={pinned ? "fill" : "regular"} aria-hidden="true" /></button>}
      {existing && <DeleteRecord kind="note" title={note.title} library={library} />}
    </div>
    <div className="jv-wg__doc">
      {library.noteConflict?.id === note.id && <div className="jv-wg__warn" role="alert"><p>{library.noteConflict.message}</p>
        <details><summary>Current server copy</summary><pre>{library.noteConflict.content ?? "The note is unavailable."}</pre></details>
        <div className="jv-row"><button type="button" className="jv-btn jv-btn--sm" onClick={library.stageConflictCopy}>Keep my edits as a new note</button></div></div>}
      <input ref={title} className="jv-titlein record-name" aria-label="Note title" value={note.title} required maxLength={180} placeholder="Note title" readOnly={reading}
        onChange={event => notes.change({ ...note, title: event.target.value })}
        onFocus={event => { titleBeforeTyping.current = event.currentTarget.value; }}
        onBlur={() => notes.finishTitle(titleBeforeTyping.current)} />
      <label className="jv-wg__meta" title="Move to another folder"><FolderSimple size={13} aria-hidden="true" />
        <select className="jv-select" aria-label="Folder" value={note.folder} onChange={event => notes.change({ ...note, folder: event.target.value })}>
          {[...new Set(["", ...library.directories, note.folder])].map(path => <option key={path} value={path}>{folderName(path)}</option>)}</select></label>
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
      {reading ? <>
        {note.body.trim() ? <MarkdownText notePath={library.remote?anchor?.id:undefined} source={note.body} onNote={openLink} /> : <p className="jv-faint">This note has no text yet.</p>}
        {linkError && <p className="jv-faint" role="status">{linkError}</p>}
      </> : <label className="body-field" style={{ display: "contents" }}><span className="jv-sr">Note body</span>
        <textarea ref={body} className="jv-area" placeholder="Write a note…" value={note.body} onChange={event => notes.change({ ...note, body: event.target.value })} /></label>}
    </div>
    {(!reading || library.remote) && <div className="jv-wg__bar">
      {!reading && <div className="jv-row" role="group" aria-label="Add to the note" style={{ gap: 4 }}>
        {marks.map(({ label, text, Icon, run }) => <button type="button" key={label} aria-label={label} title={label} onClick={run}><Icon size={14} aria-hidden="true" />{text}</button>)}
      </div>}
      <span className="jv-grow" />
      {existing ? <>
        {notes.edits.has(note.id) && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => { notes.discard(); library.refresh(); }}>Discard</button>}
        {library.remote && <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!changed || library.saving}>{library.saving ? "Saving…" : "Save"}</button>}
      </> : <>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={notes.discard}>Cancel</button>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={library.saving || !note.title.trim()}>Save</button>
      </>}
    </div>}
  </form>;
}

/** Notes in the widget: folder chips, pinned first, search, and the note opened in the list's place. */
export function WidgetNotes({ library }: { library: Library }) {
  const { notes, folder, setFolder } = library;
  const { draft, anchor, query } = notes;
  const [searching, setSearching] = useState(!!query);
  const [limit, setLimit] = useState(page);
  const indexed = useNoteSearch(library.account, draft ? "" : query, library.revision);
  useEffect(() => setLimit(page), [folder, query]);
  if (draft) return <WidgetNote key={draft.id} library={library} note={draft} existing={!!anchor} />;

  const search = query.trim().toLowerCase();
  const pins = library.prefs.pinnedNotePaths;
  const dirs = new Set<string>();
  for (const directory of [...library.directories, ...notes.rows.map(note => note.folder)]) {
    for (let path = directory; path && !dirs.has(path); path = parent(path)) dirs.add(path);
  }
  const ranks = new Map((library.orders[folder] ?? []).map((id, index) => [id, index]));
  const below = [...dirs].filter(path => parent(path) === folder).sort((a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity) || a.localeCompare(b));
  const above: string[] = [];
  for (let path = folder; path; path = parent(path)) above.unshift(path);

  const listed = search
    ? library.remote && indexed.connected ? indexed.rows.map(note => ({ ...note, pinned: pins.includes(note.id) }))
      : notes.rows.filter(note => [note.title, note.body, note.folder].some(text => text.toLowerCase().includes(search)))
    : folder ? notes.rows.filter(note => note.folder === folder) : [...notes.rows];
  if (library.prefs.noteSort === "title") listed.sort((a, b) => a.title.localeCompare(b.title));
  const pinned = search ? [] : listed.filter(note => note.pinned).sort((a, b) => pins.indexOf(a.id) - pins.indexOf(b.id));
  const rest = search ? listed : listed.filter(note => !note.pinned);
  const pending = [...notes.edits.values()];
  const row = (note: Note) => <button type="button" className="jv-wnote" key={note.id} data-record-id={note.id} aria-label={"Open note: " + note.title} onClick={() => void notes.open(note.id)}>
    <b>{note.pinned && <PushPin weight="fill" aria-hidden="true" />}<span>{note.title || "Untitled note"}</span>{(search || !folder) && note.folder && <small>{note.folder.split("/").at(-1)}</small>}</b>
    {firstLine(note.body) && <span>{firstLine(note.body)}</span>}
  </button>;

  return <div className="jv-wlib">
    <div className="jv-wg__sub">
      {searching ? <Search label="Search notes" query={query} change={notes.setQuery} close={() => { notes.setQuery(""); setSearching(false); }} /> : <>
        <div className="jv-wg__chips" role="group" aria-label="Folder">
          <button type="button" className="jv-chip" aria-pressed={!folder} onClick={() => setFolder("")}>All</button>
          {[...above, ...below].map(path => <button type="button" className="jv-chip" key={path} aria-pressed={folder === path} aria-label={"Folder: " + path} title={path} onClick={() => setFolder(path)}>
            <span>{path.split("/").at(-1)}</span></button>)}
        </div>
        <button type="button" className="jv-icon-btn" aria-label="Search notes" title="Search notes" onClick={() => setSearching(true)}><MagnifyingGlass size={15} aria-hidden="true" /></button>
      </>}
    </div>
    <div className="jv-wg__scroll">
      {!!pending.length && <div role="group" aria-label="Unsaved changes"><div className="jv-wg__grp">Unsaved changes <span>{pending.length}</span></div>
        {pending.map(edit => <button type="button" className="jv-wnote" key={edit.draft.id} onClick={() => { setFolder(edit.anchor?.folder ?? edit.draft.folder); notes.setQuery(""); void notes.open(edit.draft.id); }}>
          <b><PencilSimple aria-hidden="true" /><span>{edit.draft.title || "Untitled note"}</span><small>{edit.anchor ? "Edited" : "New"}</small></b></button>)}</div>}
      {!!pinned.length && <div role="group" aria-label="Pinned"><div className="jv-wg__grp">Pinned</div>{pinned.map(row)}</div>}
      {!!rest.length && <div role="group" aria-label={search ? "Search results" : "Notes"}>
        <div className="jv-wg__grp">{search ? "Search results" : folder ? folder.split("/").at(-1) : "All notes"} <span>{rest.length}</span></div>
        {rest.slice(0, limit).map(row)}
        {rest.length > limit && <div className="jv-wg__grp"><button type="button" onClick={() => setLimit(limit + page)}>Show more notes</button></div>}
      </div>}
      {!!search && indexed.error && <div className="jv-wg__grp is-late" role="alert">{indexed.error}<button type="button" onClick={indexed.retry}>Retry search</button></div>}
      {!!search && indexed.pending && <Loading rows={4} />}
      {!listed.length && !indexed.pending && !(search && indexed.error) && <Empty library={library} icon={<NoteBlank aria-hidden="true" />}>
        <strong>{search ? "No matching notes" : folder ? "No notes in this folder" : "No notes yet"}</strong></Empty>}
    </div>
    <button type="button" className="jv-wg__quick" onClick={library.newNote}><Plus size={16} aria-hidden="true" /><span>New note</span></button>
  </div>;
}

/** A task opened inside the list: its fields in a card where the row was. */
function TaskCard({ library, task, existing, showSource }: { library: Library; task: Task; existing: boolean; showSource: (id: string) => void }) {
  const { tasks, notes } = library;
  const { anchor } = tasks;
  const card = useRef<HTMLFormElement>(null), title = useRef<HTMLInputElement>(null);
  const titleBeforeTyping = useRef(task.title);
  useLayoutEffect(() => {
    if (!existing) title.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: "nearest" });
  }, [existing, task.id]);
  const today = localDate(), tomorrow = localDate(1);
  const sourceName = notes.items.find(note => note.id === task.noteId)?.title ?? "Vault";
  const stale = existing && library.remote && !tasks.items.some(item => item.id === task.id && item.version === anchor?.version);
  const changed = existing && library.remote && JSON.stringify(task) !== JSON.stringify(anchor);
  const pinned = library.taskPinned(task);
  const timed = task.priority === "High" && !!task.due && !!task.time;
  const due = (value: string) => tasks.change({ ...task, due: value, time: value ? task.time : "" });
  function submit() {
    if (!existing) {
      if (!task.title.trim()) return;
      if (library.scope !== "All") library.setScope(library.taskScope(task));
      tasks.create();
    } else if (changed) library.saveTask();
    else { tasks.finishTitle(titleBeforeTyping.current); tasks.close(); }
  }
  const chip = (label: string, on: boolean, pick: () => void) => <button type="button" className="jv-chip" key={label} aria-pressed={on} onClick={pick}>{label}</button>;
  return <form ref={card} className="jv-wg__edit" aria-label={existing ? task.title || "Task" : "New task"} inert={library.saving || undefined}
    onSubmit={event => { event.preventDefault(); submit(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey || event.target === title.current)) { event.preventDefault(); submit(); }
      else if (existing && event.key === "Escape" && (event.target === title.current || event.target instanceof HTMLTextAreaElement)) { event.preventDefault(); event.stopPropagation(); submit(); }
    }}>
    <header>
      {existing && <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={task.done ? "Reopen task" : "Complete task"}
        onClick={() => library.remote ? library.toggleTask(task.id) : tasks.change({ ...task, done: !task.done })}><Check weight="bold" aria-hidden="true" /></button>}
      <input ref={title} className="record-name" aria-label="Task title" value={task.title} required maxLength={400} placeholder="What needs doing?"
        onChange={event => tasks.change({ ...task, title: event.target.value })}
        onFocus={event => { titleBeforeTyping.current = event.currentTarget.value; }}
        onBlur={() => tasks.finishTitle(titleBeforeTyping.current)} />
      {existing && !task.done && <button type="button" className={"jv-icon-btn jv-icon-btn--sm" + (pinned ? " is-on" : "")} aria-pressed={pinned} aria-label={pinned ? "Unpin task" : "Pin task"} title={pinned ? "Unpin task" : "Pin task"} onClick={() => library.pinTask(task)}>
        <PushPin size={14} weight={pinned ? "fill" : "regular"} aria-hidden="true" /></button>}
    </header>
    {stale && <div className="jv-wg__warn" role="alert"><p>The original task changed or was removed.</p>
      <div className="jv-row"><button type="button" className="jv-btn jv-btn--sm" onClick={library.copyTask}>Keep as a new task</button></div></div>}
    <dl>
      <dt>Due</dt>
      <dd role="group" aria-label="Due">
        {chip("Today", task.due === today, () => due(today))}
        {chip("Tomorrow", task.due === tomorrow, () => due(tomorrow))}
        {chip("No date", !task.due, () => due(""))}
        <span className="jv-wg__date"><DateInput aria-label="Due date" value={task.due} onChange={due} /></span>
        <span className="jv-wg__date" title={task.due ? undefined : "Choose a due date first"}><TimeInput aria-label="Time" value={task.time} disabled={!task.due} onChange={time => tasks.change({ ...task, time })} /></span>
      </dd>
      <dt>Priority</dt>
      <dd role="group" aria-label="Priority">{(["Normal", "Medium", "High"] as const).map(value => chip(value, task.priority === value, () => tasks.change({ ...task, priority: value })))}</dd>
      {timed && <><dt>Reminder</dt><dd role="group" aria-label="Reminder">
        {chip("1 hour before", !task.remindAtDue, () => tasks.change({ ...task, remindAtDue: false }))}
        {chip("At the due time", !!task.remindAtDue, () => tasks.change({ ...task, remindAtDue: true }))}</dd></>}
      {library.remote && <><dt>Scope</dt><dd role="group" aria-label="Scope">
        {(["Personal", "Work"] as const).map(value => chip(value, (task.scope ?? "Personal") === value, () => tasks.change({ ...task, scope: value })))}</dd></>}
      <dt>From</dt>
      <dd>{library.remote ? <span className="jv-chip"><FileText aria-hidden="true" /><span className="jv-trunc">{sourceName}</span></span>
        : <select className="jv-select" aria-label="Source note" value={task.noteId} onChange={event => tasks.change({ ...task, noteId: event.target.value })}>
          {notes.items.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}</select>}
        {existing && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Open source note" title="Open source note" onClick={() => showSource(task.noteId)}><ArrowUpRight size={14} aria-hidden="true" /></button>}</dd>
    </dl>
    {!timed && (task.remindAtDue || task.priority === "High") && <small className="jv-faint" role="status">{task.remindAtDue
      ? "Saving without a date, time and high priority removes the due-time reminder."
      : "Add a date and time for a reminder."}</small>}
    <textarea className="jv-area" aria-label="Task notes" placeholder="Task notes" maxLength={2000} value={task.notes ?? ""} readOnly={anchor?.notes === "[redacted]"}
      onChange={event => tasks.change({ ...task, notes: event.target.value })} />
    <footer>
      {existing && <DeleteRecord kind="task" title={task.title} library={library} />}
      {task.timeZone && <span className="jv-faint jv-trunc">{task.timeZone}</span>}
      <span className="jv-grow" />
      {existing ? <>
        {tasks.edits.has(task.id) && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => { tasks.discard(); library.refresh(); }}>Discard</button>}
        {changed ? <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={library.saving}>{library.saving ? "Saving…" : "Save"}</button>
          : <button type="submit" className="jv-btn jv-btn--sm" aria-label="Close task">Done</button>}
      </> : <>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={tasks.discard}>Cancel</button>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={library.saving || !task.title.trim()}>Save</button>
      </>}
    </footer>
  </form>;
}

/** Tasks in the widget: scope chips, the groups by due date, a task opened inside the list, and a field to add one. */
export function WidgetTasks({ library, showSource }: { library: Library; showSource: (id: string) => void }) {
  const { tasks, notes, scope, setScope, taskScope, toggleTask } = library;
  const { anchor, draft, query } = tasks;
  const taskList = useReflow<HTMLDivElement>(tasks.items, ".jv-task");
  const today = localDate();
  const [searching, setSearching] = useState(!!query);
  const [allDone, setAllDone] = useState(false);
  const [adding, setAdding] = useState("");
  const sourceName = (id: string) => notes.items.find(note => note.id === id)?.title ?? "Vault";

  // The add field saves through the same path as an opened task: the new draft is created first, then saved once it is the open one.
  const quick = useRef("");
  useEffect(() => {
    if (!quick.current || !draft || anchor || draft.title !== quick.current) return;
    quick.current = "";
    tasks.create();
  });
  function add() {
    const title = adding.trim().slice(0, 400);
    if (!title) { library.newTask(); return; }
    quick.current = title;
    library.suggestTask(title, null, scope);
    setAdding("");
  }

  const needle = query.trim().toLowerCase();
  const filtered = tasks.rows
    .filter(task => (scope === "All" || taskScope(task) === scope) && [task.title, sourceName(task.noteId)].some(text => text.toLowerCase().includes(needle)))
    .sort((a, b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  if (library.prefs.taskSort === "priority") {
    const ranks: Record<string, number> = { High: 0, Medium: 1, Normal: 2 };
    filtered.sort((a, b) => ranks[a.priority] - ranks[b.priority]);
  }
  const pins = library.prefs.pinnedTaskIds;
  const pending = [...tasks.edits.values()].filter(edit => edit.draft.id !== draft?.id);
  const card = draft && quick.current !== draft.title && <TaskCard key={draft.id} library={library} task={draft} existing={!!anchor} showSource={showSource} />;

  function row(task: Task) {
    if (draft && task.id === anchor?.id) return card;
    const late = !task.done && !!task.due && task.due < today;
    return <div className="jv-task" key={task.id} data-done={task.done}>
      <span className={"jv-prio" + (task.priority === "High" ? " is-high" : task.priority === "Medium" ? " is-medium" : "")} title={task.priority + " priority"} />
      <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={`${task.done ? "Reopen" : "Complete"} task: ${task.title}`} onClick={event => tick(event.currentTarget, !task.done, () => { void toggleTask(task.id); })}>
        <Check weight="bold" aria-hidden="true" /></button>
      <button type="button" className="jv-task__open" data-record-id={task.id} aria-label={`Open task: ${task.title}`} onClick={() => tasks.open(task.id)}>
        <span className="jv-task__title">{task.title.replace(/\*\*|__|`/g, "")}</span>
        {task.priority !== "Normal" && <span className="jv-sr">{task.priority} priority</span>}
        {library.taskPinned(task) && <PushPin className="jv-task__pin" weight="fill" aria-hidden="true" />}
        <span className={"jv-task__meta" + (late ? " is-late" : "")}>{task.priority === "High" && !!task.due && !!task.time && !task.done && <Bell aria-label="Reminder set" />}{late && <span className="jv-sr">Overdue, </span>}{dueText(task, today)}</span>
      </button>
    </div>;
  }

  return <div ref={taskList} className="jv-wlib">
    <div className="jv-wg__sub">
      {searching ? <Search label="Search tasks" query={query} change={text => { tasks.close(); tasks.setQuery(text); }} close={() => { tasks.setQuery(""); setSearching(false); }} /> : <>
        <div className="jv-wg__chips" role="group" aria-label="Task scope">
          {(["All", "Work", "Personal"] as Scope[]).map(value => <button type="button" className="jv-chip" key={value} aria-pressed={scope === value} onClick={() => { tasks.close(); setScope(value); }}>{value}</button>)}
        </div>
        <button type="button" className="jv-icon-btn" aria-label="Search tasks" title="Search tasks" onClick={() => setSearching(true)}><MagnifyingGlass size={15} aria-hidden="true" /></button>
      </>}
    </div>
    <div className="jv-wg__scroll">
      {!!pending.length && <div role="group" aria-label="Unsaved changes"><div className="jv-wg__grp">Unsaved changes <span>{pending.length}</span></div>
        {pending.map(edit => <div className="jv-task" key={edit.draft.id}><PencilSimple className="jv-task__pin" aria-hidden="true" />
          <button type="button" className="jv-task__open" onClick={() => { setScope("All"); tasks.setQuery(""); tasks.open(edit.draft.id); }}>
            <span className="jv-task__title">{edit.draft.title || "Untitled task"}</span><span className="jv-task__meta">{edit.anchor ? "Edited" : "New"}</span></button></div>)}</div>}
      {draft && (!anchor || !filtered.some(task => task.id === anchor.id)) && card}
      {groupNames.map(name => {
        const rows = filtered.filter(task => library.taskPinned(task) ? name === "Pinned" : groupOf(task, today) === name);
        if (!rows.length) return null;
        if (name === "Pinned") rows.sort((a, b) => pins.indexOf(library.taskPinId(a)) - pins.indexOf(library.taskPinId(b)));
        const short = name === "Completed" && !allDone && !needle && rows.length > doneShown;
        return <div key={name} role="group" aria-label={name}>
          <div className={"jv-wg__grp" + (name === "Overdue" ? " is-late" : "")}>{name} <span>{rows.length}</span><span className="jv-grow" />
            {name === "Completed" && !needle && rows.length > doneShown && <button type="button" aria-expanded={allDone} onClick={() => setAllDone(!allDone)}>{allDone ? "Show fewer" : "Show all"}</button>}</div>
          {(short ? rows.slice(0, doneShown) : rows).map(row)}
        </div>;
      })}
      {!filtered.length && !draft && <Empty library={library} icon={<CheckCircle aria-hidden="true" />}>
        <strong>{needle ? "No matching tasks" : "No tasks in this view"}</strong></Empty>}
    </div>
    <form className="jv-wg__quick" onSubmit={event => { event.preventDefault(); add(); }}>
      <Plus size={16} aria-hidden="true" />
      <input placeholder="Add a task" aria-label="New task title" maxLength={400} value={adding} onChange={event => setAdding(event.target.value)} />
      <button type="submit" className="jv-icon-btn" aria-label="New task" title={adding.trim() ? "Add the task" : "New task with details"} disabled={library.saving}><Plus size={15} weight="bold" aria-hidden="true" /></button>
    </form>
  </div>;
}
