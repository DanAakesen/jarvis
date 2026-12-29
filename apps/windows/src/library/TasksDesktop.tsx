import { useReflow } from "../design/useReflow";
import { usePageState, usePageTopic } from "../design/PageMemory";
import { Roll } from "../design/Roll";
import { tick } from "../design/motion";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { DateInput, TimeInput } from "../design/DateInput";
import { ArrowLeft, ArrowUpRight, Briefcase, House, CalendarBlank, Flag, Bell, Check, CheckCircle, FileText, MagnifyingGlass, PencilSimple, Plus, PushPin, X } from "@phosphor-icons/react";
import { formatDate, localDate, type Library, type Scope, type Task } from "./useLibrary";
import { DeleteRecord, ListState, MoveButtons, PinTaskButton, Seg, useChange, usePinFocus, VaultFresh, type RecordPane } from "./DesktopParts";
import { weekStrip } from "./task-week.mjs";
import { doneShown, groupNames, groupOf, taskList } from "./task-list.mjs";
import { useControl, useControlPart, useVisibleKeys, type ControlItem } from "../control/useWorkspaceControl";
import { useGuidedView } from "../control/useGuidedView";
import { resolveTasksGuide } from "../control/guided-data-views.mjs";
import "../design/library.css";
import { GroceryList } from "./GroceryList";
import { showsGroceries, type Groceries } from "./useGroceries";

export { groupNames, groupOf };

export function dueText(task: Task, today: string) {
  if (!task.due) return "No date";
  if (task.due === today) return task.time || "Today";
  const day = task.due === localDate(-1) ? "Yesterday" : task.due === localDate(1) ? "Tomorrow" : formatDate(task.due);
  return task.time ? day + " · " + task.time : day;
}
// Keep vault markup intact for editing. Rows show only the readable label of a wiki-link.
const name = (task: Task) => task.title.replace(/\[\[([^|\]]+)(?:\|([^\]]+))?\]\]/g, (_, path, label) => label || path.split("/").at(-1))
  .replace(/\*\*|__|`/g, "");
function TaskScope({ value }: { value: string }) {
  const Icon = value === "Work" ? Briefcase : House;
  return <span className="jv-task-scope" data-scope={value}><Icon weight="duotone" size={14} aria-hidden="true" />{value}</span>;
}
function Priority({ task }: { task: Task }) {
  if (task.priority === "Normal") return null;
  return <Flag size={13} weight="fill" className={task.priority === "High" ? "is-critical" : "is-caution"} aria-label={task.priority + " priority"} />;
}
/** What stands beside the list while no task is open: the next task to do, large, and the few after it. */
function NextUp({ rows, today, scope, open, toggle, source, listOf }: { rows: Task[]; today: string; scope: Scope; open: (id: string) => void; toggle: (id: string) => void; source: (noteId: string) => string; listOf: (task: Task) => string }) {
  const ranks: Record<string, number> = { High: 0, Medium: 1, Normal: 2 };
  const queue = rows.filter(task => !task.done).sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || (a.time || "99").localeCompare(b.time || "99") || (ranks[a.priority] ?? 2) - (ranks[b.priority] ?? 2));
  const first = queue[0], late = (task: Task) => !!task.due && task.due < today;
  if (!first) return <section className="jv-panel jv-lib-detail jv-next" aria-label="Next task"><div className="jv-empty jv-next__clear"><CheckCircle weight="fill" aria-hidden="true" /><strong>All clear</strong>
    <span>{rows.length ? "Every task here is done." : "No tasks here yet. Add one under the list."}</span></div></section>;
  return <section className="jv-panel jv-lib-detail jv-next" aria-label="Next task">
    <header className="jv-panel__head"><h3>Next up</h3><span className="jv-sub">{queue.length} open{scope === "All" ? "" : " in " + scope}</span></header>
    <div className="jv-panel__body jv-panel__body--flush jv-scroll">
      <div className="jv-task jv-next__first">
        <button type="button" className="jv-check" role="checkbox" aria-checked={false} aria-label={"Complete task: " + first.title} onClick={event => tick(event.currentTarget, true, () => toggle(first.id))}><Check weight="bold" aria-hidden="true" /></button>
        <button type="button" className="jv-next__open" aria-label={"Open task: " + first.title} onClick={() => open(first.id)}>
          <span className="jv-task__title">{name(first)}</span>
          <span className="jv-next__meta"><span className={"jv-task__meta" + (late(first) ? " is-late" : "")}>{late(first) ? "Overdue · " : ""}{dueText(first, today)}</span><TaskScope value={listOf(first)} />
            {first.priority !== "Normal" && <span className="jv-chip">{first.priority} priority</span>}<span className="jv-task__src jv-trunc"><FileText aria-hidden="true" />{source(first.noteId)}</span></span>
        </button>
      </div>
      {queue.length > 1 && <div role="group" aria-label="After that"><div className="jv-ghead"><span>After that</span></div>
        {queue.slice(1, 6).map(task => <div className="jv-task" key={task.id}>
          <button type="button" className="jv-check" role="checkbox" aria-checked={false} aria-label={"Complete task: " + task.title} onClick={event => tick(event.currentTarget, true, () => toggle(task.id))}><Check weight="bold" aria-hidden="true" /></button>
          <button type="button" className="jv-task__open" aria-label={"Open task: " + task.title} onClick={() => open(task.id)}>
            <Priority task={task} /><span className="jv-task__title jv-trunc">{name(task)}</span><span className="jv-grow" /><TaskScope value={listOf(task)} /><span className={"jv-task__meta" + (late(task) ? " is-late" : "")}>{dueText(task, today)}</span></button>
        </div>)}
        {queue.length > 6 && <p className="jv-lib-note">{queue.length - 6} more in the list.</p>}</div>}
    </div>
    <footer className="jv-panel__foot"><span>Select a task to see and change its fields here.</span></footer>
  </section>;
}
const dayLabel = (date: string) => new Date(date + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric" });

export function TaskDetail({ library, task, existing, showSource, pane }: { library: Library; task: Task; existing: boolean; showSource: (id: string) => void; pane?: RecordPane }) {
  const { tasks, notes } = library;
  const { anchor } = tasks;
  const title = useRef<HTMLInputElement>(null);
  const titleBeforeTyping = useRef(task.title);
  const ids = useId();
  // A new task starts in its title; an existing one leaves the focus in the list, so the arrow keys keep working there.
  useLayoutEffect(() => { if (!existing) title.current?.focus({ preventScroll: true }); }, [existing, task.id]);
  const sourceName = notes.items.find(note => note.id === task.noteId)?.title ?? "Vault";
  const stale = existing && library.remote && !tasks.items.some(item => item.id === task.id && item.version === anchor?.version);
  const changed = existing && library.remote && JSON.stringify(task) !== JSON.stringify(anchor);
  const pinned = library.taskPinned(task);
  const timed = task.priority === "High" && !!task.due && !!task.time;
  function submit() {
    if (!existing) {
      if (!task.title.trim()) return;
      if (library.scope !== "All") library.setScope(library.taskScope(task));
      tasks.create();
    } else if (changed) library.saveTask();
  }
  // A task that is not saved yet is dropped when it is closed; in the pane a saved one stays open on its page.
  const close = !existing ? tasks.discard : pane?.close ?? tasks.close;
  return <form className="jv-panel jv-lib-detail jv-task-detail" aria-label={existing ? task.title || "Task" : "New task"} inert={library.saving || undefined}
    onSubmit={event => { event.preventDefault(); submit(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey || event.target === title.current)) { event.preventDefault(); submit(); }
      else if (existing && event.key === "Escape" && (event.target === title.current || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault(); event.stopPropagation();
        if (changed) library.saveTask(); else { tasks.finishTitle(titleBeforeTyping.current); tasks.close(); }
      }
    }}>
    <header className="jv-panel__head">
      {pane?.back && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={pane.back.label} title={pane.back.label} onClick={pane.back.go}><ArrowLeft size={14} aria-hidden="true" /></button>}
      <h3>{existing ? "Task" : "New task"}</h3>
      {existing && <TaskScope value={library.taskScope(task)} />}
      <span className="jv-grow" />
      {existing && !task.done && <button type="button" className={"jv-icon-btn jv-icon-btn--sm" + (pinned ? " is-on" : "")} title={pinned ? "Unpin task" : "Pin task"} aria-pressed={pinned} aria-label={pinned ? "Unpin task" : "Pin task"} onClick={() => library.pinTask(task)}>
        <PushPin size={13} weight={pinned ? "fill" : "regular"} aria-hidden="true" /></button>}
      {existing && <button type="button" className="jv-btn jv-btn--sm" aria-label={task.done ? "Reopen task" : "Complete task"}
        disabled={stale || changed} title={stale ? "Reopen the updated task" : changed ? "Save your edits first" : undefined}
        onClick={() => library.toggleTask(task.id)}>
        <Check size={13} weight="bold" aria-hidden="true" /><span>{task.done ? "Reopen" : "Complete"}</span></button>}
      {existing && <DeleteRecord kind="task" title={task.title} library={library} />}
      {pane && existing && <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label={pane.open.label} title={pane.open.label} onClick={pane.open.go}><ArrowUpRight size={14} aria-hidden="true" /></button>}
      <button type="button" className="jv-icon-btn jv-icon-btn--sm" aria-label="Close task" title="Close task" onClick={close}><X size={14} aria-hidden="true" /></button>
    </header>
    <div className="jv-panel__body jv-scroll">
      {stale && <div className="jv-lib-conflict" role="alert"><p>The original task changed or was removed.</p>
        <button type="button" className="jv-btn jv-btn--sm" onClick={library.copyTask}>Keep as a new task</button></div>}
      <label className="jv-task-name">
        <input ref={title} className="jv-titlein record-name" aria-label="Task title" value={task.title} required maxLength={400} placeholder="What needs doing?"
        onChange={event => tasks.change({ ...task, title: event.target.value })}
        onFocus={event => { titleBeforeTyping.current = event.currentTarget.value; }}
        onBlur={() => tasks.finishTitle(titleBeforeTyping.current)} />
        {task.title && <span aria-hidden="true">{name(task)}</span>}
      </label>
      <div className="jv-form">
        {library.remote ? <>
          <span className="jv-form__label">Scope</span>
          <Seg label="Scope" value={task.scope ?? "Personal"} options={["Personal", "Work"]} onChange={scope => tasks.change({ ...task, scope })} />
          {existing && <><span className="jv-form__label">Source note</span>
            <button type="button" className="jv-link jv-task-source" aria-label="Open source note" title={sourceName} onClick={() => showSource(task.noteId)}>
              <FileText size={14} /><span className="jv-trunc">{sourceName}</span><ArrowUpRight size={13} /></button></>}
        </> : <>
          <label className="jv-form__label" htmlFor={ids + "source"}>Source note</label>
          <div className="jv-row"><select id={ids + "source"} className="jv-select" value={task.noteId} onChange={event => tasks.change({ ...task, noteId: event.target.value })}>
            {notes.items.map(note => <option key={note.id} value={note.id}>{note.title}</option>)}</select>
            {existing && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => showSource(task.noteId)}>Open source note</button>}</div>
        </>}
        <span className="jv-form__label">Due date</span>
        <div className="jv-row">
          <span className="jv-field jv-lib-date"><DateInput aria-label="Due date" value={task.due}
            onChange={due => tasks.change({ ...task, due, time: due ? task.time : "" })} /></span>
          <span className="jv-field jv-lib-time" title={task.due ? undefined : "Choose a due date first"}><TimeInput aria-label="Time" value={task.time} disabled={!task.due}
            onChange={time => tasks.change({ ...task, time })} /></span>
        </div>
        <span className="jv-form__label">Priority</span>
        <Seg label="Priority" value={task.priority} options={["Normal", "Medium", "High"]} onChange={priority => tasks.change({ ...task, priority })} />
        {timed && <><span className="jv-form__label">Reminder</span>
          <Seg label="Reminder" value={task.remindAtDue ? "due" : "early"} options={[["early", "1 hour before"], ["due", "At the due time"]]} onChange={value => tasks.change({ ...task, remindAtDue: value === "due" })} /></>}
        {!timed && (task.remindAtDue || task.priority === "High") && <small className="jv-form__wide" role="status">{task.remindAtDue
          ? "Saving without a date, time and high priority removes the due-time reminder."
          : "Add a date and time for a reminder."}</small>}
        <label className="jv-form__label jv-form__top" htmlFor={ids + "notes"}>Task notes</label>
        <textarea id={ids + "notes"} className="jv-area" maxLength={2000} value={task.notes ?? ""} readOnly={anchor?.notes === "[redacted]"}
          onChange={event => tasks.change({ ...task, notes: event.target.value })} />
      </div>
    </div>
    <footer className="jv-panel__foot">
      {changed || !existing ? <span className="jv-status jv-status--caution"><PencilSimple aria-hidden="true" />{existing ? "Unsaved changes" : "Not saved yet"}</span>
        : !library.remote && <span>Sample data: edits apply at once</span>}
      {task.timeZone && <span className="jv-trunc">{task.timeZone}</span>}
      <span className="jv-grow" />
      {existing ? <>
        {tasks.edits.has(task.id) && <button type="button" className="jv-btn jv-btn--sm" onClick={() => { tasks.discard(); library.refresh(); }}>Discard changes</button>}
        {library.remote && <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!changed || library.saving}>{library.saving ? "Saving…" : "Save changes"}</button>}
      </> : <>
        <button type="button" className="jv-btn jv-btn--sm" onClick={tasks.discard}>Cancel</button>
        <button type="submit" className="jv-btn jv-btn--sm jv-btn--primary" disabled={library.saving || !task.title.trim()}>Save</button>
      </>}
    </footer>
  </form>;
}

export function TasksDesktop({ library, groceries, showSource }: { library: Library; groceries: Groceries; showSource: (id: string) => void }) {
  const { tasks, notes, scope, setScope, taskScope, toggleTask } = library;
  const { anchor, draft, query } = tasks;
  const list = useReflow<HTMLElement>(tasks.items, ".jv-task");
  const today = localDate();
  const [day, setDay] = usePageState("day", "");
  const grocery = useSyncExternalStore(groceries.subscribe, groceries.snapshot);
  const onGroceries = showsGroceries(grocery, draft?.id);
  usePageTopic(onGroceries ? "Groceries" : [scope, day, draft?.title].filter(Boolean).join(" · "));
  const [allDone, setAllDone] = usePageState("done", false);
  const [ordering, setOrdering] = useState(false);
  const [adding, setAdding] = useState("");
  const order = useChange();
  const sourceName = (id: string) => notes.items.find(note => note.id === id)?.title ?? "Vault";

  // The add field saves through the same path as the detail pane: the new draft is created first, then saved once it is the open one.
  const quick = useRef("");
  useEffect(() => {
    if (!quick.current || !draft || anchor || draft.title !== quick.current) return;
    quick.current = "";
    tasks.create();
  });
  function add() {
    const title = adding.trim().slice(0, 400);
    quick.current = title;
    library.suggestTask(title, /^\d{4}-/.test(day) ? day : null, scope);
    setAdding("");
  }

  const pins = library.prefs.pinnedTaskIds;
  const { needle, matching, active, filtered, groups, matchesDay } = taskList({ rows: tasks.rows, scope, scopeOf: taskScope, sourceName, query, day, today,
    sort: library.prefs.taskSort, pinned: library.taskPinned, pinRank: task => pins.indexOf(library.taskPinId(task)), allDone });
  const open = active.length;
  const tiles = [...weekStrip(matching, today), { key: "undated", date: "", today: false, count: active.filter(t => !t.due).length, foot: "" }];
  function reorder(visible: string[]) {
    // Pinned tasks hidden by the scope or the search keep their place; only the shown ones trade places.
    const shown = new Set(visible);
    let next = 0;
    void order.perform(() => library.preference({ op: "orderTasks", ids: pins.map(id => shown.has(id) ? visible[next++] : id) }));
  }
  const pending = [...tasks.edits.values()].filter(edit => edit.draft.id !== draft?.id);
  const chosen = tiles.find(tile => tile.key === day);
  const chosenName = !chosen ? "" : chosen.key === "undated" ? "without a date" : chosen.key === "overdue" ? "overdue" : "due " + (chosen.today ? "today" : dayLabel(chosen.date));
  const openEdit = (id: string) => { setScope("All"); tasks.setQuery(""); setDay(""); tasks.open(id); };

  // Voice and Chat can point at what is on screen: the scope choices, then the rows in the order drawn and in sight.
  const scroller = useRef<HTMLDivElement>(null);
  const focusPin = usePinFocus(scroller, pins);
  const opened = (id: string) => (state: { surface: string; parts: Record<string, any> }) => state.surface === "tasks" && state.parts.tasks?.selected === id;
  const rows: ControlItem[] = [
    ...pending.map(edit => ({ key: "task-edit:" + edit.draft.id, label: "Unsaved task · " + (edit.draft.title || "Untitled task"), action: "open" as const, run: () => openEdit(edit.draft.id), check: opened(edit.draft.id) })),
    ...groups.flatMap(group => group.shown.map(task => ({ key: "task:" + task.id, label: group.name + " · " + name(task), action: "open" as const, run: () => tasks.open(task.id), check: opened(task.id) }))),
  ];
  const visible = useVisibleKeys(scroller, onGroceries ? "" : rows.map(row => row.key).join("\n"));
  useControlPart(useControl(), "tasks", onGroceries ? [] : [
    ...(["All", "Work", "Personal"] as Scope[]).map(value => ({ key: "scope:" + value, label: "Task scope · " + value + (value === scope ? " (shown)" : ""), action: "select" as const,
      run: () => setScope(value), check: (state: { parts: Record<string, any> }) => state.parts.tasks?.scope === value })),
    ...rows.filter(row => visible.has(row.key)),
  ], { scope, selected: draft?.id ?? null });
  useGuidedView("tasks", request => {
    // A task view asked for while Groceries is open switches back first, then resolves on the next look.
    if (onGroceries) { groceries.show("tasks"); return null; }
    return resolveTasksGuide(request, {
      signedOut: library.remote && !library.account,
      loading: library.loading,
      error: !!library.error && tasks.rows.length === 0,
      scope,
      day,
      query,
      today: localDate(),
      groups,
      filteredCount: filtered.length,
      listElement: list.current,
      groupElement: groupName => Array.from(scroller.current?.querySelectorAll<HTMLElement>('[role="group"]') ?? []).find(el => el.getAttribute("aria-label") === groupName) ?? null,
    }, {
      setScope,
      setDay,
      clearQuery: () => tasks.setQuery(""),
    });
  });
  const viewSwitch = <Seg label="Tasks view" control value={onGroceries ? "Groceries" : "Tasks"} options={["Tasks", "Groceries"]}
    onChange={value => groceries.show(value === "Groceries" ? "groceries" : "tasks", draft?.id ?? null)} />;

  function row(task: Task, pinnedIds?: string[]) {
    const selected = task.id === anchor?.id, late = !task.done && !!task.due && task.due < today;
    return <div className={"jv-task" + (selected ? " is-selected" : "")} key={task.id} data-done={task.done}>
      <button type="button" className="jv-check" role="checkbox" aria-checked={task.done} aria-label={`${task.done ? "Reopen" : "Complete"} task: ${task.title}`} onClick={event => tick(event.currentTarget, !task.done, () => { void toggleTask(task.id); })}>
        <Check weight="bold" aria-hidden="true" /></button>
      <button type="button" className="jv-task__open" data-record-id={task.id} data-control-key={"task:" + task.id} aria-current={selected || undefined} aria-label={`Open task: ${task.title}`} onClick={() => tasks.open(task.id)}>
        <span className="jv-task-summary">
          <span className="jv-row">
            <Priority task={task} />
            <span className="jv-task__title jv-trunc" title={name(task)}>{name(task)}</span>
          </span>
          <span className="jv-row"><TaskScope value={taskScope(task)} />
            <span className="jv-task__src jv-trunc" title={sourceName(task.noteId)}><span className="jv-trunc">{sourceName(task.noteId)}</span></span>
          </span>
        </span>
        {task.due && <span className={"jv-task__meta" + (late ? " is-late" : "")}>
          {task.priority === "High" && !!task.time && !task.done ? <Bell aria-label="Reminder set" /> : <CalendarBlank aria-hidden="true" />}
          {late && <span className="jv-sr">Overdue, </span>}{dueText(task, today)}
        </span>}
      </button>
      <PinTaskButton library={library} task={task} onPin={focusPin} />
      {pinnedIds && <MoveButtons name={task.title} ids={pinnedIds} index={pinnedIds.indexOf(library.taskPinId(task))} disabled={order.busy} onChange={reorder} />}
    </div>;
  }

  if (onGroceries) return <div className="jv jv-page jv-lib-page jv-tasks-page">
    <header className="jv-pagehead"><h1>Tasks</h1><span className="jv-grow" />{viewSwitch}</header>
    <div className="jv-lib-cols"><GroceryList groceries={groceries} /></div>
  </div>;

  return <div className="jv jv-page jv-lib-page jv-tasks-page">
    <header className="jv-pagehead"><h1>Tasks</h1>
      <VaultFresh library={library} />
      <span className="jv-sub">{open} open · {tiles[0].count} overdue</span>
      <span className="jv-grow" />
      {viewSwitch}
      <Seg label="Task scope" value={scope} options={["All", "Work", "Personal"] as Scope[]} onChange={setScope} />
      <Seg label="Sort tasks" value={library.prefs.taskSort} options={[["due", "Due"], ["priority", "Priority"]]} onChange={value => void order.perform(() => library.preference({ op: "taskSort", value }))} />
      <label className="jv-field jv-lib-search"><MagnifyingGlass size={14} aria-hidden="true" />
        <input type="search" placeholder="Search tasks" aria-label="Search tasks" value={query} onChange={event => tasks.setQuery(event.target.value)} /></label>
    </header>
    <section className="jv-panel jv-lib-strip" aria-label="Open tasks by due date">
      <div className="jv-agenda">{tiles.map(tile => {
        const due = active.filter(task => matchesDay(task, tile.key));
        const work = due.filter(task => taskScope(task) === "Work").length;
        const first = due.filter(t => t.time).sort((a, b) => a.time.localeCompare(b.time))[0] ?? due[0];
        const label = tile.key === "overdue" ? "Overdue" : tile.key === "undated" ? "No date" : tile.today ? "Today" : dayLabel(tile.date);
        const info = label + " · " + work + " work · " + (due.length - work) + " personal";
        return <button type="button" key={tile.key} aria-pressed={day === tile.key} data-day={tile.key} aria-label={info}
          className={"jv-wday" + (tile.today ? " is-now" : "") + (tile.count ? "" : " is-none") + (tile.key === "overdue" && tile.count ? " is-bad" : "")}
          title={(day === tile.key ? "Show every day" : info) + (first ? "\n" + due.slice(0, 5).map(name).join("\n") : "")}
          onClick={() => setDay(day === tile.key ? "" : tile.key)}>
          <span className="jv-wday__label">{label}{!!tile.count && <b><Roll>{tile.count}</Roll></b>}</span>
          <span className="jv-wday__load" aria-hidden="true" style={{ width: Math.min(100, due.length * 18) + "%" }}>
            {!!work && <i data-scope="Work" style={{ flexGrow: work }} />}
            {work < due.length && <i data-scope="Personal" style={{ flexGrow: due.length - work }} />}
          </span>
          <span className="jv-trunc">{first ? tile.key === "overdue" ? tile.foot : (first.time ? first.time + " " : "") + name(first) : "–"}</span>
        </button>;
      })}</div>
    </section>
    <div className={"jv-lib-cols" + (draft ? " has-detail" : "")}>
      <section ref={list} className="jv-panel jv-lib-list" aria-label="Tasks">
        <div ref={scroller} className="jv-panel__body jv-panel__body--flush jv-scroll">
          {chosen && <div className="jv-row jv-day-choice"><span>Open tasks {chosenName}</span><span className="jv-grow" />
            <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={() => setDay("")}>Show every day<X size={12}/></button></div>}
          {order.error && <p className="jv-lib-note" role="alert">{order.error}</p>}
          {!!pending.length && <><div className="jv-ghead"><span>Unsaved changes</span><span className="jv-count">{pending.length}</span></div>
            {pending.map(edit => <div className="jv-task" key={edit.draft.id}><PencilSimple className="jv-task__pin" aria-hidden="true" />
              <button type="button" className="jv-task__open" data-control-key={"task-edit:" + edit.draft.id} onClick={() => openEdit(edit.draft.id)}>
                <span className="jv-task__title jv-trunc">{edit.draft.title || "Untitled task"}</span><span className="jv-grow" /><span className="jv-task__meta">{edit.anchor ? "Edited" : "New"}</span></button></div>)}</>}
          {groups.map(({ name, rows, shown }) => {
            const pinnedGroup = name === "Pinned";
            const ids = pinnedGroup && ordering ? rows.map(task => library.taskPinId(task)) : undefined;
            return <div key={name} role="group" aria-label={name}>
              <div className="jv-ghead"><span>{name}</span><span className="jv-count">{rows.length}</span><span className="jv-grow" />
                {pinnedGroup && rows.length > 1 && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-pressed={ordering} onClick={() => setOrdering(!ordering)}>{ordering ? "Done" : "Pinned order"}</button>}
                {name === "Completed" && !needle && rows.length > doneShown && <button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" aria-expanded={allDone} onClick={() => setAllDone(!allDone)}>{allDone ? "Show fewer" : "Show all " + rows.length}</button>}
              </div>
              {shown.map(task => row(task, ids))}
            </div>;
          })}
          {!filtered.length && <ListState library={library}>
            <div className="jv-empty"><CheckCircle aria-hidden="true" /><strong>{needle ? "No matching tasks" : chosen ? "No tasks " + chosenName : "No tasks in this view"}</strong>
</div>
          </ListState>}
        </div>
        <form className="jv-panel__foot jv-lib-add" onSubmit={event => { event.preventDefault(); add(); }}>
          <label className="jv-field jv-grow"><Plus size={14} aria-hidden="true" />
            <input placeholder={"Add a task" + (/^\d{4}-/.test(day) && chosen ? " due " + (chosen.today ? "today" : dayLabel(chosen.date)) : "")} aria-label="New task title" maxLength={400} value={adding} onChange={event => setAdding(event.target.value)} /></label>
          <button type="submit" className="jv-btn jv-btn--primary" disabled={library.saving}><Plus size={14} weight="bold" aria-hidden="true" />New task</button>
        </form>
      </section>
      {draft ? <TaskDetail key={draft.id} library={library} task={draft} existing={!!anchor} showSource={showSource} />
        : <NextUp rows={filtered} today={today} scope={scope} open={id => tasks.open(id)} toggle={id => { void toggleTask(id); }} source={sourceName} listOf={taskScope} />}
    </div>
  </div>;
}
