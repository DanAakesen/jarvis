import { useReflow } from "../design/useReflow";
import { tick } from "../design/motion";
import { useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { Check, CheckCircle, NotePencil, Plus, PushPin, SlidersHorizontal, X } from "@phosphor-icons/react";
import { clock, Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import type { Library, Scope, Task } from "../library/useLibrary";
import { PinTaskButton, usePinFocus } from "../library/DesktopParts";
import { addDays, dayKey, weekStart } from "./home-data.mjs";
import { pinnedNotes, readNotesView, writeNotesView, type NotesView } from "./home-notes.mjs";
import { homeTasks } from "./home-tasks.mjs";
import {
  homeTaskPlaceholder,
  MAX_TASK_TITLE,
  type EntryTrigger,
} from "./home-task-entry.mjs";
import { useHomeRead } from "./useHomeRead";

const shortDay = (day: string) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric" });

export function TasksWidget({ library, today, scope, setScope, inspect, create, openAll }: {
  library: Library; today: string; scope: Scope; setScope: (scope: Scope) => void; inspect: (id: string) => void; create: (title?: string) => void; openAll: () => void;
}) {
  const pins = library.prefs.pinnedTaskIds;
  const list = useReflow<HTMLDivElement>(useMemo(() => [library.tasks.items, pins], [library.tasks.items, pins]), ".jv-task");
  const focusPin = usePinFocus(list, pins);
  // A task added while Home is open can land below the fold; only the list scrolls to it, once.
  const newest = library.addedTasks[0];
  const shownNewest = useRef(newest);
  useLayoutEffect(() => {
    const box = list.current;
    const row = newest !== shownNewest.current && box?.querySelector(`[data-task-key="${CSS.escape(newest ?? "")}"]`);
    if (!box || !row) return;
    shownNewest.current = newest;
    box.scrollTop += Math.max(0, row.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom);
  });
  const widget = useContext(WidgetContext);
  // The parts of a row the owner left on in the widget's menu.
  const off = widget?.off ?? [], show = (part: string) => !off.includes(part);
  const controller = library.homeTaskEntry;
  const entry = useSyncExternalStore(controller.subscribe, controller.getState);
  const entryInput = useRef<HTMLInputElement>(null);
  const headerAddBtn = useRef<HTMLButtonElement>(null);
  const emptyAddBtn = useRef<HTMLButtonElement>(null);
  const focusInput = useRef(false);
  const returnFocus = useRef<EntryTrigger | null>(null);
  const entryId = useId();
  const errorId = useId();

  const entryVisible = entry.open;
  useLayoutEffect(() => {
    if (entryVisible && focusInput.current) {
      focusInput.current = false;
      entryInput.current?.focus({ preventScroll: true });
    }
    if (!entryVisible && returnFocus.current) {
      const target = returnFocus.current;
      returnFocus.current = null;
      const button = target === "empty" && emptyAddBtn.current ? emptyAddBtn.current : headerAddBtn.current;
      button?.focus({ preventScroll: true });
    }
  }, [entryVisible]);

  function openEntry(trigger: EntryTrigger) {
    returnFocus.current = null;
    if (entryVisible) {
      entryInput.current?.focus({ preventScroll: true });
      return;
    }
    focusInput.current = true;
    controller.openFrom(trigger);
  }

  function closeEntry() {
    focusInput.current = false;
    const trigger = controller.close() ?? null;
    returnFocus.current = trigger ?? "header";
  }

  function submitEntry() {
    const submitted = controller.submit({
      widgetScope: scope,
      libraryScope: library.scope,
    });
    if (submitted) entryInput.current?.focus({ preventScroll: true });
  }

  function openDetails() {
    focusInput.current = false;
    returnFocus.current = null;
    const draftTitle = entry.value.trim().slice(0, MAX_TASK_TITLE);
    controller.close();
    create(draftTitle);
  }

  function handleEntryKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      closeEntry();
    }
  }

  const inScope = (task: Task) => scope === "All" || library.taskScope(task) === scope;
  const all = library.tasks.items.filter(inScope);
  const view = homeTasks({ tasks: all, today, pinRank: task => library.taskPinned(task) ? pins.indexOf(library.taskPinId(task)) : -1,
    addedRank: task => library.addedTasks.indexOf(library.taskPinId(task)) });
  const overdue = view.overdue.length;
  const sunday = addDays(weekStart(today), 6);
  const week = all.filter(task => !task.done && task.due && task.due <= sunday).length;
  const now = clock(new Date());
  function when(task: Task) {
    if (task.due === today) return task.time || "Today";
    if (task.due < today) return task.due === addDays(today, -1) ? "Yesterday" : shortDay(task.due);
    // A task to come says its day, and its time when it has one. Beyond this week the month is named too.
    const day = task.due === addDays(today, 1) ? "Tomorrow" : task.due <= addDays(today, 6) ? shortDay(task.due) : new Date(task.due + "T12:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });
    return task.time ? day + " · " + task.time : day;
  }
  const group = (name: string, rows: Task[], empty?: string) => (rows.length > 0 || empty) && <div role="group" aria-label={name}>
    <div className="jv-ghead"><span>{name}</span>{rows.length > 0 && <span className="jv-count">{rows.length}</span>}</div>
    {rows.length ? rows.map(row) : <p className="jv-task jv-task--none">{empty}</p>}</div>;
  const row = (task: Task) => <div className="jv-task" key={task.id} data-done={task.done} data-task-key={library.taskPinId(task)}>
    {show("priority") && <span className={"jv-prio" + (task.priority === "High" ? " is-high" : task.priority === "Medium" ? " is-medium" : "")} title={task.priority + " priority"} />}
    <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={(task.done ? "Reopen " : "Complete ") + task.title} onClick={event => tick(event.currentTarget, !task.done, () => { void library.toggleTask(task.id); })}><Check size={12} weight="bold" aria-hidden="true" /></button>
    <button type="button" className="jv-task__title jv-grow jv-trunc jv-link" onClick={() => inspect(task.id)}>{task.title}</button>
    {show("list") && <span className="jv-chip">{library.taskScope(task)}</span>}
    {show("due") && !!task.due && <span className={"jv-task__meta" + (!task.done && (task.due < today || task.due === today && !!task.time && task.time < now) ? " is-late" : "")}>{when(task)}{!task.done && task.due < today && <span className="jv-sr"> overdue</span>}</span>}
    <PinTaskButton library={library} task={task} onPin={focusPin} />
  </div>;
  const scoped = scope === "All" ? "" : scope.toLowerCase() + " ";
  const ahead = view.pinned.length + view.upcoming.length + view.undated.length + view.more;
  const any = overdue + view.today.length + view.done.length + ahead > 0;
  return <Widget flush sub="open" count={view.open} busy={library.loading && any}
    fresh={library.remote && !library.connected ? <Fresh state="stale">Offline copy</Fresh> : library.tasksError && any ? <Fresh state="stale">Not updated</Fresh> : undefined}
    controls={<><div className="jv-seg" role="group" aria-label="Task scope" data-control="choice">{(["All", "Work", "Personal"] as const).map(s =>
      <button type="button" key={s} aria-pressed={s === scope} onClick={() => setScope(s)}>{s}</button>)}</div>
      <button ref={headerAddBtn} type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New task" aria-expanded={entryVisible} aria-controls={entryVisible ? entryId : undefined} data-tip={scope === "All" ? "New task" : "New " + scope.toLowerCase() + " task"} onClick={() => openEntry("header")}><Plus size={15} aria-hidden="true" /></button></>}
    footer={<>{overdue > 0 && <span>{overdue} overdue</span>}<span className="jv-grow" /><span>{week} open this week</span></>}>
    {entryVisible && (
      <div id={entryId} className="jv-task-add" data-inline-entry="true" onKeyDown={handleEntryKeyDown}>
        <form className="jv-task-add__row" aria-label="Add a task" onSubmit={event => { event.preventDefault(); submitEntry(); }}>
          <label className={"jv-field jv-grow" + (entry.error ? " is-invalid" : "")}>
            <Plus size={14} aria-hidden="true" />
            <input
              ref={entryInput}
              type="text"
              placeholder={homeTaskPlaceholder(scope)}
              aria-label="New task title"
              aria-invalid={entry.error ? true : undefined}
              aria-describedby={entry.error ? errorId : undefined}
              maxLength={MAX_TASK_TITLE}
              value={entry.value}
              onChange={event => controller.setValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  if (!event.repeat) submitEntry();
                }
              }}
            />
          </label>
          <button type="submit" className="jv-btn jv-btn--primary jv-btn--sm jv-task-add__submit" aria-label="Add task" disabled={!entry.value.trim()}>
            <Plus size={13} weight="bold" aria-hidden="true" />
            <span className="jv-task-add__label">Add</span>
          </button>
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New task with details" title="More details" onClick={openDetails}>
            <SlidersHorizontal size={14} aria-hidden="true" />
          </button>
          <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close new task" title="Close (Esc)" onClick={closeEntry}>
            <X size={14} aria-hidden="true" />
          </button>
        </form>
        {entry.pendingCount > 0 && (
          <p className="jv-task-add__status" role="status" aria-live="polite">
            {entry.pendingCount === 1 ? "Adding task…" : `Adding ${entry.pendingCount} tasks…`}
          </p>
        )}
        {entry.error && (
          <p id={errorId} className="jv-task-add__error" role="alert">
            {entry.error}
          </p>
        )}
        {entry.failed.map(item => (
          <div key={item.id} className="jv-task-add__failed" role="alert">
            <span className="jv-task-add__failed-text">
              <strong>{item.title}</strong>: {item.error}
            </span>
            <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => {
              controller.retryFailed(item.id);
              entryInput.current?.focus({ preventScroll: true });
            }}>Retry</button>
            <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={"Dismiss failed task " + item.title} onClick={() => controller.dismissFailed(item.id)}>
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
    )}
    {/* Due work first, then the pins, then the rest under its own heading, so an empty day still shows what is open. */}
    {any ? <div ref={list} className="jv-scroll jv-tasks">
        {group("Overdue", view.overdue)}
        {group("Today", [...view.today, ...view.done], ahead ? "No " + scoped + "tasks due today" : undefined)}
        {group("Pinned", view.pinned)}
        {group("Upcoming", view.upcoming)}
        {group("No date", view.undated)}
        {view.more > 0 && <p className="jv-task jv-task--none"><button type="button" className="jv-link" onClick={openAll}>{view.more} more in Tasks</button></p>}
      </div>
      : library.loading ? <Loading rows={4} />
      : library.tasksError ? <Failed what="tasks" error={library.tasksError} retry={library.refresh} />
      : <Empty icon={<CheckCircle size={24} aria-hidden="true" />} title={"No open " + scoped + "tasks"} action={!entryVisible && <button ref={emptyAddBtn} type="button" className="jv-btn jv-btn--sm" onClick={() => openEntry("empty")}><Plus size={14} aria-hidden="true" />New task</button>}>
        {scope === "All" ? "Tasks you add appear here." : "Tasks in " + scope + " appear here."}</Empty>}
  </Widget>;
}

type Recent = { notes: { path: string; title: string; folder: string; updatedAt?: string }[]; hasMore?: boolean };
const validRecent = (value: Recent) => Array.isArray(value?.notes);

export function NotesWidget({ account, library, today, inspect, create, openNotes }: {
  account: string | null; library: Library; today: string; inspect: (id: string) => void; create: () => void; openNotes: () => void;
}) {
  const local = library.notes.items;
  const preview = useCallback((): Recent => ({ notes: local.slice(0, 8).map(note => ({ path: note.id, title: note.title, folder: note.folder })) }), [local]);
  const read = useHomeRead<Recent>(account, "notes", { sort: "updated", limit: 8 }, preview, validRecent);
  // The last choice is kept per owner on this PC; another owner starts on Recent.
  const [choice, setChoice] = useState(() => ({ account, view: readNotesView(localStorage, account) }));
  let view = choice.view;
  if (choice.account !== account) { view = readNotesView(localStorage, account); setChoice({ account, view }); }
  function pick(next: NotesView) {
    setChoice({ account, view: next });
    writeNotesView(localStorage, account, next);
  }
  const pins = library.prefs.pinnedNotePaths, pinned = new Set(pins);
  const off = useContext(WidgetContext)?.off ?? [], show = (part: string) => !off.includes(part);
  function changed(at?: string) {
    if (!at) return "";
    const day = dayKey(new Date(at));
    return day === today ? clock(at) : day === addDays(today, -1) ? "Yesterday" : shortDay(day);
  }
  const recent = read.data?.notes ?? [];
  // The same pins and order as the Notes page, so an older pin outside the latest eight is listed too. The time is known only for notes in the latest read.
  const changedAt = new Map(recent.map(note => [note.path, note.updatedAt]));
  const pinnedRows = pinnedNotes(library.notes.rows, pins).map(note => ({ path: note.id, title: note.title, folder: note.folder, updatedAt: changedAt.get(note.id) }));
  const pinnedView = view === "pinned", notes = pinnedView ? pinnedRows : recent;
  // While the library is still reading, a pin may point at a note that has not arrived yet.
  const readingPins = library.loading && pinnedRows.length < pins.length;
  const count = (n: number) => n + (n === 1 ? " note" : " notes");
  return <Widget flush busy={pinnedView ? library.loading && pinnedRows.length > 0 : read.loading && !!read.data}
    fresh={pinnedView ? library.remote && !library.connected ? <Fresh state="stale">Offline copy</Fresh> : undefined : read.error && read.data ? <Fresh state="stale">Not updated</Fresh> : undefined}
    controls={<><div className="jv-seg" role="group" aria-label="Notes to list" data-control="choice">{(["recent", "pinned"] as const).map(item =>
      <button type="button" key={item} aria-pressed={item === view} onClick={() => pick(item)}>{item === "recent" ? "Recent" : "Pinned"}</button>)}</div>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New note" data-tip="New note" onClick={create}><Plus size={15} aria-hidden="true" /></button></>}
    footer={<><span role="status" className="jv-notes-status">{pinnedView ? readingPins ? "Reading pins…" : pinnedRows.length + " pinned" : read.data ? <>{read.data.hasMore ? "Latest " + count(recent.length) : count(recent.length)}<span className="jv-notes-order"> by last change</span></> : "By last change"}</span><span className="jv-grow" /><button type="button" className="jv-link" onClick={openNotes}>All notes</button></>}>
    {pinnedView && !pinnedRows.length ? library.error && !library.notes.rows.length ? <Failed what="pinned notes" error={library.error} retry={library.refresh} /> : readingPins || library.loading && !library.notes.rows.length ? <Loading rows={4} />
      : <Empty icon={<PushPin size={24} aria-hidden="true" />} title={library.notes.rows.length ? "No pinned notes" : "No notes yet"} action={library.notes.rows.length
        ? <button type="button" className="jv-btn jv-btn--sm" onClick={() => pick("recent")}>Show recent</button>
        : <button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New note</button>}>
        {library.notes.rows.length ? "Pin a note in Notes and it stays here, even when it is no longer among the latest." : "Notes you write appear here; pin the ones you want to keep close."}</Empty>
      : !pinnedView && read.error && !read.data ? <Failed what="notes" error={read.error} retry={read.refresh} /> : !pinnedView && !read.data ? <Loading rows={4} />
      : notes.length ? <div className="jv-scroll">{notes.map(note => {
        const body = local.find(item => item.id === note.path)?.body.replace(/^---[\s\S]*?---\s*/, "").replace(/[#*_>`\[\]]/g, "").replace(/\s+/g, " ").trim();
        return <button type="button" className="jv-note" key={note.path} onClick={() => inspect(note.path)}>
          <span className="jv-note__top"><b className="jv-trunc">{note.title}</b>{show("changed") && note.updatedAt && <time dateTime={note.updatedAt}>{changed(note.updatedAt)}</time>}</span>
          {show("text") && body && <span className="jv-note__text jv-trunc">{body.slice(0, 120)}</span>}
          {show("folder") && <span className="jv-note__meta">{(pinned.has(note.path) || local.find(item => item.id === note.path)?.pinned) && <PushPin size={11} weight="fill" aria-label="Pinned" />}<span className="jv-trunc">{note.folder.replaceAll("/", " / ") || "Vault"}</span></span>}
        </button>; })}</div>
      : <Empty icon={<NotePencil size={24} aria-hidden="true" />} title="No notes yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New note</button>}>Notes you write or change appear here.</Empty>}
  </Widget>;
}
