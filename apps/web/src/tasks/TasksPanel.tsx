import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useJarvisActivity } from '../activity-context';
import { Loader } from '../Loader';
import { copenhagenDate } from '../health/period';
import { formatDateOnly, formatTimeOnly } from '../format/date-time';
import {
  addVaultTask, editVaultTask, loadVaultTasks, setVaultTaskDone, VaultTaskConflict, VaultTaskUnconfirmed, VaultTasksUnavailable, vaultTaskRecovery,
  type VaultTask, type VaultTaskRead, type VaultTaskWrite,
} from './tasks-data';
import { dropCreate, keepCreate, unsettledCreate, type UnsettledCreate } from './unsettled-creates';
import './TasksPanel.css';

type LoadState = 'loading' | 'loaded' | 'error';

/** A ticked task stays in the open list for a moment, with Undo, so a mistaken tick is never a loss. */
const lingerMs = 4000;
const leaveMs = 400;

const glyph = { 'aria-hidden': true as const, fill: 'none', stroke: 'currentColor', strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };

function dueLabel(task: VaultTask): string | null {
  if (!task.dueDate) return null;
  const date = formatDateOnly(task.dueDate, { timeZone: 'UTC' });
  const time = task.dueAt ? formatTimeOnly(task.dueAt) : task.dueTime;
  return time ? `${date}, ${time}` : date;
}

function failureMessage(error: unknown): string {
  if (error instanceof VaultTasksUnavailable) return vaultTaskRecovery(error.reason);
  if (error instanceof TypeError) return 'Jarvis could not reach the backend. Check your connection and try again.';
  return error instanceof Error ? error.message : 'Tasks could not be loaded. Try again.';
}

const sourceName = (path: string) => path.split('/').at(-1)?.replace(/\.md$/iu, '') || path;
const words = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** A repeating task's next occurrence takes its line; that task and every later one in the note move down one. */
function withNextOccurrence(items: VaultTask[], completed: VaultTask, write: VaultTaskWrite, next: VaultTask): VaultTask[] {
  return items.flatMap((item) => {
    if (item.path !== completed.path || item.line < completed.line) return [item];
    if (item.id !== completed.id) return [{ ...item, line: item.line + 1 }];
    // The successor's server id is the completed row's old one, so it gets its own key while both are listed.
    return [{ ...next, id: `next:${next.id}:${next.version}` }, { ...item, line: write.line, version: write.version }];
  });
}

/** A create whose outcome is unknown. Nothing names it in the vault, so the check can show a task like it but never
 * prove it was saved; and the title can read back differently from what was typed, so it can never prove it was not. */
interface UnconfirmedTask {
  attempt: number;
  text: string;
  scope: 'personal' | 'work';
  due: string;
  time: string;
  check: 'checking' | 'listed' | 'unknown';
}

function unconfirmedMessage({ text, check }: UnconfirmedTask): string {
  const lead = `Jarvis could not confirm that “${text}” was saved.`;
  switch (check) {
    case 'checking': return `${lead} Checking your vault…`;
    case 'listed': return `${lead} Your list has a task with the same title; check that it is the new one before adding it again.`;
    case 'unknown': return `${lead} It may be in your vault anyway, possibly written differently; check your list before adding it again.`;
  }
}

function sortByDue(left: VaultTask, right: VaultTask): number {
  return (left.dueDate ?? '').localeCompare(right.dueDate ?? '') ||
    (left.dueTime ?? '').localeCompare(right.dueTime ?? '') ||
    left.path.localeCompare(right.path) || left.line - right.line;
}

type Scope = 'all' | 'personal' | 'work';
const scopes: ReadonlyArray<{ id: Scope; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'personal', label: 'Personal' },
  { id: 'work', label: 'Work' },
];

/** Older task lists inherit their scope from the note folder or root heading. */
function isWork(task: VaultTask): boolean {
  if (task.scope) return task.scope === 'work';
  const root = task.path.split('/')[0] ?? '';
  if (/^work$/iu.test(root)) return true;
  if (/^personal$/iu.test(root)) return false;
  return /^\s*work\b/iu.test(task.heading ?? '');
}

type Phase = 'shown' | 'leaving';
interface EditDraft { text: string; date: string; time: string; priority: VaultTask['priority'] }
interface EditState {
  id: string | null;
  draft: EditDraft;
  saving: boolean;
  error: string;
  onStart: (task: VaultTask) => void;
  onChange: (patch: Partial<EditDraft>) => void;
  onSave: (task: VaultTask) => void;
  onCancel: () => void;
}
const priorityChoices: ReadonlyArray<{ id: VaultTask['priority']; label: string }> = [
  { id: 'normal', label: 'Normal' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];
interface RowActions {
  onToggle: (task: VaultTask, done: boolean) => void;
  onOpenNote: (path: string) => void;
  edit: EditState;
}
interface RowState { done: Map<string, boolean>; lingering: Map<string, Phase>; pending: ReadonlySet<string>; fresh: string | null }

function TaskRow({ task, done, phase, pending, fresh, showScope, onToggle, onOpenNote, edit }: RowActions & {
  task: VaultTask; done: boolean; phase: Phase | undefined; pending: boolean; fresh: boolean; showScope: boolean;
}) {
  const due = dueLabel(task);
  const row = useRef<HTMLLIElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const editing = edit.id === task.id;
  useEffect(() => { if (fresh) row.current?.scrollIntoView?.({ block: 'nearest' }); }, [fresh]);
  useEffect(() => {
    if (editing) {
      field.current?.focus();
      field.current?.select();
    } else if (wasEditing.current) {
      pencil.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);
  // The field grows with its words, so a long task is read and edited whole instead of scrolling through one line.
  const draftText = editing ? edit.draft.text : '';
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    if (element.scrollHeight > 0) element.style.height = `${element.scrollHeight}px`;
  }, [editing, draftText]);
  const editable = !done && !phase && task.text !== '[redacted]';
  if (editing) {
    const { draft } = edit;
    const priority = draft.priority === 'normal' ? undefined : draft.priority;
    return <li ref={row} className="tasks-panel-row" data-scope={isWork(task) ? 'work' : 'personal'} data-priority={priority} data-editing>
      <form className="tasks-panel-editor" onSubmit={(event) => { event.preventDefault(); edit.onSave(task); }}
        onKeyDown={(event) => {
          // Escape anywhere in the editor cancels only the edit, never the panel; an IME Escape belongs to the IME and cancels nothing.
          if (event.key !== 'Escape') return;
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          event.preventDefault();
          edit.onCancel();
        }}>
        <textarea ref={field} className="tasks-panel-edit-input" rows={3} value={draft.text} maxLength={200} autoComplete="off"
          aria-label="Task text" aria-invalid={edit.error ? true : undefined} disabled={edit.saving}
          onChange={(event) => edit.onChange({ text: event.target.value })}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter') { event.preventDefault(); edit.onSave(task); }
          }} />
        <div className="tasks-panel-when">
          <label className="tasks-panel-when-field">
            <span className="visually-hidden">Due date</span>
            <input type="date" value={draft.date} disabled={edit.saving} onChange={(event) => edit.onChange({ date: event.target.value })} />
            {draft.date && <button className="tasks-panel-icon" type="button" aria-label="Clear due date" disabled={edit.saving}
              onClick={() => edit.onChange({ date: '', time: '' })}>
              <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.8"><path d="m5.5 5.5 9 9m0-9-9 9" /></svg>
            </button>}
          </label>
          <label className="tasks-panel-when-field">
            <span className="visually-hidden">Due time</span>
            <input type="time" value={draft.time} disabled={edit.saving} onChange={(event) => edit.onChange({ time: event.target.value })} />
          </label>
        </div>
        <div className="tasks-panel-choice" role="group" aria-label="Priority">
          {priorityChoices.map(({ id: key, label }) => <button key={key} className="tasks-panel-toggle" type="button" disabled={edit.saving}
            aria-pressed={draft.priority === key} onClick={() => edit.onChange({ priority: key })}>{label}</button>)}
        </div>
        {edit.error && <p className="tasks-panel-edit-error" role="alert">{edit.error}</p>}
        <div className="tasks-panel-edit-actions">
          <button className="tasks-panel-icon" type="button" aria-label="Cancel editing" disabled={edit.saving} onClick={edit.onCancel}>
            <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.8"><path d="m5.5 5.5 9 9m0-9-9 9" /></svg>
          </button>
          <button className="tasks-panel-icon" type="submit" aria-label="Save task" disabled={edit.saving}>
            <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.8"><path d="m4.5 10.5 3.5 3.5 7.5-8" /></svg>
          </button>
        </div>
      </form>
    </li>;
  }
  return <li ref={row} className="tasks-panel-row" data-scope={isWork(task) ? 'work' : 'personal'} data-priority={task.priority === 'normal' ? undefined : task.priority} data-done={done || undefined} data-phase={phase} data-fresh={fresh || undefined}>
    <button className="tasks-panel-check" type="button" role="checkbox" aria-checked={done} aria-label={task.text} disabled={pending}
      onClick={() => onToggle(task, !done)}>
      <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.7">
        {done ? <><rect x="2.75" y="2.75" width="14.5" height="14.5" rx="3" /><path d="m6.5 10 2.2 2.2 4.8-5" /></>
          : <rect x="3" y="3" width="14" height="14" rx="3" />}
      </svg>
    </button>
    <div className="tasks-panel-task">
      <p>{task.text}</p>
      <div className="tasks-panel-meta">
        {due && <time className="tasks-panel-due" dateTime={task.dueAt ?? task.dueDate ?? undefined}>
          <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.6"><rect x="3" y="4.5" width="14" height="12.5" rx="3" /><path d="M3 8.5h14M7 2.75v3M13 2.75v3" /></svg>
          {due}
        </time>}
        <a href={`/notes?${new URLSearchParams({ note: task.path })}`} aria-label={`Open source note ${task.path}, line ${task.line}`}
          onClick={(event) => {
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onOpenNote(task.path);
          }}><span className="tasks-panel-dot" aria-hidden="true" />{showScope && <span className="tasks-panel-scope-cue">{isWork(task) ? 'Work' : 'Personal'} ·</span>}{sourceName(task.path)}</a>
      </div>
    </div>
    <div className="tasks-panel-side">
      {editable && <button ref={pencil} className="tasks-panel-icon" type="button" aria-label={`Edit task: ${task.text}`} disabled={pending || edit.id !== null}
        onClick={() => edit.onStart(task)}>
        <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.7"><path d="M12.5 4.5l3 3L7.5 15.5l-3.5.5.5-3.5z" /><path d="m11 6 3 3" /></svg>
      </button>}
      {phase ? <button className="tasks-panel-undo" type="button" disabled={pending} onClick={() => onToggle(task, false)}>Undo</button>
        : task.priority !== 'normal' && <span className="tasks-panel-priority">{task.priority === 'high' ? 'High' : 'Medium'}<span className="visually-hidden"> priority</span></span>}
    </div>
  </li>;
}

function TaskGroup({ title, tasks, rows, showScope, onToggle, onOpenNote, edit }: RowActions & {
  title: string; tasks: readonly VaultTask[]; rows: RowState; showScope: boolean;
}) {
  if (!tasks.length) return null;
  return <div className="tasks-panel-group" data-group={title === 'Overdue' ? 'overdue' : undefined}>
    <h2>{title}</h2>
    <ul>{tasks.map((task) => <TaskRow key={task.id} task={task} done={rows.done.get(task.id) ?? task.done}
      phase={rows.lingering.get(task.id)} pending={rows.pending.has(task.id)} fresh={rows.fresh === task.id} showScope={showScope}
      onToggle={onToggle} onOpenNote={onOpenNote} edit={edit} />)}</ul>
  </div>;
}

/**
 * The vault's checkbox tasks as a quiet panel over the Notes graph (one page for notes and tasks, #1085).
 * Open tasks are listed by due date and filtered by an All / Personal / Work switch; completed tasks appear only in search results.
 * Ticking a box completes the task in the vault (with a short Undo) and "+" adds one to the Personal or Work Inbox note.
 */
export function TasksPanel({ id, backendUrl, getAccessToken, accountKey, initialQuery = '', onOpenNote, onClose }: {
  id: string;
  backendUrl: string | null;
  getAccessToken: () => Promise<string>;
  /** The account the panel is mounted for, which alone gets back what it left unsettled. */
  accountKey?: string | undefined;
  initialQuery?: string;
  onOpenNote: (path: string) => void;
  onClose: () => void;
}) {
  const owner = JSON.stringify([backendUrl, accountKey]);
  const [kept] = useState(() => unsettledCreate(owner));
  // Read while rendering: the create can fail before the effect below runs, which must still report it.
  const [pendingAtMount] = useState(() => kept !== undefined && kept.failure === undefined);
  const panel = useRef<HTMLElement>(null);
  const [query, setQuery] = useState(() => initialQuery.slice(0, 200));
  const [scope, setScope] = useState<Scope>('all');
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<VaultTaskRead | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [doneOverride, setDoneOverride] = useState<Map<string, boolean>>(() => new Map());
  const [lingering, setLingering] = useState<Map<string, Phase>>(() => new Map());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState('');
  const [fresh, setFresh] = useState<string | null>(null);
  const [adding, setAdding] = useState(kept !== undefined);
  const [saving, setSaving] = useState(pendingAtMount);
  const [draft, setDraft] = useState(kept?.draft ?? '');
  const [draftScope, setDraftScope] = useState<'personal' | 'work'>(kept?.attempt.scope ?? 'personal');
  const [draftDate, setDraftDate] = useState(kept?.date ?? '');
  const [draftTime, setDraftTime] = useState(kept?.attempt.time ?? '');
  const [addError, setAddError] = useState(() => kept?.failure === undefined || kept.failure instanceof VaultTaskUnconfirmed
    ? '' : failureMessage(kept.failure));
  // It comes back unchecked, never as still checking.
  const [unconfirmed, setUnconfirmed] = useState<UnconfirmedTask | null>(() => kept?.failure instanceof VaultTaskUnconfirmed
    ? { ...kept.attempt, check: 'unknown' } : null);
  const attempts = useRef(kept?.attempt.attempt ?? 0);
  /** Changes whenever rows may have moved to other lines: a fresh read or a repeating completion. */
  const layout = useRef(0);
  const [editId, setEditId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft>({ text: '', date: '', time: '', priority: 'normal' });
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');
  const editSource = useRef<VaultTask | null>(null);
  const pendingRef = useRef(new Set<string>());
  const versions = useRef(new Map<string, string>());
  const timers = useRef(new Map<string, number[]>());
  const quietReload = useRef(false);
  const writes = useRef(new AbortController());
  const addButton = useRef<HTMLButtonElement>(null);
  const draftInput = useRef<HTMLInputElement>(null);
  const { latestActivity } = useJarvisActivity();
  const taskWriteActivity = latestActivity?.type === 'tool-call-finished' &&
    latestActivity.outcome === 'ok' &&
    ['vault_task_create', 'vault_task_complete', 'vault_task_edit'].includes(latestActivity.toolName)
    ? latestActivity.activityId : null;
  const lastTaskWrite = useRef(taskWriteActivity);
  useEffect(() => {
    if (!taskWriteActivity || lastTaskWrite.current === taskWriteActivity) return;
    lastTaskWrite.current = taskWriteActivity;
    quietReload.current = true;
    setRevision((value) => value + 1);
  }, [taskWriteActivity]);

  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const running = timers.current;
    const controller = new AbortController();
    writes.current = controller;
    return () => {
      controller.abort();
      for (const handles of running.values()) handles.forEach((handle) => window.clearTimeout(handle));
      running.clear();
    };
  }, []);
  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(''), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!fresh) return undefined;
    const timer = window.setTimeout(() => setFresh(null), 6000);
    return () => window.clearTimeout(timer);
  }, [fresh]);
  useEffect(() => { if (adding) draftInput.current?.focus(); }, [adding]);

  const searching = query.trim() !== '';
  // An edit whose task left the visible list (search, refresh, another scope) is simply no longer open.
  const activeEditId = editId !== null && result?.items.some((task) =>
    task.id === editId && (scope === 'all' || isWork(task) === (scope === 'work'))) ? editId : null;
  useEffect(() => {
    const controller = new AbortController();
    const quiet = quietReload.current;
    quietReload.current = false;
    const timer = window.setTimeout(() => {
      if (!quiet) {
        setState('loading');
        setResult(null);
      }
      setError('');
      void loadVaultTasks(backendUrl, getAccessToken, query, searching ? 'all' : 'open', controller.signal)
        .then((value) => {
          if (!controller.signal.aborted) {
            layout.current += 1;
            setResult(value);
            versions.current.clear();
            setState('loaded');
            // A fresh read is the truth again, except for writes still in flight.
            setDoneOverride((current) => new Map([...current].filter(([key]) => pendingRef.current.has(key))));
            setLingering((current) => new Map([...current].filter(([key]) => pendingRef.current.has(key))));
          }
        }).catch((cause: unknown) => {
          if (!controller.signal.aborted) {
            setError(failureMessage(cause));
            setState('error');
          }
        });
    }, query && !quiet ? 250 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [backendUrl, getAccessToken, query, revision, searching]);

  const groups = useMemo(() => {
    const items = (result?.items ?? []).filter((task) => scope === 'all' || isWork(task) === (scope === 'work'));
    const open = items.filter((task) => !(doneOverride.get(task.id) ?? task.done) || lingering.has(task.id));
    return {
      overdue: open.filter((task) => task.dueDate !== null && task.dueDate < (result?.today ?? '')).sort(sortByDue),
      today: open.filter((task) => task.dueDate === result?.today).sort(sortByDue),
      upcoming: open.filter((task) => task.dueDate !== null && task.dueDate > (result?.today ?? '')).sort(sortByDue),
      noDate: open.filter((task) => task.dueDate === null).sort(sortByDue),
      done: searching ? items.filter((task) => (doneOverride.get(task.id) ?? task.done) && !lingering.has(task.id)).sort(sortByDue) : [],
    };
  }, [result, scope, doneOverride, lingering, searching]);
  const shown = groups.overdue.length + groups.today.length + groups.upcoming.length + groups.noDate.length + groups.done.length;
  const noMatches = result !== null && shown === 0;
  const retry = () => setRevision((value) => value + 1);

  const markPending = (key: string, on: boolean) => {
    if (on) pendingRef.current.add(key); else pendingRef.current.delete(key);
    setPending(new Set(pendingRef.current));
  };
  const stopLinger = (key: string) => {
    timers.current.get(key)?.forEach((handle) => window.clearTimeout(handle));
    timers.current.delete(key);
    setLingering((current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  };
  const startLinger = (key: string) => {
    stopLinger(key);
    setLingering((current) => new Map(current).set(key, 'shown'));
    timers.current.set(key, [
      window.setTimeout(() => setLingering((current) => current.has(key) ? new Map(current).set(key, 'leaving') : current), lingerMs - leaveMs),
      window.setTimeout(() => stopLinger(key), lingerMs),
    ]);
  };

  const toggle = (task: VaultTask, done: boolean) => {
    if (pendingRef.current.has(task.id)) return;
    setNotice('');
    markPending(task.id, true);
    setDoneOverride((current) => new Map(current).set(task.id, done));
    if (done) startLinger(task.id); else stopLinger(task.id);
    const { signal } = writes.current;
    // After our own write the line changed, so the next change (Undo) must carry the version that write returned.
    const current = { ...task, version: versions.current.get(task.id) ?? task.version };
    const sentLayout = layout.current;
    const revert = () => {
      setDoneOverride((value) => {
        const next = new Map(value);
        next.delete(task.id);
        return next;
      });
      stopLinger(task.id);
    };
    const refresh = () => {
      quietReload.current = true;
      retry();
    };
    void setVaultTaskDone(backendUrl, getAccessToken, current, done, signal)
      .then((write) => {
        if (signal.aborted) return;
        if (write.line === current.line) {
          versions.current.set(task.id, write.version);
          return;
        }
        // A repeating completion moved lines: keep Undo on the completed occurrence and shift the rest.
        const { nextTask } = write;
        if (nextTask && layout.current === sentLayout) {
          layout.current += 1;
          versions.current.set(task.id, write.version);
          setResult((value) => value && { ...value, items: withNextOccurrence(value.items, current, write, nextTask) });
          const source = editSource.current;
          if (source && source.path === current.path && source.line > current.line) editSource.current = { ...source, line: source.line + 1 };
          return;
        }
        // The list changed while saving, so this id may now name another line.
        revert();
        refresh();
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        revert();
        if (cause instanceof VaultTaskConflict) {
          setNotice('That task changed in your vault, so the list was refreshed. Nothing was saved.');
          retry();
        } else {
          setNotice(failureMessage(cause));
          if (cause instanceof VaultTaskUnconfirmed) refresh();
        }
      })
      .finally(() => { if (!signal.aborted) markPending(task.id, false); });
  };

  const startEdit = (task: VaultTask) => {
    if (pendingRef.current.has(task.id)) return;
    setNotice('');
    setEditError('');
    editSource.current = { ...task, version: versions.current.get(task.id) ?? task.version };
    setEditDraft({ text: task.text, date: task.dueDate ?? '', time: task.dueTime ?? '', priority: task.priority });
    setEditId(task.id);
  };
  const cancelEdit = () => {
    setEditId(null);
    setEditError('');
  };
  const saveEdit = (task: VaultTask) => {
    if (editSaving || pendingRef.current.has(task.id)) return;
    const source = editSource.current;
    if (!source || source.id !== task.id) return;
    const text = editDraft.text.replace(/\s+/gu, ' ').trim();
    // A time without a date means today, as when adding a task.
    const due = editDraft.date || (editDraft.time ? (result?.today ?? copenhagenDate()) : '');
    const change = { text, due: due || null, time: due && editDraft.time ? editDraft.time : null, priority: editDraft.priority };
    if (text === source.text && change.due === source.dueDate && change.time === source.dueTime && change.priority === source.priority) {
      cancelEdit();
      return;
    }
    if (Array.from(text).length < 2) { setEditError('Write a few words for the task.'); return; }
    const { signal } = writes.current;
    const current = source;
    setEditSaving(true);
    setEditError('');
    markPending(task.id, true);
    void editVaultTask(backendUrl, getAccessToken, current, change, signal)
      .then((write) => {
        if (signal.aborted) return;
        versions.current.set(task.id, write.version);
        setResult((value) => value && {
          ...value,
          items: value.items.map((item) => item.id === task.id
            ? { ...item, text, dueDate: change.due, dueTime: change.time, dueAt: null, priority: change.priority, version: write.version }
            : item),
        });
        setEditId(null);
        quietReload.current = true;
        retry();
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        if (cause instanceof VaultTaskConflict) {
          setEditId(null);
          setNotice('That task changed in your vault, so the list was refreshed. Nothing was saved.');
          retry();
        } else {
          setEditError(failureMessage(cause));
          if (cause instanceof VaultTaskUnconfirmed) {
            quietReload.current = true;
            retry();
          }
        }
      })
      .finally(() => {
        if (signal.aborted) return;
        setEditSaving(false);
        markPending(task.id, false);
      });
  };

  const openAdd = () => {
    // A retained draft keeps its list; only a new one follows the list being shown.
    if (!draft.trim() && !draftDate && !draftTime) setDraftScope(scope === 'work' ? 'work' : 'personal');
    setAddError('');
    setAdding(true);
  };
  const closeAdd = () => {
    setAdding(false);
    setAddError('');
    addButton.current?.focus();
  };
  const sameAsUnconfirmed = unconfirmed !== null && words(draft) === unconfirmed.text && draftScope === unconfirmed.scope;
  const checkingDraft = sameAsUnconfirmed && unconfirmed.check === 'checking';
  /** Reads the vault before another create is suggested, since the first one may have been saved. */
  const checkUnconfirmed = (attempt: Omit<UnconfirmedTask, 'check'>) => {
    const { signal } = writes.current;
    const settle = (check: UnconfirmedTask['check']) => setUnconfirmed((value) =>
      value?.attempt === attempt.attempt ? { ...attempt, check } : value);
    setUnconfirmed({ ...attempt, check: 'checking' });
    void loadVaultTasks(backendUrl, getAccessToken, attempt.text, 'all', signal)
      .then((read) => {
        if (signal.aborted) return;
        const match = read.items.find((item) => words(item.text) === attempt.text && isWork(item) === (attempt.scope === 'work') &&
          (item.dueDate ?? '') === attempt.due && (item.dueTime ?? '') === attempt.time);
        settle(match ? 'listed' : 'unknown');
        if (match) setFresh(match.id);
        quietReload.current = true;
        retry();
      })
      .catch(() => { if (!signal.aborted) settle('unknown'); });
  };
  /** Shows how a create ended, whether this panel sent it or came back to it. */
  const follow = (create: UnsettledCreate) => {
    const { signal } = writes.current;
    void create.saved
      .then((created) => {
        if (signal.aborted) return;
        setDraft('');
        setDraftDate('');
        setDraftTime('');
        setFresh(created.id);
        setScope((current) => current === 'all' ? current : create.attempt.scope);
        setAdding(false);
        addButton.current?.focus();
        quietReload.current = true;
        retry();
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return;
        if (cause instanceof VaultTaskUnconfirmed) {
          checkUnconfirmed(create.attempt);
          return;
        }
        dropCreate(owner, create);
        const earlier = unsettledCreate(owner);
        if (earlier) setUnconfirmed({ ...earlier.attempt, check: 'unknown' });
        setAddError(failureMessage(cause));
      })
      .finally(() => { if (!signal.aborted) setSaving(false); });
  };
  useEffect(() => {
    if (!kept) return;
    if (pendingAtMount) follow(kept);
    // A refusal is on screen now; only a create that may be saved is worth coming back to again.
    else if (!(kept.failure instanceof VaultTaskUnconfirmed)) dropCreate(owner, kept);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for what the panel came back to
  }, []);
  const submitAdd = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (text.length < 2 || saving || checkingDraft) return;
    const due = draftDate || (draftTime ? (result?.today ?? copenhagenDate()) : '');
    setSaving(true);
    setAddError('');
    setUnconfirmed(null);
    // Not cancelled with the panel: an account change or closing it must not cut a create off from its outcome.
    const saved = addVaultTask(backendUrl, getAccessToken, {
      text, scope: draftScope, ...(due ? { due } : {}), ...(due && draftTime ? { time: draftTime } : {}),
    }, new AbortController().signal);
    const attempt = { attempt: ++attempts.current, text: words(text), scope: draftScope, due, time: due ? draftTime : '' };
    const create = { attempt, draft, date: draftDate, saved };
    keepCreate(owner, create);
    follow(create);
  };

  const rows: RowState = { done: doneOverride, lingering, pending, fresh };
  const actions: RowActions & { showScope: boolean } = {
    onToggle: toggle, onOpenNote, showScope: scope === 'all',
    edit: {
      id: activeEditId, draft: editDraft, saving: editSaving, error: editError,
      onStart: startEdit, onChange: (patch) => setEditDraft((value) => ({ ...value, ...patch })), onSave: saveEdit, onCancel: cancelEdit,
    },
  };

  return <section ref={panel} id={id} className="tasks-panel luminous-glass" aria-label="Task list" aria-busy={state === 'loading'} tabIndex={-1}
    onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); onClose(); } }}>
    <div className="tasks-panel-bar">
      <div className="tasks-panel-find">
        <label className="tasks-panel-search">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4.5 4.5" /></svg>
          <span className="visually-hidden">Search tasks</span>
          <input type="search" value={query} maxLength={200} autoComplete="off" placeholder="Search tasks"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.preventDefault(); event.stopPropagation(); setQuery(''); } }} />
        </label>
        <button ref={addButton} className="tasks-panel-add-toggle" type="button" aria-expanded={adding} aria-controls={`${id}-add`}
          aria-label={adding ? 'Cancel new task' : 'Add a task'} onClick={() => adding ? closeAdd() : openAdd()}>
          <svg {...glyph} viewBox="0 0 20 20" strokeWidth="1.8"><path d="M10 4.5v11M4.5 10h11" /></svg>
        </button>
      </div>
      {adding && <form id={`${id}-add`} className="tasks-panel-add" onSubmit={submitAdd}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeAdd(); } }}>
        <div className="tasks-panel-draft">
          <label className="tasks-panel-draft-field">
            <span className="visually-hidden">New task</span>
            <input ref={draftInput} type="text" value={draft} maxLength={200} autoComplete="off" placeholder="New task" disabled={saving}
              onChange={(event) => setDraft(event.target.value)} />
          </label>
          <button className="tasks-panel-save" type="submit" disabled={saving || checkingDraft || draft.trim().length < 2}>
            {saving ? 'Adding' : sameAsUnconfirmed ? 'Add again' : 'Add'}
          </button>
        </div>
        <div className="tasks-panel-add-options">
          <div className="tasks-panel-choice" role="group" aria-label="Save to">
            {(['personal', 'work'] as const).map((key) => <button key={key} className="tasks-panel-toggle" type="button" disabled={saving}
              aria-pressed={draftScope === key} onClick={() => setDraftScope(key)}>{key === 'work' ? 'Work' : 'Personal'}</button>)}
          </div>
          <div className="tasks-panel-when">
            <label className="tasks-panel-when-field">
              <span className="visually-hidden">Due date</span>
              <input type="date" value={draftDate} disabled={saving} onChange={(event) => setDraftDate(event.target.value)} />
            </label>
            <label className="tasks-panel-when-field">
              <span className="visually-hidden">Due time</span>
              <input type="time" value={draftTime} disabled={saving} onChange={(event) => setDraftTime(event.target.value)} />
            </label>
          </div>
        </div>
        {addError && <p className="tasks-panel-notice" role="alert">{addError}</p>}
        {unconfirmed && <div className="tasks-panel-error" role="alert">
          <p>{unconfirmedMessage(unconfirmed)}</p>
          {unconfirmed.check === 'unknown' && <button className="tasks-panel-retry" type="button" onClick={() => checkUnconfirmed(unconfirmed)}>Check again</button>}
        </div>}
      </form>}
      <div className="tasks-panel-scope" role="group" aria-label="Show tasks from">
        {scopes.map(({ id: key, label }) => <button key={key} className="tasks-panel-toggle" type="button" aria-pressed={scope === key}
          onClick={() => { if (!editSaving) cancelEdit(); setScope(key); }}>{label}</button>)}
      </div>
    </div>
    {notice && <p className="tasks-panel-notice" role="alert">{notice}</p>}
    {state === 'loading' && <Loader variant="rows" label="Loading tasks" />}
    {error && <div className="tasks-panel-error" role="alert">
      <p>{error}</p>
      <button className="tasks-panel-retry" type="button" onClick={retry}>Retry</button>
    </div>}
    {result?.truncated && <p className="tasks-panel-note" role="status">First {result.items.length} of {result.total}</p>}
    {result && !noMatches && <div className="tasks-panel-groups">
      <TaskGroup title="Overdue" tasks={groups.overdue} rows={rows} {...actions} />
      <TaskGroup title="Today" tasks={groups.today} rows={rows} {...actions} />
      <TaskGroup title="Upcoming" tasks={groups.upcoming} rows={rows} {...actions} />
      <TaskGroup title="No date" tasks={groups.noDate} rows={rows} {...actions} />
      <TaskGroup title="Done" tasks={groups.done} rows={rows} {...actions} />
    </div>}
    {result && noMatches && <p className="tasks-panel-empty" role="status">{searching ? 'No matches' : 'No open tasks'}</p>}
  </section>;
}
