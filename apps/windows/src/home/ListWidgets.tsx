import { useReflow } from "../design/useReflow";
import { tick } from "../design/motion";
import { useCallback, useContext } from "react";
import { Check, CheckCircle, NotePencil, Plus, PushPin } from "@phosphor-icons/react";
import { clock, Empty, Failed, Fresh, Loading, Widget, WidgetContext } from "../design/Widget";
import type { Library, Scope, Task } from "../library/useLibrary";
import { addDays, dayKey, weekStart } from "./home-data.mjs";
import { useHomeRead } from "./useHomeRead";

const shortDay = (day: string) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
// How many tasks that are not due yet the widget lists after today's: the next ones, soonest first.
const upcomingShown = 8;

export function TasksWidget({ library, today, scope, setScope, inspect, create }: {
  library: Library; today: string; scope: Scope; setScope: (scope: Scope) => void; inspect: (id: string) => void; create: () => void;
}) {
  const list = useReflow<HTMLDivElement>(library.tasks.items, ".jv-task");
  // The parts of a row the owner left on in the widget's menu.
  const off = useContext(WidgetContext)?.off ?? [], show = (part: string) => !off.includes(part);
  const inScope = (task: Task) => scope === "All" || library.taskScope(task) === scope;
  const all = library.tasks.items.filter(inScope);
  const due = all.filter(task => !task.done && task.due && task.due <= today).sort((a, b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  const done = all.filter(task => task.done && task.due === today);
  const late = due.filter(task => task.due < today), now_ = due.filter(task => task.due === today), overdue = late.length;
  const later = all.filter(task => !task.done && task.due > today).sort((a, b) => a.due.localeCompare(b.due) || (a.time || "99").localeCompare(b.time || "99"));
  const upcoming = later.slice(0, upcomingShown);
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
  const row = (task: Task) => <div className="jv-task" key={task.id} data-done={task.done}>
    {show("priority") && <span className={"jv-prio" + (task.priority === "High" ? " is-high" : task.priority === "Medium" ? " is-medium" : "")} title={task.priority + " priority"} />}
    <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={(task.done ? "Reopen " : "Complete ") + task.title} onClick={event => tick(event.currentTarget, !task.done, () => { void library.toggleTask(task.id); })}><Check size={12} weight="bold" aria-hidden="true" /></button>
    <button type="button" className="jv-task__title jv-grow jv-trunc jv-link" onClick={() => inspect(task.id)}>{task.title}</button>
    {show("list") && <span className="jv-chip">{library.taskScope(task)}</span>}
    {show("due") && <span className={"jv-task__meta" + (!task.done && (task.due < today || task.due === today && !!task.time && task.time < now) ? " is-late" : "")}>{when(task)}{!task.done && task.due < today && <span className="jv-sr"> overdue</span>}</span>}
  </div>;
  const scoped = scope === "All" ? "" : scope.toLowerCase() + " ";
  const any = due.length + done.length + upcoming.length > 0;
  return <Widget flush sub="due by today" count={due.length} busy={library.loading && any}
    fresh={library.remote && !library.connected ? <Fresh state="stale">Offline copy</Fresh> : undefined}
    controls={<><div className="jv-seg" role="group" aria-label="Scope">{(["All", "Work", "Personal"] as const).map(s =>
      <button type="button" key={s} aria-pressed={s === scope} onClick={() => setScope(s)}>{s}</button>)}</div>
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New task" data-tip={scope === "All" ? "New task" : "New " + scope.toLowerCase() + " task"} onClick={create}><Plus size={15} aria-hidden="true" /></button></>}
    footer={<>{overdue > 0 && <span>{overdue} overdue</span>}<span className="jv-grow" /><span>{week} open this week</span></>}>
    {/* Today first, then what comes next under its own heading, so an empty day still shows the tasks ahead. */}
    {due.length || done.length || upcoming.length ? <div ref={list} className="jv-scroll jv-tasks">
        {group("Overdue", late)}
        {group("Today", [...now_, ...done], upcoming.length ? "No " + scoped + "tasks due today" : undefined)}
        {group("Upcoming", upcoming)}
        {later.length > upcoming.length && <p className="jv-task jv-task--none">{later.length - upcoming.length} more later</p>}
      </div>
      : library.loading ? <Loading rows={4} />
      : <Empty icon={<CheckCircle size={24} aria-hidden="true" />} title={scope === "All" ? "No tasks with a date" : "No " + scoped + "tasks with a date"} action={<button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New task</button>}>
        {scope === "All" ? "Tasks with a date appear here: today's first, then the next ones." : "No " + scope.toLowerCase() + " tasks are due or coming up."}</Empty>}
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
  const pinned = new Set(library.prefs.pinnedNotePaths);
  const off = useContext(WidgetContext)?.off ?? [], show = (part: string) => !off.includes(part);
  function changed(at?: string) {
    if (!at) return "";
    const day = dayKey(new Date(at));
    return day === today ? clock(at) : day === addDays(today, -1) ? "Yesterday" : shortDay(day);
  }
  const notes = read.data?.notes ?? [];
  return <Widget flush sub="recent" busy={read.loading && !!read.data}
    fresh={read.error && read.data ? <Fresh state="stale">Not updated</Fresh> : undefined}
    controls={<button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New note" data-tip="New note" onClick={create}><Plus size={15} aria-hidden="true" /></button>}
    footer={<><span>By last change</span><span className="jv-grow" /><button type="button" className="jv-link" onClick={openNotes}>All notes</button></>}>
    {read.error && !read.data ? <Failed what="notes" error={read.error} retry={read.refresh} /> : !read.data ? <Loading rows={4} />
      : notes.length ? <div className="jv-scroll">{notes.map(note => {
        const body = local.find(item => item.id === note.path)?.body.replace(/^---[\s\S]*?---\s*/, "").replace(/[#*_>`\[\]]/g, "").replace(/\s+/g, " ").trim();
        return <button type="button" className="jv-note" key={note.path} onClick={() => inspect(note.path)}>
          <span className="jv-note__top"><b className="jv-trunc">{note.title}</b>{show("changed") && <time dateTime={note.updatedAt}>{changed(note.updatedAt)}</time>}</span>
          {show("text") && body && <span className="jv-note__text jv-trunc">{body.slice(0, 120)}</span>}
          {show("folder") && <span className="jv-note__meta">{(pinned.has(note.path) || local.find(item => item.id === note.path)?.pinned) && <PushPin size={11} weight="fill" aria-label="Pinned" />}<span className="jv-trunc">{note.folder.replaceAll("/", " / ") || "Vault"}</span></span>}
        </button>; })}</div>
      : <Empty icon={<NotePencil size={24} aria-hidden="true" />} title="No notes yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New note</button>}>Notes you write or change appear here.</Empty>}
  </Widget>;
}
