import { readLifts, liftError, gymSession, sessions, sessionTitle } from "./gym-note";
import { NoteBody } from "./NoteBody";
import { RemoveRecord } from "./LibraryActions";
import { NotesDesktop } from "./NotesDesktop";
import { TasksDesktop } from "./TasksDesktop";
import { WidgetNotes, WidgetTasks } from "./WidgetLibrary";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  CheckCircle,
  Circle,
  CaretUp,
  ArrowUpRight,
  PushPin,
} from "@phosphor-icons/react";
import { Button, IconButton, SelectField } from "../ui/Controls";
import {
  type Library,
  type Note,
  type Task,
} from "./useLibrary";
import "./library.css";

const folderName = (folder: string) =>
  folder ? folder.split("/").join(" / ") : "Vault";

function RecordFields({
  kind,
  record,
  existing,
  changeTitle,
  finishTitle,
  close,
  create,
  actions,
  save,
  saving,
  children,
}: {
  kind: "note" | "task";
  record: Note | Task;
  existing: boolean;
  changeTitle: (value: string) => void;
  finishTitle: (previous: string) => void;
  close: () => void;
  create: () => void;
  actions?: ReactNode;
  save?: () => void;
  saving?: boolean;
  children: ReactNode;
}) {
  const title = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const titleBeforeTyping = useRef(record.title);
  useLayoutEffect(() => {
    title.current?.focus({ preventScroll: true });
    if (existing) {
      const row = form.current;
      const list = row?.closest(".library-scroll");
      if (row && list) {
        const bounds = row.getBoundingClientRect();
        const viewport = list.getBoundingClientRect();
        if (bounds.top < viewport.top || bounds.height > list.clientHeight) {
          list.scrollTop += bounds.top - viewport.top - 4;
        } else if (bounds.bottom > viewport.bottom) {
          list.scrollTop += bounds.bottom - viewport.bottom + 4;
        }
      }
    }
  }, [existing, record.id]);
  function finish() {
    if (!existing) {
      if (record.title.trim()) create();
      return;
    }
    if(save){save();return;}
    finishTitle(titleBeforeTyping.current);
    const view = form.current?.closest(".library-view");
    close();
    requestAnimationFrame(() => {
      if (!view?.isConnected || document.activeElement !== document.body)
        return;
      const trigger = view.querySelector<HTMLElement>(
        `[data-record-id="${CSS.escape(record.id)}"]`,
      );
      (
        trigger ?? view.querySelector<HTMLElement>('input[type="search"]')
      )?.focus();
    });
  }
  const label = kind === "note" ? "Note title" : "Task title";
  return (
    <form
      ref={form}
      inert={saving||undefined}
      className={existing ? "inline-record" : "library-view"}
      aria-label={existing ? record.title || label : `New ${kind}`}
      onSubmit={(event) => {
        event.preventDefault();
        finish();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (
          event.key === "Enter" &&
          (event.ctrlKey || event.metaKey || event.target === title.current)
        ) {
          event.preventDefault();
          finish();
        } else if (
          existing &&
          event.key === "Escape" &&
          (event.target === title.current ||
            event.target instanceof HTMLTextAreaElement)
        ) {
          event.preventDefault();
          event.stopPropagation();
          finish();
        }
      }}
    >
      {!existing && <h2 className="library-title">New {kind}</h2>}
      <div
        className={
          existing
            ? "editor-fields inline-fields"
            : "library-scroll editor-fields"
        }
      >
        <div className="record-heading">
          <label className="record-title">
            <span className={existing ? "sr-only" : undefined}>{label}</span>
            <input
              ref={title}
              className={
                existing ? "ui-field ui-field-inline record-name" : "ui-field"
              }
              value={record.title}
              required
              maxLength={kind === "note" ? 180 : 400}
              placeholder={kind === "note" ? "Note title" : "What needs doing?"}
              onChange={(e) => changeTitle(e.target.value)}
              onFocus={(e) => {
                titleBeforeTyping.current = e.currentTarget.value;
              }}
              onBlur={() => finishTitle(titleBeforeTyping.current)}
            />
          </label>
          {existing && (
            <>
              {actions}
              <IconButton
                label={`Collapse ${kind}`}
                aria-expanded="true"
                onClick={finish}
              >
                <CaretUp size={17} />
              </IconButton>
            </>
          )}
        </div>
        {children}
      </div>
      {existing && save && <div className="library-actions"><Button type="submit" variant="primary" disabled={saving}>{saving ? "Saving…" : "Save changes"}</Button></div>}
      {!existing && (
        <div className="library-actions">
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={saving || !record.title.trim()}
          >
            Save
          </Button>
        </div>
      )}
    </form>
  );
}
// The full window has its own pages (NotesDesktop, TasksDesktop) and the widget its own lists (WidgetLibrary). The views
// below are the single record shown beside another page.
export function NotesView({ library, full = false, detail }: { library: Library; full?: boolean; detail?:()=>void }) {
  if (detail) return <RecordNote library={library} detail={detail} />;
  return full ? <NotesDesktop library={library} /> : <WidgetNotes library={library} />;
}
function RecordNote({ library, detail }: { library: Library; detail:()=>void }) {
  const { notes, setFolder } = library;
  const { draft, anchor } = notes;
  function fields(note: Note, existing: boolean) {
    const lifts=readLifts(note), session=gymSession(note);
    const problem=lifts.map(l=>liftError(l.values)).find(Boolean);
    function changeSession(name:string,stamp:string){
      if(!session||!note.parts||!stamp)return;
      const [day,time]=stamp.split("T");
      const {head,body}=session.change(name,day,time);
      const title=note.title==="Gym log: "+sessionTitle(session.name)?"Gym log: "+sessionTitle(name):note.title;
      notes.change({...note,title,parts:{...note.parts,head},body});
    }
    const bodyEditor = <NoteBody note={note} existing={existing} notes={notes.items} onChange={body=>notes.change({...note,body})} onOpen={library.openSource}/>;
    return (
      <RecordFields
        key={note.id}
        kind="note"
        saving={library.saving}
        save={existing && library.remote && (note.title!==anchor?.title || note.body!==anchor?.body || note.folder!==anchor?.folder) ? library.saveNote : undefined}
        record={note}
        existing={existing}
        changeTitle={(title) => notes.change({ ...note, title })}
        finishTitle={notes.finishTitle}
        close={existing ? detail??library.backFromNote : notes.discard}
        create={() => {
          setFolder(note.folder);
          notes.create();
        }}
        actions={<>
          <RemoveRecord kind="note" title={note.title} library={library}/>
          <IconButton
            label={(library.remote ? library.prefs.pinnedNotePaths.includes(note.id) : note.pinned) ? "Unpin note" : "Pin note"}
            aria-pressed={library.remote ? library.prefs.pinnedNotePaths.includes(note.id) : note.pinned}
            onClick={() => library.remote ? void library.preference({op:library.prefs.pinnedNotePaths.includes(note.id)?"unpinNote":"pinNote",path:note.id}) : library.togglePreviewNotePin(note)}
          >
            <PushPin size={16} weight={(library.remote ? library.prefs.pinnedNotePaths.includes(note.id) : note.pinned) ? "fill" : "regular"} />
          </IconButton></>
        }
      >
        {existing&&notes.edits.has(note.id)&&<Button variant="quiet" onClick={()=>{notes.discard();library.refresh();}}>Discard changes</Button>}
        {library.noteConflict?.id===note.id&&<div className="library-conflict" role="alert"><p>{library.noteConflict.message}</p><details><summary>Current server copy</summary><pre>{library.noteConflict.content??"The note is unavailable."}</pre></details><Button variant="quiet" onClick={library.stageConflictCopy}>Keep my edits as a new note</Button></div>}
        <SelectField
          label="Folder"
          value={note.folder}
          onChange={folder => notes.change({ ...note, folder })}
        >
          {["", ...library.directories].map((f) => (
            <option key={f} value={f}>
              {folderName(f)}
            </option>
          ))}
        </SelectField>
        {lifts.length||session ? <>
          {session&&<>
            <SelectField label="Session" value={session.name} onChange={v=>changeSession(v,session.date+"T"+session.time)}>
              {sessions.map(v=><option key={v} value={v}>{sessionTitle(v)}</option>)}
            </SelectField>
            <label>Performed<input className="ui-field" type="datetime-local" value={session.date+"T"+session.time}
              onChange={e=>changeSession(session.name,e.currentTarget.value)}/></label>
          </>}
          {lifts.map((lift,i)=><div key={i} style={{display:"grid",gap:8,minWidth:0}}>
          <label>Exercise
            <input className="ui-field" maxLength={80} value={lift.values.exercise}
              onChange={e=>notes.change({...note,body:lift.change("exercise",e.currentTarget.value)})}/>
          </label>
          <div className="lift-inputs">
            {(["weight","reps","sets"] as const).map(field=><label key={field}>
              {{weight:"Weight (kg)",reps:"Reps",sets:"Sets"}[field]}
              <input className="ui-field" value={lift.values[field]} inputMode={field==="weight"?"decimal":"numeric"}
                onChange={e=>{
                  const value=e.currentTarget.value.replace(",",".");
                  if (/^[0-9.]*$/.test(value)) notes.change({...note,body:lift.change(field,value)});
                }}/>
            </label>)}
          </div>
          </div>)}
          {problem&&<small role="status">{problem}</small>}
          <details className="lift-source"><summary>Full note</summary>{bodyEditor}</details>
        </> : bodyEditor}
      </RecordFields>
    );
  }
  return draft ? fields(draft, !!anchor) : null;
}

export function TasksView({ library, showSource, detail, full = false }: { detail?:()=>void; full?: boolean; library: Library; showSource: (id: string) => void }) {
  if (detail) return <RecordTask library={library} showSource={showSource} detail={detail} />;
  return full ? <TasksDesktop library={library} showSource={showSource} /> : <WidgetTasks library={library} showSource={showSource} />;
}
function RecordTask({ library, showSource, detail }: { detail:()=>void; library: Library; showSource: (id: string) => void }) {
  const { tasks, notes, scope, setScope, taskScope } = library;
  const { anchor, draft } = tasks;
  function fields(task: Task, existing: boolean) {
    const stale=existing&&library.remote&&!tasks.items.some(t=>t.id===task.id&&t.version===anchor?.version);
    return (
      <RecordFields
        key={task.id}
        kind="task"
        saving={library.saving}
        save={existing && library.remote && JSON.stringify(task)!==JSON.stringify(anchor) ? library.saveTask : undefined}
        record={task}
        existing={existing}
        changeTitle={(title) => tasks.change({ ...task, title })}
        finishTitle={tasks.finishTitle}
        close={existing?detail??tasks.close:tasks.discard}
        create={() => {
          if (scope !== "All") setScope(taskScope(task));
          tasks.create();
        }}
        actions={<>
          <RemoveRecord kind="task" title={task.title} library={library}/>
          {existing&&!task.done&&<IconButton label={library.taskPinned(task)?"Unpin task":"Pin task"} aria-pressed={library.taskPinned(task)} onClick={()=>library.pinTask(task)}><PushPin size={16} weight={library.taskPinned(task)?"fill":"regular"}/></IconButton>}
          <IconButton
            variant="ring"
            label={task.done ? "Reopen task" : "Complete task"}
            onClick={() => library.remote ? library.toggleTask(task.id) : tasks.change({ ...task, done: !task.done })}
          >
            {task.done ? <CheckCircle size={21} /> : <Circle size={21} />}
          </IconButton>
        </>}
      >
        <div className="source-field">
          {existing&&tasks.edits.has(task.id)&&<Button variant="quiet" onClick={()=>{tasks.discard();library.refresh();}}>Discard changes</Button>}
          {stale&&<div className="library-conflict" role="alert"><p>The original task changed or was removed.</p>
            <Button variant="quiet" onClick={library.copyTask}>Keep as a new task</Button></div>}
          {library.remote ? <SelectField label="Scope" value={task.scope??"Personal"} onChange={value=>tasks.change({...task,scope:value as "Work"|"Personal"})}><option>Personal</option><option>Work</option></SelectField> : <SelectField
            label="Source note"
            value={task.noteId}
            onChange={noteId => tasks.change({ ...task, noteId })}
          >
            {notes.items.map((n) => (
              <option key={n.id} value={n.id}>
                {n.title}
              </option>
            ))}
          </SelectField>}
          {existing && (
            <IconButton
              label="Open source note"
              onClick={() => showSource(task.noteId)}
            >
              <ArrowUpRight size={18} />
            </IconButton>
          )}
        </div>
        <div className="editor-pair">
          <label>
            Due date
            <input
              className="ui-field"
              type="date"
              value={task.due}
              onChange={(e) =>
                tasks.change({
                  ...task,
                  due: e.target.value,
                  time: e.target.value ? task.time : "",
                })
              }
            />
          </label>
          <label>
            Time
            <input
              className="ui-field"
              type="time"
              value={task.time}
              disabled={!task.due}
              title={task.due ? undefined : "Choose a due date first"}
              onChange={(e) => tasks.change({ ...task, time: e.target.value })}
            />
          </label>
        </div>
        <div className="editor-pair task-timing">
          <SelectField
            label="Priority"
            value={task.priority}
            onChange={priority => tasks.change({ ...task, priority })}
          >
            {["Normal", "Medium", "High"].map((p) => (
              <option key={p}>{p}</option>
            ))}
          </SelectField>
          {task.priority==="High"&&!!task.due&&!!task.time&&
            <SelectField label="Reminder" value={task.remindAtDue?"due":"early"}
              onChange={value=>tasks.change({...task,remindAtDue:value==="due"})}>
              <option value="early">1 hour before</option>
              <option value="due">At the due time</option>
            </SelectField>}
        </div>
        {!(task.priority==="High"&&task.due&&task.time)&&(task.remindAtDue||task.priority==="High")&&<small role="status">{task.remindAtDue
              ?"Saving without a date, time and high priority removes the due-time reminder."
              :"Add a date and time for a reminder."}</small>}
        {task.timeZone&&<small>Time zone · {task.timeZone}</small>}
        <details key={task.id} className="task-details">
          <summary>{task.notes?"Task notes":"Add task notes"}</summary>
          <textarea className="ui-field" aria-label="Task notes" maxLength={2000}
            value={task.notes??""} readOnly={anchor?.notes==="[redacted]"}
            onChange={e=>tasks.change({...task,notes:e.target.value})}/>
        </details>
      </RecordFields>
    );
  }
  return draft ? fields(draft, !!anchor) : null;
}
