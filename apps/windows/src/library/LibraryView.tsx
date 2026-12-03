import { readLifts, liftError, gymSession, sessions, sessionTitle } from "./gym-note";
import { NoteBody } from "./NoteBody";
import { useNoteSearch } from "./useNoteSearch";
import { LibraryOrganize, RemoveRecord } from "./LibraryActions";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import {
  CalendarBlank,
  CaretRight,
  CheckCircle,
  Circle,
  FileText,
  Flag,
  FolderSimple, FolderOpen,
  CaretUp,
  ArrowUpRight,
  PushPin,
} from "@phosphor-icons/react";
import { Button, IconButton, SearchDock, SelectField } from "../ui/Controls";
import {
  formatDate,
  localDate,
  type Library,
  type Note,
  type Scope,
  type Task,
} from "./useLibrary";
import "./library.css";

function navigateVault(event: React.KeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const row = event.target;
  if (!(row instanceof HTMLButtonElement) || !row.matches(".vault-folder, [data-record-id]")) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button.vault-folder, button[data-record-id]"));
  const index = rows.indexOf(row);
  const folder = row.matches(".vault-folder");
  const open = row.ariaExpanded === "true";
  switch (event.key) {
    case "ArrowDown": rows[index+1]?.focus(); break;
    case "ArrowUp": rows[index-1]?.focus(); break;
    case "Home": rows[0]?.focus(); break;
    case "End": rows.at(-1)?.focus(); break;
    case "ArrowRight":
      if (folder && !open) row.click();
      else if (folder && row.nextElementSibling?.contains(rows[index+1] ?? null)) rows[index+1]?.focus();
      break;
    case "ArrowLeft": {
      const parent = row.closest(".vault-branch")?.previousElementSibling;
      if (folder && open) row.click();
      else if (parent instanceof HTMLButtonElement && parent.matches(".vault-folder")) parent.focus();
      break;
    }
    default: return;
  }
  event.preventDefault();
}

const folderName = (folder: string) =>
  folder ? folder.split("/").join(" / ") : "Vault";

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="library-group">
      <h2>{title}</h2>
      <div className="library-rows">{children}</div>
    </section>
  );
}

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
function DesktopRecord({ kind, children, create }: { kind: "note" | "task"; children: ReactNode; create: () => void }) {
  const Icon = kind === "note" ? FileText : CheckCircle;
  return <section className="desktop-record" aria-label={kind === "note" ? "Note detail" : "Task detail"}>
    {children || <div className="desktop-record-empty"><Icon size={34} weight="light" />
      <h2>Select a {kind}</h2><Button variant="quiet" onClick={create}>Create a {kind}</Button>
    </div>}
  </section>;
}
export function NotesView({ library, full = false, detail }: { library: Library; full?: boolean; detail?:()=>void }) {
  const { notes, folder, setFolder, newNote } = library;
  const { draft, anchor, query } = notes;
  const indexed = useNoteSearch(library.account, detail?"":query, library.revision);
  const fromPin=useRef("");
  function toggle(path:string) {
    const expanded=new Set(library.branches);
    if(expanded.delete(path)){
      if(folder===path||folder.startsWith(path+"/"))setFolder(parent(path));
    }else{expanded.add(path);setFolder(path);}
    library.setBranches(expanded);
  }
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
  if (detail) return draft ? fields(draft, !!anchor) : null;
  if (!full && draft && !anchor) return fields(draft, false);
  const search = query.trim().toLowerCase();
  const parent=(path:string)=>path.split("/").slice(0,-1).join("/");
  const pinned=notes.rows.filter(n=>n.pinned).sort((a,b)=>library.prefs.pinnedNotePaths.indexOf(a.id)-library.prefs.pinnedNotePaths.indexOf(b.id));
  const displayed=search
    ?library.remote&&indexed.connected?indexed.rows.map(n=>({...n,pinned:library.prefs.pinnedNotePaths.includes(n.id)}))
      :notes.rows.filter(n=>[n.title,n.body,n.folder].some(v=>v.toLowerCase().includes(search)))
    :[...notes.rows];
  if(library.prefs.noteSort==="title")displayed.sort((a,b)=>a.title.localeCompare(b.title));
  const dirs=new Set<string>();
  for(const directory of [...library.directories,...notes.rows.map(n=>n.folder)]){
    for(let path=directory;path&&!dirs.has(path);path=parent(path))dirs.add(path);
  }
  const children=new Map<string,string[]>(),files=new Map<string,Note[]>();
  for(const path of dirs){
    const key=parent(path);
    if(!children.has(key))children.set(key,[]);
    children.get(key)!.push(path);
  }
  for(const [key,rows] of children){
    const ranks=new Map((library.orders[key]??[]).map((id,i)=>[id,i]));
    rows.sort((a,b)=>(ranks.get(a)??Infinity)-(ranks.get(b)??Infinity)||a.localeCompare(b));
  }
  for(const note of displayed){
    if(!files.has(note.folder))files.set(note.folder,[]);
    files.get(note.folder)!.push(note);
  }
  function visible(path:string):boolean{
    return !path||library.branches.has(path)&&visible(parent(path));
  }
  const pinnedEditor=!search&&anchor&&pinned.some(n=>n.id===anchor.id)&&
    (fromPin.current===anchor.id||!visible(anchor.folder));
  function noteRow(note:Note,pin=false) {
    if(!full&&draft&&note.id===anchor?.id&&pin===!!pinnedEditor)return fields(draft,true);
    return (
      <Button
        variant="row"
        key={note.id}
        data-record-id={note.id}
        aria-expanded={note.id === anchor?.id}
        onClick={() => {fromPin.current=pin?note.id:"";if(!pin)setFolder(note.folder);void notes.open(note.id);}}
        aria-label={`Open note: ${note.title}`}
      >
        <FileText size={19} />
        <span className="library-row-text">
          <strong>{note.title}</strong>
          {(pin || search) && <small>{folderName(note.folder)}</small>}
        </span>
        {note.pinned && (
          <PushPin className="trailing-pin" size={15} weight="fill" />
        )}
      </Button>
    );
  }
  function branch(path:string,depth=0):ReactNode{
    const folders=children.get(path)??[],records=files.get(path)??[];
    return <div className="vault-branch" data-nested={depth>0&&depth<6}>
      {folders.map(f=><div key={f}>
        <Button variant="row" className="vault-folder" aria-expanded={library.branches.has(f)}
          aria-label={"Folder: "+f} title={f} data-current={folder===f} onClick={()=>toggle(f)}>
          <CaretRight size={13}/>{library.branches.has(f)?<FolderOpen size={18}/>:<FolderSimple size={18}/>}
          <span className="library-row-text">{f.split("/").at(-1)}</span>
        </Button>
        {library.branches.has(f)&&branch(f,depth+1)}
      </div>)}
      {records.map(n=>noteRow(n))}
      {path&&!folders.length&&!records.length&&<small>{library.loading?"Loading notes…":library.error?"Notes unavailable":"Empty folder"}</small>}
    </div>;
  }
  const listTools=full&&<LibraryOrganize library={library} kind="note" folders={children.get(folder)??[]}/>;
  return (
    <div className={full ? "desktop-library" : undefined} style={full ? undefined : { display: "contents" }}>
    <div className="library-view">
      {!full&&listTools}
      <div className="library-scroll">
        {full&&listTools}
        {[...notes.edits.keys()].some(id=>id!==draft?.id)&&<Group title="Unsaved changes">
          {[...notes.edits.values()].filter(e=>e.draft.id!==draft?.id).map(e=>
            <Button variant="row" key={e.draft.id} onClick={()=>{
              setFolder(e.anchor?.folder??e.draft.folder);notes.setQuery("");void notes.open(e.draft.id);
            }}>{e.draft.title||"Untitled note"}</Button>)}
        </Group>}
        {!full&&draft&&anchor&&!pinnedEditor&&!displayed.some(n=>n.id===anchor.id&&(search||visible(n.folder)))&&fields(draft,true)}
        {!search&&!!pinned.length&&<Group title="Pinned">{pinned.map(n=>noteRow(n,true))}</Group>}
        {!search&&<section className="vault-tree" onKeyDown={navigateVault} aria-label="Vault folders and notes">
          <Button variant="quiet" aria-label="Select Vault root" onClick={()=>setFolder("")}>Vault</Button>
          {library.loading&&<small role="status">Updating notes…</small>}
          {branch("")}
        </section>}
        {!!search&&!!displayed.length&&<Group title="Search results">{displayed.map(n=>noteRow(n))}</Group>}
        {search && indexed.error && <p role="alert">{indexed.error} <Button variant="quiet" onClick={indexed.retry}>Retry search</Button></p>}
        {indexed.pending && <p className="library-empty" role="status">Searching notes…</p>}
        {!library.loading && !library.error && !indexed.pending && !indexed.error && !displayed.length &&
          (search || (!dirs.size && !pinned.length)) && (
            <p className="library-empty">
              {search ? "No matching notes." : "No notes in this folder yet."}
            </p>
          )}
      </div>
      <SearchDock
        label="Search notes"
        query={query}
        onChange={(value) => {
          notes.setQuery(value);
        }}
        createLabel="New note"
        onCreate={newNote}
      />
    </div>
    {full && <DesktopRecord kind="note" create={newNote}>{draft && fields(draft, !!anchor)}</DesktopRecord>}
    </div>
  );
}

const groupNames = [
  "Overdue",
  "Today",
  "Upcoming",
  "No date",
  "Completed",
] as const;
function groupOf(task: Task, today: string) {
  if (task.done) return "Completed";
  if (!task.due) return "No date";
  return task.due === today
    ? "Today"
    : task.due < today
      ? "Overdue"
      : "Upcoming";
}

export function TasksView({
  library,
  showSource,
  detail,
  full = false,
}: {
  detail?:()=>void;
  full?: boolean;
  library: Library;
  showSource: (id: string) => void;
}) {
  const { tasks, notes, scope, setScope, taskScope, toggleTask, newTask } =
    library;
  const { anchor, draft, query } = tasks;
  const today = localDate();
  const sourceName = (id: string) =>
    notes.items.find((n) => n.id === id)?.title ?? "Vault";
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
  if (detail) return draft ? fields(draft, !!anchor) : null;
  if (!full && draft && !anchor) return fields(draft, false);
  const needle = query.trim().toLowerCase();
  const filtered = tasks.rows
    .filter(
      (t) =>
        (scope === "All" || taskScope(t) === scope) &&
        [t.title, sourceName(t.noteId)].some((s) =>
          s.toLowerCase().includes(needle),
        ),
    )
    .sort((a, b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  if(library.prefs.taskSort==="priority"){
    const ranks:Record<string,number>={High:0,Medium:1,Normal:2};
    filtered.sort((a,b)=>ranks[a.priority]-ranks[b.priority]);
  }
  const listTools=<>
      {full&&<LibraryOrganize library={library} kind="task"/>}
      <div className="library-filters" role="group" aria-label="Task scope">
        {(["All", "Work", "Personal"] as Scope[]).map((s) => (
          <Button
            variant="pill"
            key={s}
            aria-pressed={scope === s}
            onClick={() => {
              tasks.close();
              setScope(s);
            }}
          >
            {s}
          </Button>
        ))}
      </div>
  </>;
  return (
    <div className={full ? "desktop-library" : undefined} style={full ? undefined : { display: "contents" }}>
    <div className="library-view">
      {!full&&listTools}
      <div className="library-scroll">
        {full&&listTools}
        {[...tasks.edits.keys()].some(id=>id!==draft?.id)&&<Group title="Unsaved changes">
          {[...tasks.edits.values()].filter(e=>e.draft.id!==draft?.id).map(e=>
            <Button variant="row" key={e.draft.id} onClick={()=>{
              setScope("All");tasks.setQuery("");tasks.open(e.draft.id);
            }}>{e.draft.title||"Untitled task"}</Button>)}
        </Group>}
        {!full&&draft&&anchor&&!filtered.some(t=>t.id===anchor.id)&&fields(draft,true)}
        {(["Pinned", ...groupNames] as const).map((name) => {
          const rows = filtered.filter(t => library.taskPinned(t) ? name==="Pinned" : groupOf(t,today)===name);
          if(name==="Pinned")rows.sort((a,b)=>library.prefs.pinnedTaskIds.indexOf(library.taskPinId(a))-library.prefs.pinnedTaskIds.indexOf(library.taskPinId(b)));
          if (!rows.length) return null;
          return (
            <Group key={name} title={name}>
              {rows.map((t) =>
                !full && draft && t.id === anchor?.id ? (
                  fields(draft, true)
                ) : (
                  <div className="task-row" key={t.id} data-done={t.done}>
                    <IconButton
                      variant="ring"
                      label={`${t.done ? "Reopen" : "Complete"} task: ${t.title}`}
                      onClick={() => toggleTask(t.id)}
                    >
                      {t.done ? (
                        <CheckCircle size={21} />
                      ) : (
                        <Circle size={21} />
                      )}
                    </IconButton>
                    <Button
                      variant="quiet"
                      className="task-open"
                      data-record-id={t.id}
                      aria-expanded={t.id === anchor?.id}
                      aria-label={`Open task: ${t.title}`}
                      onClick={() => tasks.open(t.id)}
                    >
                      <span className="library-row-text">
                        <strong>{t.title}</strong>
                        <small>
                          <FileText size={13} />
                          {sourceName(t.noteId)}
                        </small>
                      </span>
                      <span className="task-meta">
                        {t.priority !== "Normal" && (
                          <span>
                            <Flag size={13} />
                            {t.priority}
                          </span>
                        )}
                        {t.due !== today && t.due && (
                          <span>
                            <CalendarBlank size={13} />
                            {formatDate(t.due)}
                          </span>
                        )}
                        {t.time && <span>{t.time}</span>}
                      </span>
                    </Button>
                  </div>
                ),
              )}
            </Group>
          );
        })}
        {!filtered.length && (
          <p className="library-empty">
            {needle ? "No matching tasks." : "No tasks in this view."}
          </p>
        )}
      </div>
      <SearchDock
        label="Search tasks"
        query={query}
        onChange={(value) => {
          tasks.close();
          tasks.setQuery(value);
        }}
        createLabel="New task"
        onCreate={newTask}
      />
    </div>
    {full && <DesktopRecord kind="task" create={newTask}>{draft && fields(draft, !!anchor)}</DesktopRecord>}
    </div>
  );
}
