import { useCallback } from "react";
import { Check, CheckCircle, NotePencil, Plus, PushPin } from "@phosphor-icons/react";
import { clock, Empty, Failed, Fresh, Loading, Widget } from "../design/Widget";
import type { Library, Scope, Task } from "../library/useLibrary";
import { addDays, dayKey, weekStart } from "./home-data.mjs";
import { useHomeRead } from "./useHomeRead";

const shortDay = (day: string) => new Date(day + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric" });

export function TasksWidget({ library, today, scope, setScope, inspect, create }: {
  library: Library; today: string; scope: Scope; setScope: (scope: Scope) => void; inspect: (id: string) => void; create: () => void;
}) {
  const inScope = (task: Task) => scope === "All" || library.taskScope(task) === scope;
  const all = library.tasks.items.filter(inScope);
  const due = all.filter(task => !task.done && task.due && task.due <= today).sort((a, b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  const done = all.filter(task => task.done && task.due === today);
  const overdue = due.filter(task => task.due < today).length;
  const sunday = addDays(weekStart(today), 6);
  const week = all.filter(task => !task.done && task.due && task.due <= sunday).length;
  const now = clock(new Date());
  function when(task: Task) {
    if (task.due === today) return task.time || "Today";
    return task.due === addDays(today, -1) ? "Yesterday" : shortDay(task.due);
  }
  const row = (task: Task) => <div className="jv-task" key={task.id} data-done={task.done}>
    <span className={"jv-prio" + (task.priority === "High" ? " is-high" : task.priority === "Medium" ? " is-medium" : "")} title={task.priority + " priority"} />
    <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={(task.done ? "Reopen " : "Complete ") + task.title} onClick={() => library.toggleTask(task.id)}><Check size={12} weight="bold" aria-hidden="true" /></button>
    <button type="button" className="jv-task__title jv-grow jv-trunc jv-link" onClick={() => inspect(task.id)}>{task.title}</button>
    <span className="jv-chip">{library.taskScope(task)}</span>
    <span className={"jv-task__meta" + (!task.done && (task.due < today || task.due === today && !!task.time && task.time < now) ? " is-late" : "")}>{when(task)}{!task.done && task.due < today && <span className="jv-sr"> overdue</span>}</span>
  </div>;
  return <Widget flush sub="due by today" count={due.length}
    fresh={library.remote && !library.connected ? <Fresh state="stale">Offline copy</Fresh> : undefined}
    controls={<div className="jv-seg" role="group" aria-label="Scope">{(["All", "Work", "Personal"] as const).map(s =>
      <button type="button" key={s} aria-pressed={s === scope} onClick={() => setScope(s)}>{s}</button>)}</div>}
    footer={<>{overdue > 0 && <span>{overdue} overdue</span>}<span className="jv-grow" /><span>{week} open this week</span></>}>
    {due.length || done.length ? <div className="jv-scroll">{due.map(row)}{done.map(row)}</div>
      : <Empty icon={<CheckCircle size={24} aria-hidden="true" />} title="Nothing due today" action={<button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New task</button>}>
        {scope === "All" ? "Tasks with a date up to today appear here." : "No " + scope.toLowerCase() + " tasks are due."}</Empty>}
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
  function changed(at?: string) {
    if (!at) return "";
    const day = dayKey(new Date(at));
    return day === today ? clock(at) : day === addDays(today, -1) ? "Yesterday" : shortDay(day);
  }
  const notes = read.data?.notes ?? [];
  return <Widget flush sub="recent"
    fresh={read.error && read.data ? <Fresh state="stale">Not updated</Fresh> : undefined}
    controls={<button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="New note" data-tip="New note" onClick={create}><Plus size={15} aria-hidden="true" /></button>}
    footer={<><span>By last change</span><span className="jv-grow" /><button type="button" className="jv-link" onClick={openNotes}>All notes</button></>}>
    {read.error && !read.data ? <Failed what="notes" error={read.error} retry={read.refresh} /> : !read.data ? <Loading />
      : notes.length ? <div className="jv-scroll">{notes.map(note => {
        const body = local.find(item => item.id === note.path)?.body.replace(/^---[\s\S]*?---\s*/, "").replace(/[#*_>`\[\]]/g, "").replace(/\s+/g, " ").trim();
        return <button type="button" className="jv-note" key={note.path} onClick={() => inspect(note.path)}>
          <span className="jv-note__top"><b className="jv-trunc">{note.title}</b><time dateTime={note.updatedAt}>{changed(note.updatedAt)}</time></span>
          {body && <span className="jv-note__text jv-trunc">{body.slice(0, 120)}</span>}
          <span className="jv-note__meta">{(pinned.has(note.path) || local.find(item => item.id === note.path)?.pinned) && <PushPin size={11} weight="fill" aria-label="Pinned" />}<span className="jv-trunc">{note.folder.replaceAll("/", " / ") || "Vault"}</span></span>
        </button>; })}</div>
      : <Empty icon={<NotePencil size={24} aria-hidden="true" />} title="No notes yet" action={<button type="button" className="jv-btn jv-btn--sm" onClick={create}><Plus size={14} aria-hidden="true" />New note</button>}>Notes you write or change appear here.</Empty>}
  </Widget>;
}
