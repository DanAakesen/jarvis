import { notify } from "../design/Feedback";
import {useRecovery} from "./useRecovery";
import { readLifts, gymSession, liftError } from "./gym-note";
import { createHomeTaskEntryController } from "../home/home-task-entry.mjs";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { collectNotes } from "./useNoteSearch";
import { movedPath } from "./note-menu.mjs";
import { openMarkdown, editedMarkdown, createNotePath } from "../../shared/vault-note.mjs";
import { fileLineOf, inTaskFolder, isRepeating, planTick, rebaseTick, sameTaskLine } from "./note-tasks.mjs";
import { recordEdit, renameEdit } from "../control/workspace-control.mjs";
import { isNoteDraftDirty } from "../control/note-commands.mjs";

type NotePosition = { scroll: number; start: number; end: number; focused: boolean };
export type Note = {
  sha?:string;
  parts?:ReturnType<typeof openMarkdown>;
  id: string;
  title: string;
  body: string;
  folder: string;
  pinned: boolean;
};
export type Task = {
  scope?: "Personal" | "Work";
  line?: number;
  version?: string;
  id: string;
  title: string;
  noteId: string;
  due: string;
  time: string;
  priority: string;
  remindAtDue?:boolean;
  notes?:string;
  timeZone?:string;
  done: boolean;
};
export type Scope = "All" | "Work" | "Personal";
export type QuickCreateTaskResult =
  | { ok: true; task: Task; queued?: boolean }
  | { ok: false; error: string; stale?: boolean };

export const folders = ["Work", "Work/Projects", "Personal", "Personal/Home"];
const addedKept = 3;
const sampleNotes: Note[] = [
  {
    id: "release",
    title: "Release review",
    folder: "Work/Projects",
    pinned: true,
    body: "Walk through the changes ahead of the release.\n\nReview the release notes, then send the team a short summary.",
  },
  {
    id: "move",
    title: "Moving checklist",
    folder: "Personal/Home",
    pinned: true,
    body: "Book the moving van for the afternoon.\n\nMeasure the desk and label the office boxes before packing.",
  },
  {
    id: "desk",
    title: "Desk setup",
    folder: "",
    pinned: false,
    body: "Keep the monitor at eye level and leave space for the notebook.\n\nRoute the charging cable along the back edge of the desk.",
  },
];
export function localDate(offset = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
export function formatDate(value: string) {
  return new Date(value + "T12:00:00").toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
}
function sampleTasks(): Task[] {
  return [
    {
      id: "review",
      title: "Review release notes",
      noteId: "release",
      due: localDate(),
      time: "",
      priority: "High",
      done: false,
    },
    {
      id: "book",
      title: "Book the moving van",
      noteId: "move",
      due: localDate(),
      time: "16:00",
      priority: "Normal",
      done: false,
    },
    {
      id: "summary",
      title: "Send the review summary",
      noteId: "release",
      due: localDate(1),
      time: "",
      priority: "Normal",
      done: false,
    },
  ];
}

// Keep preview records, navigation and unfinished drafts above the animated tab panels.
function useCollection<T extends { id: string; title: string }>(
  seed: T[] | (() => T[]),
  remote: boolean,
  differs: (draft: T, anchor: T) => boolean = (draft, anchor) =>
    Object.entries(draft).some(([key, value]) => Reflect.get(anchor, key) !== value),
) {
  const [items, setItems] = useState<T[]>(seed);
  // The opening snapshot keeps an active row in its original group while a field changes.
  const [anchor, setAnchor] = useState<T | null>(null);
  const [draft, setDraft] = useState<T | null>(null);
  const [query, setQuery] = useState("");
  // Keep the version the owner actually edited, even if a later refresh
  // replaces the row or changes its identity. Drafts stay in memory.
  const edits = useRef(new Map<string,Pending<T>>());
  const current = useRef<string|undefined>(undefined);
  const rows = anchor
    ? items.some(item=>item.id===anchor.id)
      ? items.map(item=>item.id===anchor.id?anchor:item)
      : [anchor,...items]
    : items;

  function show(item: T | null, existing: boolean) {
    current.current=item?.id;
    const saved=item && edits.current.get(item.id);
    setAnchor(saved ? saved.anchor : existing ? item : null);
    setDraft(saved ? saved.draft : item);
  }
  function open(id: string) {
    const item = edits.current.get(id)?.draft ?? items.find((entry) => entry.id === id);
    if (item) show(item, true);
  }
  function change(next: T) {
    if(current.current!==next.id)return;
    if(remote){
      const changed=anchor
        ? differs(next, anchor)
        : next.title.trim() || ("body" in next && next.body);
      if(changed)edits.current.set(next.id,{anchor,draft:next,conflict:edits.current.get(next.id)?.conflict});
      else edits.current.delete(next.id);
    }
    setDraft(next);
    if (!anchor || remote) return;
    const item = { ...next, title: next.title.trim() || anchor.title };
    setItems((list) =>
      list.map((entry) => (entry.id === item.id ? item : entry)),
    );
  }
  /** Moves an open record to a newer saved version without losing what the owner typed: the draft is kept on top of it. */
  function rebase(id: string, nextAnchor: T, nextDraft: T) {
    const changed = differs(nextDraft, nextAnchor);
    if (changed) edits.current.set(id, { anchor: nextAnchor, draft: nextDraft, conflict: edits.current.get(id)?.conflict });
    else edits.current.delete(id);
    setItems((list) => list.map((item) => (item.id === id ? nextAnchor : item)));
    if (current.current !== id) return;
    setAnchor(nextAnchor);
    setDraft(nextDraft);
  }
  function finishTitle(previous: string) {
    if (!anchor || !draft) return;
    const title = draft.title.trim() || previous.trim() || anchor.title;
    if (title !== draft.title) change({ ...draft, title });
  }
  function create() {
    if (anchor || !draft?.title.trim()) return;
    const item = { ...draft, title: draft.title.trim() };
    setItems((list) => [item, ...list]);
    setQuery("");
    show(item, true);
  }
  function close() {
    show(null, false);
  }
  return {
    items,
    rows,
    setItems,
    edits: edits.current,
    selected: () => current.current,
    discard() {
      if(draft)edits.current.delete(draft.id);
      close();
    },
    reset() {
      edits.current.clear();
      close();
    },
    anchor,
    draft,
    show,
    open,
    change,
    rebase,
    finishTitle,
    create,
    close,
    query,
    setQuery,
  };
}
type Preferences={pinnedNotePaths:string[];pinnedTaskIds:string[];recentVisits:{path:string;openedAt:string}[];noteSort:"updated"|"title"|"manual";taskSort:"due"|"priority"};
const defaultPreferences:Preferences={pinnedNotePaths:[],pinnedTaskIds:[],recentVisits:[],noteSort:"updated",taskSort:"due"};
type Summary = {path:string;title:string;directory:string};
function fromTask(t:RemoteTask):Task{return {id:t.id,title:t.text,notes:t.notes,timeZone:t.timeZone,remindAtDue:t.remindAtDue,done:t.done,noteId:t.path,line:t.line,version:t.version,scope:t.scope==="work"?"Work":t.scope==="personal"?"Personal":undefined,due:t.dueDate||"",time:t.dueTime||"",priority:t.priority.charAt(0).toUpperCase()+t.priority.slice(1)};}
type RemoteTask = Pick<Task,"notes"|"timeZone"|"remindAtDue"> & {id:string;text:string;done:boolean;path:string;line:number;version:string;scope?:"personal"|"work";dueDate?:string;dueTime?:string;priority:string};
import {online,useOnline} from "../ui/connectivity";
type NoteConflict={id:string;path:string;sha:string|null;content:string|null;message:string};
type Pending<T>={anchor:T|null;draft:T;queued?:boolean;complete?:boolean;conflict?:NoteConflict};
export function useLibrary(account: string | null) {
  const api=window.jarvisWindow;
  const remote=Boolean(api);
  const localNotes = useCollection<Note>(remote ? [] : sampleNotes,remote,isNoteDraftDirty);
  const localTasks = useCollection<Task>(remote ? [] : sampleTasks,remote);
  // Guard only the first refresh. Reopening elsewhere can restore the exact old line and version.
  const confirmedTasks = useRef(new Map<string, { before: string; saved: Task }>());
  useEffect(() => { confirmedTasks.current.clear(); }, [account]);
  const {error:recoveryError,ready:restored,persistNow,kept:editsKept}=useRecovery(account,localNotes,localTasks);
  const [saving,setSaving]=useState(false);
  const [,setQueueTick]=useState(0);
  const connected=useOnline();
  useEffect(()=>api?.onOfflineError?.(()=>setError("Windows could not store an offline copy.")),[api]);
  const queued=[...localNotes.edits.values(),...localTasks.edits.values()].filter(e=>e.queued).length;
  const wasOnline=useRef(connected);
  useEffect(()=>{
    if(connected&&!wasOnline.current)refresh();
    wasOnline.current=connected;
  },[connected]);
  useEffect(()=>{
    if(!connected||!restored||saving||!queued||!account)return;
    const timer=setTimeout(()=>{
      if(!online()||lock.current)return;
      const note=[...localNotes.edits.values()].find(e=>e.queued);
      const task=[...localTasks.edits.values()].find(e=>e.queued);
      if(note)submitNote(note);
      else if(task)submitTask(task);
    },400);
    return ()=>clearTimeout(timer);
  },[connected,restored,saving,queued,account]);
  async function prepare<T extends {id:string}>(edits:Map<string,Pending<T>>,edit:Pending<T>){
    const delayed=!online();
    if(delayed||edits.get(edit.draft.id)?.queued){
      // Persist a claim before sending. A lost receipt must never duplicate a task.
      edits.set(edit.draft.id,{...edit,queued:delayed});
      await persistNow();
    }
    return !delayed;
  }
  const [orders,setOrders]=useState<Record<string,string[]>>({});
  const [noteConflict,setConflict]=useState<{id:string;path:string;sha:string|null;content:string|null;message:string}|null>(null);
  const [directories,setDirectories]=useState<string[]>(remote?[]:folders);
  const [error,setError]=useState("");
  const [loading,setLoading]=useState(false);
  const lock=useRef(false);
  const generation=useRef(0);
  const opening=useRef(0);
  const requestedNote=useRef<string|null>(null);
  const [loadError,setLoadError]=useState("");
  const [tasksError,setTasksError]=useState("");
  // The last tasks added on this PC, newest first, so Home's short list still shows them.
  const [addedTasks,setAddedTasks]=useState<string[]>([]);
  // Answers can arrive out of order: a task list is shown only when it was asked for after the one on screen.
  const tasksAsked=useRef(0),tasksShown=useRef(0),tasksPending=useRef(0);
  const [tasksAnswers,setTasksAnswers]=useState(0);
  const [listedFor,setListedFor]=useState<string|null>(null);
  const chasedPins=useRef(new Map<string,number>()),pinsBefore=useRef<string[]>([]),droppedPins=useRef(new Set<string>());
  const [revision,setRevision]=useState(0);
  // Counts the times the vault changed the open note by completing a task, so the editor takes the new text in place.
  const [noteCarry,setNoteCarry]=useState(0);
  // After a confirmed change, a list asked for before it is out of date.
  function refresh(){tasksShown.current=tasksAsked.current;setRevision(n=>n+1);}
  function showTasks(at:number,items:RemoteTask[]){
    if(at<=tasksShown.current)return false;
    tasksShown.current=at;
    const rows=items.map(fromTask);
    for(const [id,change] of confirmedTasks.current){
      const index=rows.findIndex(t=>t.id===id);
      if(index>=0 && rows[index].version===change.before && rows[index].done!==change.saved.done)rows[index]=change.saved;
      confirmedTasks.current.delete(id);
    }
    localTasks.setItems(rows);setListedFor(account);setTasksError("");
    return true;
  }
  async function askTasks(fresh=false){
    tasksPending.current++;
    try{
      const result=await api!.workspace<{items:RemoteTask[]}>("tasks",{state:"all",...(fresh?{fresh}:{})});
      setTasksAnswers(n=>n+1);
      return result;
    }finally{tasksPending.current--;}
  }
  /** Reads the tasks alone and says whether a new list is shown. The offline copy does not count as one. */
  async function readTasks(){
    const at=++tasksAsked.current,owner=generation.current;
    try{
      const result=await askTasks(true);
      return owner===generation.current&&showTasks(at,result.items);
    }catch(e){
      if(owner===generation.current&&at>tasksShown.current)setTasksError(e instanceof Error?e.message:"Could not load tasks.");
      return false;
    }
  }
  const [prefs,setPrefs]=useState<Preferences>(()=>api?defaultPreferences:{...defaultPreferences,pinnedNotePaths:sampleNotes.filter(n=>n.pinned).map(n=>n.id)});
  const notePins=prefs.pinnedNotePaths;
  // Nor may an older preference read, or one that began before a write finished, put old pins back.
  const prefsAsked=useRef(0),prefsShown=useRef(0);
  async function readPrefs(){
    const at=++prefsAsked.current;
    const next=await api!.workspace<Preferences>("preferences");
    if(at<=prefsShown.current)return null;
    prefsShown.current=at;
    return next;
  }
  async function preference(op:Record<string,unknown>):Promise<boolean> {
    if(!api){
      setPrefs(prev=>{
        if(op.op==="noteSort"&&["updated","title","manual"].includes(String(op.value)))return {...prev,noteSort:op.value as Preferences["noteSort"]};
        if(op.op==="taskSort"&&["priority","due"].includes(String(op.value)))return {...prev,taskSort:op.value as Preferences["taskSort"]};
        if(op.op==="orderNotes"&&Array.isArray(op.paths))return {...prev,pinnedNotePaths:op.paths};
        if(op.op==="orderTasks"&&Array.isArray(op.ids))return {...prev,pinnedTaskIds:op.ids};
        return prev;
      });return true;
    }
    const run=generation.current;
    prefsShown.current=prefsAsked.current;
    try{const next=await api.workspace<Preferences>("preferenceOperations",{operations:[op]});if(generation.current===run){prefsShown.current=prefsAsked.current;setPrefs(next);}return true;}
    catch(e){if(generation.current===run)setError(e instanceof Error?e.message:"Could not sync preferences.");return false;}
  }
  useEffect(()=>{
    if(!api || !account)return;
    let active=true;
    async function sync(){
      if(document.hidden)return;
      try{
        const next=await readPrefs();if(active&&next)setPrefs(next);
      }catch(e){if(active)setError(e instanceof Error?e.message:"Could not sync preferences.");}
    }
    let lastRead=Date.now(), delayed=0;
    const reload=()=>{
      clearTimeout(delayed);
      delayed=window.setTimeout(()=>{lastRead=Date.now();refresh();},450);
    };
    const focus=()=>{if(Date.now()-lastRead>60000)reload();else void sync();};
    const offChat=api.onChatEvent(event=>{if(event.name==="done")reload();});
    const offVoice=api.onVoiceEvent(event=>{if(event.type==="jarvis.voice.response.completed")reload();});
    window.addEventListener("focus",focus);
    const timer=setInterval(sync,30000);
    return ()=>{active=false;offChat();offVoice();clearTimeout(delayed);clearInterval(timer);window.removeEventListener("focus",focus);};
  },[api,account]);
  useEffect(()=>{
    if(!api) return;
    let active=true;
    setLoading(!!account);setLoadError("");setTasksError("");
    if(!account){setOrders({});setConflict(null);localNotes.setItems([]);localTasks.setItems([]);setDirectories([]);setPrefs(defaultPreferences);clearNoteTrail();localNotes.reset();localTasks.reset();return;}
    async function readLibrary(){
      const get=api!.workspace;
      const tasksAt=++tasksAsked.current;
      const loadNotes=async()=>{
        const records = await collectNotes(offset => get<{notes:Summary[];hasMore:boolean}>("notes", {sort:"updated",offset,limit:100}), () => active,
          page=>localNotes.setItems(previous=>previous.length?previous:page));
        if(active) localNotes.setItems(records);
      };
      const results=await Promise.allSettled([loadNotes(),get<{directories:string[]}>("noteTree").then(x=>{if(active)setDirectories(x.directories);}),
        askTasks().then(x=>{if(active)showTasks(tasksAt,x.items);}),
        get<{orders:{parent:string;folders:string[]}[]}>("folderOrder").then(result=>{if(active)setOrders(Object.fromEntries(result.orders.map(o=>[o.parent,o.folders])));}),
        readPrefs().then(x=>{if(active&&x)setPrefs(x);})]);
      if(active){setLoading(false);const failed=results.find(x=>x.status==="rejected");if(failed?.status==="rejected")setLoadError(String(failed.reason?.message??"Could not load the library."));
        const tasksRead=results[2];if(tasksRead.status==="rejected"&&tasksAt>tasksShown.current)setTasksError(String(tasksRead.reason?.message??"Could not load tasks."));}
    }
    void readLibrary();
    return ()=>{active=false;};
  },[account,api,revision]);
  useEffect(()=>{generation.current++;opening.current++;requestedNote.current=null;setError("");setAddedTasks([]);setListedFor(null);chasedPins.current.clear();droppedPins.current.clear();return ()=>{generation.current++;opening.current++;};},[account]);
  // Pins and tasks are read separately, so a pin can arrive before the list that holds its task. Read the tasks
  // again, at most twice per pin: a deleted, completed or unlisted task keeps its pin without a list row.
  useEffect(()=>{
    const pins=prefs.pinnedTaskIds;
    for(const id of pinsBefore.current)if(!pins.includes(id))droppedPins.current.add(id);
    pinsBefore.current=pins;
    // The server shares one vault scan between reads made together, so the next one waits until the read on
    // its way has answered: sent beside it, it would only repeat the same older list.
    if(!api||!account||listedFor!==account||tasksPending.current||!online())return;
    const rows=new Map(localTasks.items.map(task=>[taskPinId(task),task]));
    const missing=pins.filter(id=>!rows.has(id)&&(chasedPins.current.get(id)??0)<2);
    // A task still shown open that lost its pin elsewhere may have been completed or changed there.
    const dropped=[...droppedPins.current].filter(id=>!pins.includes(id)&&rows.get(id)?.done===false);
    droppedPins.current.clear();
    if(!missing.length&&!dropped.length)return;
    const count=(step:number)=>{for(const id of missing)chasedPins.current.set(id,(chasedPins.current.get(id)??0)+step);};
    count(1);
    const owner=generation.current;
    // A read that fails is no attempt: it is made again at the next preference sync, never at once.
    void readTasks().then(shown=>{
      if(shown||owner!==generation.current)return;
      count(-1);
      for(const id of dropped)droppedPins.current.add(id);
    });
  },[prefs.pinnedTaskIds,listedFor,tasksAnswers]);
  function visit(id:string){
    const openedAt=new Date().toISOString();
    if(api)void preference({op:"visit",path:id,openedAt});
    else setPrefs(prev=>({...prev,recentVisits:[{path:id,openedAt},...prev.recentVisits.filter(v=>v.path!==id)].slice(0,50)}));
  }
  async function readNote(id:string):Promise<Note>{
    const data=await api!.workspace<{path:string;content:string;sha:string}>("note",{path:id});
    if(data.path!==id||typeof data.content!=="string"||!data.sha)throw Error("The note version could not be verified.");
    const parts=openMarkdown(data.content,id);
    return {id:data.path,title:parts.title,body:parts.body,folder:id.split("/").slice(0,-1).join("/"),pinned:notePins.includes(id),parts,sha:data.sha};
  }
  async function openNote(id:string){
    setError("");setConflict(null);
    if(!api){localNotes.open(id);visit(id);return;}
    requestedNote.current=id;
    const attempt=++opening.current;
    if(localNotes.edits.has(id)){
      localNotes.open(id);
      setConflict(localNotes.edits.get(id)?.conflict??null);
      return;
    }
    try{
      const note=await readNote(id);
      if(attempt!==opening.current)return;
      localNotes.setItems(list=>list.some(n=>n.id===id)?list.map(n=>n.id===id?note:n):[note,...list]);
      localNotes.show(note,true);
      visit(id);
    }catch(e){if(attempt===opening.current)setError(e instanceof Error?e.message:"Could not open the note.");}
  }
  async function write(run:()=>Promise<void>){
    if(lock.current)return;
    lock.current=true;setSaving(true);setError("");
    const owner=generation.current;
    try{await run();}
    catch(e){
      if(owner!==generation.current)return;
      const message=e instanceof Error?e.message:"Could not confirm the save.";
      if(/HTTP 409/.test(message)){
        refresh();
        setError("This record changed on another device. Your edits are still here.");
      }else setError(message);
    }
    finally{lock.current=false;setSaving(false);}
  }
  function saveNote(){submitNote();}
  function submitNote(edit?:Pending<Note>){
    if(!api){
      if(!localNotes.anchor && localNotes.draft?.title.trim()){localNotes.create();notify("Note created");}
      return;
    }
    const note=edit?.draft??localNotes.draft;if(!note?.title.trim())return;
    if(readLifts(note).some(lift=>liftError(lift.values)))return;
    const run=generation.current;
    void write(async()=>{
      const previous=edit?edit.anchor:localNotes.anchor;
      if(!await prepare(localNotes.edits,{anchor:previous,draft:note})||run!==generation.current)return;
      const content=note.parts?editedMarkdown(note.parts,note.title,note.body):"# "+note.title.trim()+"\n\n"+note.body;
      const path=previous?.id??createNotePath(note.folder,note.title);
      const original=path.split("/").at(-1);
      const gym=gymSession(note);
      const filename=gym&&previous&&gym.filename!==gymSession(previous)?.filename?gym.filename:original;
      const moved=previous && (previous.folder!==note.folder||filename!==original);
      const destination=moved?[note.folder,filename].filter(Boolean).join("/"):undefined;
      const receipt=await api.workspace<{path:string;commit:string}|{conflict:{currentSha:string|null;content:string|null;error:string}}>(previous?"saveNote":"createNote",{path,content,...(previous?{sha:previous.sha}:{}),...(destination?{destination}:{})});
      if(run!==generation.current)return;
      if("conflict" in receipt){
        const conflict={id:note.id,path,sha:receipt.conflict.currentSha,content:receipt.conflict.content,message:receipt.conflict.error};
        const pending=localNotes.edits.get(note.id);
        if(pending)localNotes.edits.set(note.id,{...pending,queued:false,conflict});
        setConflict(conflict);
        await persistNow();
        return;
      }
      setConflict(null);
      if(!receipt.commit||receipt.path!==(destination??path))throw new Error("The saved note could not be verified. Refresh to check the note.");
      localNotes.edits.delete(note.id);
      setEdited(recent=>renameEdit(recent,note.id,receipt.path));
      notify(previous ? "Note saved" : "Note created");
      refresh();
      if(localNotes.selected()===note.id&&(!requestedNote.current||requestedNote.current===note.id)){
        localNotes.close();await openNote(receipt.path);
      }
    });
  }
  function stageConflictCopy(){
    const draft=localNotes.draft;if(!draft)return;
    const copy={...draft,id:crypto.randomUUID(),title:draft.title+" (copy)",sha:undefined};
    localNotes.edits.delete(draft.id);
    localNotes.edits.set(copy.id,{anchor:null,draft:copy});
    // As for a new note: nothing else is requested, so the created copy reopens as a saved note.
    ++opening.current;requestedNote.current=null;
    localNotes.show(copy,false);setConflict(null);
  }
  async function createFolder(parent:string,name:string){
    const run=generation.current;
    const leaf=name.trim().normalize("NFC");
    if(!leaf||leaf.startsWith(".")||/[\\/\\\\?#%]/.test(leaf))throw Error("Enter a folder name without a path separator.");
    const path=[parent,leaf].filter(Boolean).join("/");
    if(directories.includes(path))throw Error("This folder already exists.");
    if(api){const result=await api.workspace<{path:string;commit:string}>("createFolder",{path});if(result.path!==path||!result.commit)throw Error("The new folder could not be verified.");}
    if(run!==generation.current)throw Error("The signed-in account changed.");
    setDirectories(old=>old.includes(path)?old:[...old,path]);return path;
  }
  async function orderFolders(parent:string,folders:string[]){
    const run=generation.current;
    if(api){const receipt=await api.workspace<{parent:string;folders:string[]}>("orderFolders",{parent,folders});if(receipt.parent!==parent||JSON.stringify(receipt.folders)!==JSON.stringify(folders))throw Error("The folder order could not be verified.");}
    if(run===generation.current)setOrders(prev=>({...prev,[parent]:folders}));
  }
  /** Renames a folder (with a destination) or deletes it, with everything below it. The vault counts the folder again and refuses when the page showed other counts; a refusal comes back with the vault's own reason. */
  async function changeFolder(path:string,destination:string|null,noteCount:number,fileCount:number):Promise<{ok:true}|{ok:false;message:string}>{
    const inside=(value:string)=>value===path||value.startsWith(path+"/");
    if([...localNotes.edits.values()].some(edit=>inside(edit.draft.folder)||!!edit.anchor&&inside(edit.anchor.folder)))
      return {ok:false,message:"Save or discard the unsaved changes in this folder first."};
    const run=generation.current;
    try{
      if(api){
        const result=await api.workspace<{path?:string;commit?:string;refused?:{status:number;message:string}}>(destination?"renameFolder":"deleteFolder",
          destination?{path,destination,noteCount}:{path,noteCount,fileCount});
        if(result.refused){
          if(result.refused.status===404||result.refused.status===409)refresh();
          return {ok:false,message:result.refused.message||"The vault refused the change (HTTP "+result.refused.status+")."};
        }
        if(result.path!==(destination??path)||!result.commit)throw Error("The folder change could not be verified. Refresh before retrying.");
      }
    }catch(e){return {ok:false,message:e instanceof Error?e.message:"The folder could not be changed."};}
    if(run!==generation.current)return {ok:false,message:"The signed-in account changed."};
    const next=(value:string)=>destination===null?value:movedPath(value,path,destination);
    const open=localNotes.selected();
    if(open&&inside(open.split("/").slice(0,-1).join("/")))localNotes.close();
    setNoteHistory(history=>history.filter(entry=>!entry.draft||!inside(entry.draft.folder)));
    setConflict(null);
    setDirectories(old=>destination===null?old.filter(d=>!inside(d)):old.map(next));
    localNotes.setItems(rows=>destination===null?rows.filter(n=>!inside(n.folder)):rows.map(n=>inside(n.folder)?{...n,id:next(n.id),folder:next(n.folder)}:n));
    setBranches(old=>new Set([...old].filter(b=>destination!==null||!inside(b)).map(next)));
    if(inside(folder))setFolder(destination===null?path.split("/").slice(0,-1).join("/"):next(folder));
    refresh();
    return {ok:true};
  }
  /** Drops a deleted note from every list, the open view, a pending open and the history of back steps. */
  function forgetNote(id:string){
    localNotes.edits.delete(id);localNotes.setItems(rows=>rows.filter(n=>n.id!==id));
    if(localNotes.selected()===id)localNotes.close();
    if(requestedNote.current===id){++opening.current;requestedNote.current=null;}
    setConflict(c=>c?.id===id?null:c);
    setNoteHistory(history=>history.filter(entry=>entry.draft?.id!==id));
    if(!api)localTasks.setItems(rows=>rows.filter(t=>t.noteId!==id));
  }
  /** Deletes any note of the list, not only the open one. The current version is read first, so the delete names the note the owner confirmed. */
  async function deleteNote(id:string){
    let done=false;
    await write(async()=>{
      const owner=generation.current;
      if(api){
        const data=await api.workspace<{path:string;sha:string}>("note",{path:id});
        if(data.path!==id||!data.sha)throw Error("The note version could not be verified.");
        await api.workspace("deleteNote",{path:id,sha:data.sha});
      }
      if(owner!==generation.current)return;
      forgetNote(id);refresh();done=true;
    });
    return done;
  }
  function deleteRecord(kind:"note"|"task"){
    const note=localNotes.anchor,task=localTasks.anchor;
    return write(async()=>{
      if(kind==="note"&&note){
        if(api)await api.workspace("deleteNote",{path:note.id,sha:note.sha});
        forgetNote(note.id);
      }else if(kind==="task"&&task){
        if(api)await api.workspace("deleteTask",{path:task.noteId,line:task.line,text:task.title,version:task.version});
        localTasks.edits.delete(task.id);localTasks.setItems(rows=>rows.filter(t=>t.id!==task.id));if(localTasks.selected()===task.id)localTasks.close();
      }
      refresh();
    });
  }
  async function sendTaskWrite(task:Task,previous:Task|null,run:number):Promise<Task|null>{
    const common={scope:(task.scope??"Personal").toLowerCase(),priority:task.priority.toLowerCase(),due:task.due||null,time:task.time||null};
    const identity=previous?{path:previous.noteId,line:previous.line,text:previous.title,version:previous.version}:null;
    const exact=!!(task.remindAtDue&&task.priority==="High"&&task.due&&task.time);
    const metadata={
      ...(exact!==!!previous?.remindAtDue?{remindAtDue:exact}:{}),
      ...(task.notes!==previous?.notes&&task.notes!=="[redacted]"?{notes:task.notes}:{}),
      ...(!previous&&task.timeZone?{timeZone:task.timeZone}:{})
    };
    const body=identity?{...identity,...common,newText:task.title.trim()}:{text:task.title.trim(),scope:common.scope,priority:common.priority,...(task.due?{due:task.due}:{}),...(task.time?{time:task.time}:{})};
    const receipt=await api!.workspace<RemoteTask>(previous?"saveTask":"createTask",{...body,...metadata});
    if(run!==generation.current)return null;
    if(!receipt.id||!receipt.version||!receipt.path||!Number.isInteger(receipt.line)||
      previous&&(receipt.path!==previous.noteId||receipt.line!==previous.line||receipt.id!==previous.id)||
      receipt.text!==task.title.trim()&&receipt.text!=="[redacted]"||
      receipt.priority!==common.priority||receipt.scope!==common.scope||
      (receipt.dueDate||null)!==common.due||(receipt.dueTime||null)!==common.time||
      metadata.notes!==undefined&&(receipt.notes??"").trim()!==metadata.notes.trim()||
      metadata.timeZone!==undefined&&receipt.timeZone!==metadata.timeZone||
      !!receipt.remindAtDue!==exact||receipt.done!==(previous?.done??false)){
      refresh();
      throw new Error("The task save could not be verified. Check the list before retrying. Your edits are still here.");
    }
    const saved=fromTask(receipt);
    if(!previous)setAddedTasks(keys=>[taskPinId(saved),...keys].slice(0,addedKept));
    return saved;
  }
  function saveTask(){submitTask();}
  function submitTask(edit?:Pending<Task>){
    if(!api){
      if(!localTasks.anchor && localTasks.draft?.title.trim()){localTasks.create();notify("Task created");}
      return;
    }
    const task=edit?.draft??localTasks.draft;if(!task?.title.trim())return;
    const run=generation.current;
    void write(async()=>{
      const previous=edit?edit.anchor:localTasks.anchor;
      if(!await prepare(localTasks.edits,edit??{anchor:previous,draft:task})||run!==generation.current)return;
      if(edit?.complete&&previous){
        await api.workspace("completeTask",{path:previous.noteId,line:previous.line,text:previous.title,version:previous.version,done:task.done});
        if(run!==generation.current)return;
        localTasks.edits.delete(task.id);if(localTasks.selected()===task.id)localTasks.close();refresh();return;
      }
      const saved=await sendTaskWrite(task,previous,run);
      if(!saved||run!==generation.current)return;
      notify(previous ? "Task saved" : "Task created");
      localTasks.edits.delete(task.id);
      localTasks.setItems(items=>items.some(t=>t.id===saved.id)?items.map(t=>t.id===saved.id?saved:t):[saved,...items]);
      if(localTasks.selected()===task.id)localTasks.show(saved,true);
      refresh();
    });
  }
  /** Creates one task using the native createTask path without touching active drafts, selection, saving lock, or right-hand panes. */
  async function quickCreateTask(rawTitle:string,dueAt:string|null,targetScope:Scope):Promise<QuickCreateTaskResult>{
    const title=rawTitle.trim().slice(0,400);
    if(!title)return {ok:false,error:"Enter a task title."};
    const task=buildTaskDraft(title,dueAt,targetScope);
    if(!api){
      localTasks.setItems(items=>[task,...items]);
      notify("Task created");
      return {ok:true,task};
    }
    if(!account)return {ok:false,error:"Sign in to add a task."};
    const run=generation.current;
    try{
      if(!online()){
        try{
          await prepare(localTasks.edits,{anchor:null,draft:task});
        }catch(e){
          localTasks.edits.delete(task.id);
          throw e;
        }
        if(run!==generation.current)return {ok:false,error:"",stale:true};
        setQueueTick(n=>n+1);
        notify("Task queued for sync");
        return {ok:true,task,queued:true};
      }
      const saved=await sendTaskWrite(task,null,run);
      if(!saved||run!==generation.current)return {ok:false,error:"",stale:true};
      notify("Task created");
      localTasks.setItems(items=>items.some(t=>t.id===saved.id)?items.map(t=>t.id===saved.id?saved:t):[saved,...items]);
      refresh();
      return {ok:true,task:saved};
    }catch(e){
      if(run!==generation.current)return {ok:false,error:"",stale:true};
      const message=e instanceof Error?e.message:"Could not confirm the save.";
      return {
        ok:false,
        error:/HTTP 409/.test(message)?"This record changed on another device. Try adding the task again.":message,
      };
    }
  }
  // Accepted titles must still save after leaving Home. Only an account change
  // or closing the app ends this queue. Never replay a previous account's tasks.
  const homeTaskEntry=useMemo(()=>{
    const listeners=new Set<()=>void>();
    const controller=createHomeTaskEntryController({
      createTask:({title,scope,dueAt})=>binding.write
        ? binding.write(title,dueAt,scope)
        : Promise.resolve({ok:false as const,stale:true,error:""}),
      onChange:()=>listeners.forEach(listener=>listener()),
    });
    const binding={write:null as typeof quickCreateTask|null};
    return {...controller,binding,subscribe:(listener:()=>void)=>{
      listeners.add(listener);
      return ()=>{ listeners.delete(listener); };
    }};
  },[account]);
  useLayoutEffect(()=>{
    homeTaskEntry.binding.write=quickCreateTask;
    return ()=>{homeTaskEntry.binding.write=null;};
  });
  // The note the owner last changed, kept per account in memory only, so "the note I was editing" names it.
  const [edited,setEdited]=useState<{account:string|null;ids:string[]}>({account:null,ids:[]});
  useEffect(()=>setEdited({account:null,ids:[]}),[account]);
  function changeNote(note:Note){
    if(localNotes.selected()===note.id)setEdited(recent=>recordEdit(recent,account,note.id));
    localNotes.change(note);
  }
  const notes={...localNotes,change:changeNote,rows:remote?localNotes.rows.map(n=>({...n,pinned:notePins.includes(n.id)})):localNotes.rows,items:remote?localNotes.items.map(n=>({...n,pinned:notePins.includes(n.id)})):localNotes.items,open:openNote,close:()=>{++opening.current;requestedNote.current=null;localNotes.close();},create:saveNote};
  // The editor's anchor is the comparison baseline for unsaved changes, not the current completion state.
  const tasks={...localTasks,rows:localTasks.items,create:saveTask,change:(task:Task)=>localTasks.change(
    !api&&task.remindAtDue&&(!task.due||!task.time||task.priority!=="High")?{...task,remindAtDue:false}:task
  )};
  const [folder, setFolder] = useState("");
  const [branches,setBranches]=useState<Set<string>>(new Set());
  useEffect(()=>{setBranches(new Set());setFolder("");},[account]);
  useEffect(()=>{
    if(!folder)return;
    setBranches(previous=>{
      const expanded=new Set(previous);
      for(let path=folder;path;path=path.split("/").slice(0,-1).join("/"))expanded.add(path);
      return expanded;
    });
  },[folder]);
  const [scope, setScope] = useState<Scope>("All");
  const [noteHistory, setNoteHistory] = useState<
    { folder: string; query: string; draft: Note | null; existing: boolean; position?: NotePosition }[]
  >([]);
  const returning = useRef<{ id: string; position: NotePosition } | null>(null);
  function clearNoteTrail() {
    setNoteHistory([]);
    returning.current = null;
  }
  function openSource(id: string, position?: NotePosition) {
    if (notes.anchor?.id === id) return;
    const source = notes.items.find((item) => item.id === id);
    if (!source && !remote) return;
    setNoteHistory((history) => [
      ...history,
      {
        folder,
        query: notes.query,
        draft: notes.draft,
        existing: !!notes.anchor, position,
      },
    ]);
    setFolder(source?.folder ?? id.split("/").slice(0,-1).join("/"));
    notes.setQuery("");
    notes.open(id);
  }
  function backFromNote() {
    const previous = noteHistory.at(-1);
    if (!previous) return notes.close();
    setNoteHistory(noteHistory.slice(0, -1));
    setFolder(previous.folder);
    notes.setQuery(previous.query);
    returning.current = previous.draft && previous.position ? { id: previous.draft.id, position: previous.position } : null;
    if (previous.existing && previous.draft) notes.open(previous.draft.id);
    else notes.show(previous.draft, false);
  }
  function newNote() {
    clearNoteTrail();
    ++opening.current;requestedNote.current=null;
    setConflict(null);
    notes.show(
      { id: crypto.randomUUID(), title: "", body: "", folder, pinned: false },
      false,
    );
  }
  function taskScope(task: Task): Exclude<Scope, "All"> {
    if(task.scope) return task.scope;
    return notes.items
      .find((note) => note.id === task.noteId)
      ?.folder.split("/")[0] === "Work"
      ? "Work"
      : "Personal";
  }
  function buildTaskDraft(title:string,dueAt:string|null,targetScope:Scope):Task {
    const source = notes.items.find((note) =>
      targetScope === "Work"
        ? note.folder.startsWith("Work")
        : note.folder.startsWith("Personal"),
    );
    return {
      id: crypto.randomUUID(),
      title:title.slice(0,400),
      noteId: (source ?? notes.items[0])?.id ?? "",
      ...(remote?{scope:targetScope==="Work"?"Work" as const:"Personal" as const}:{}),
      // A task gets a date only when one was chosen.
      due:dueAt?.slice(0,10)??"",
      time: "",
      priority: "Normal",
      done: false,
    };
  }
  function newTask(){suggestTask("",null,scope);}
  function suggestTask(title:string,dueAt:string|null,targetScope:Scope,time="") {
    tasks.show({...buildTaskDraft(title,dueAt,targetScope),time}, false);
  }
  function togglePreviewNotePin(note:Note){
    const pinned=!note.pinned;localNotes.change({...note,pinned});
    setPrefs(p=>({...p,pinnedNotePaths:pinned?[note.id,...p.pinnedNotePaths.filter(id=>id!==note.id)]:p.pinnedNotePaths.filter(id=>id!==note.id)}));
  }
  function taskPinId(task:Task) {
    return remote ? task.noteId+"#"+task.version : task.id;
  }
  function taskPinned(task:Task) {
    return !task.done && prefs.pinnedTaskIds.includes(taskPinId(task));
  }
  function pinTask(task:Task){
    if(task.done || remote&&!task.version)return;
    const id=taskPinId(task), pinned=taskPinned(task);
    if(remote){
      const run=generation.current;
      // Unpinning here says nothing new about the task.
      if(pinned)pinsBefore.current=pinsBefore.current.filter(key=>key!==id);
      // The row keeps the saved state; the change is kept on this PC and sent again with the next preference sync.
      void preference({op:pinned?"unpinTask":"pinTask",id}).then(saved=>{
        if(!saved&&run===generation.current)notify((pinned?"Unpin":"Pin")+" not confirmed. Jarvis tries again on the next sync.",{error:true,tag:"task-pin"});
      });
      return;
    }
    setPrefs(p=>({...p,pinnedTaskIds:pinned?p.pinnedTaskIds.filter(key=>key!==id):[id,...p.pinnedTaskIds.filter(key=>key!==id)]}));
  }
  function copyTask(){
    const draft=tasks.draft;
    if(!draft)return;
    const copy={...draft,id:crypto.randomUUID(),done:false,version:undefined,line:undefined};
    tasks.edits.delete(draft.id);
    tasks.edits.set(copy.id,{anchor:null,draft:copy});
    tasks.show(copy,false);
    setError("");
  }
  /** The open note as saved and as it reads now. A task in it is matched to its line there, never by guessing. */
  function noteInView(path:string){
    const entry=localNotes.edits.get(path);
    const shown=localNotes.selected()===path;
    const saved=entry?entry.anchor:shown?localNotes.anchor:null;
    const edited=entry?entry.draft:shown?localNotes.draft:null;
    return {entry,saved:saved?.parts?saved:null,edited};
  }
  // The vault has changed a task line (a repeat adds the next date, a done date is written). The open note takes its version and
  // keeps whatever the owner typed on top of it, so neither the task nor the edits are lost. Answers what to tell the owner.
  async function carryTaskChange(path:string,entry:Pending<Note>|undefined,plan:{savedLine:number;editedLine:number}|null){
    try{
      const fresh=await readNote(path);
      if(localNotes.edits.get(path)!==entry)return "The note changed while the task was saved. Reopen the note to see the task's new state.";
      if(!entry||!plan){
        localNotes.setItems(list=>list.map(n=>n.id===path?fresh:n));
        if(localNotes.selected()===path){localNotes.show(fresh,true);setNoteCarry(n=>n+1);}
        return "";
      }
      const next=rebaseTick({saved:entry.anchor,edited:entry.draft,fresh,...plan});
      if(!next)return "The note was also changed elsewhere. Your edits are still here; Save will show both versions.";
      localNotes.rebase(path,next.anchor,next.draft);
      setNoteCarry(n=>n+1);
      return "";
    }catch{return "The task changed, but the note could not be reloaded. Reopen the note to see it.";}
  }
  function toggleTask(id: string) {tickTask(id);}
  /**
   * Ticking inside the open note. The vault completes and reopens the task, so a repeat continues and nothing is stamped by hand.
   * Answers false when the tick is only a text change the note can take itself (a plain task the vault does not know yet), and true
   * when it was handled here, so the editor changes nothing more.
   */
  function tickInNote(path:string,tick:{line:number;text:string;done:boolean}):boolean{
    if(!api)return false;
    const {entry,saved,edited}=noteInView(path);
    if(!edited)return false;
    // A note never saved (new, or a conflict copy) has no line the vault knows, and its id is a random key, not a path.
    const fileLine=saved?fileLineOf(saved,edited,tick.line):-1;
    const task=fileLine>0?tasks.items.find(t=>t.noteId===path&&t.line===fileLine):undefined;
    if(!saved||!task||!online()||entry?.conflict||entry?.queued){
      if(!isRepeating(tick.text))return false;
      // Saving never makes the vault list a task in a note outside its task folders, so "save first" would send the owner in a circle.
      setError(!task&&!inTaskFolder(saved?path:edited.folder+"/note.md")
        ?"Jarvis tracks tasks only in Personal and Work notes, so this repeating task can't be ticked here with its next date kept. Move the note there to tick it."
        :"Save the note first, then tick the repeating task, so its next date is kept.");
      return true;
    }
    if(task.done===tick.done){setError("The task list is out of date. It is refreshing; try again.");refresh();return true;}
    tickTask(task.id,saved);
    return true;
  }
  /** `seen` is the saved note a task was ticked in: the task must be on that very line in the vault. */
  function tickTask(id: string, seen?: Note) {
    if(api&&!online()&&!localTasks.edits.has(id)){
      const task=tasks.items.find(t=>t.id===id);
      if(task)submitTask({anchor:task,draft:{...task,done:!task.done},complete:true});
      return;
    }
    if(api&&localTasks.edits.has(id)){setError("Save or discard the task changes before marking it complete or reopening it.");return;}
    const task=tasks.items.find(t=>t.id===id);
    if(!task)return;
    const done=!task.done;
    const message=done ? "Task completed" : "Task reopened";
    if(api){
      // A note the owner has open reads from its own saved version, so the vault's change is carried into it afterwards.
      const open=noteInView(task.noteId);
      let plan:{savedLine:number;editedLine:number}|null=null;
      if(open.entry&&open.saved){
        if(open.entry.conflict||open.entry.queued||!open.edited){setError("Save or discard the note changes before marking this task complete or reopening it.");return;}
        const planned=planTick(open.saved,open.edited,task.line);
        if(planned.refused!==undefined){setError(planned.refused);return;}
        plan=planned;
      }
      const base=open.entry?open.saved:seen??null;
      void write(async()=>{
        const owner=generation.current;
        // The line the owner sees must be the line the vault's task record was read from.
        if(base&&!(task.line&&task.version&&await sameTaskLine(base,task.line,task.version)))throw Error("HTTP 409");
        const receipt=await api.workspace<RemoteTask & {nextTask?:RemoteTask}>("completeTask",{
          path:task.noteId,line:task.line,text:task.title,version:task.version,done
        });
        if(owner!==generation.current)return;
        refresh();
        if(!receipt?.version || receipt.done!==done || receipt.path!==task.noteId){
          throw Error("The task change could not be verified. Check the refreshed list.");
        }
        // Repeats may insert a line and change several IDs. Let the full read reconcile those.
        if(!receipt.nextTask && receipt.id===id && receipt.line===task.line && task.version && receipt.priority && typeof receipt.text==="string"){
          const saved=fromTask(receipt);
          confirmedTasks.current.set(id,{before:task.version,saved});
          localTasks.setItems(rows=>rows.map(t=>t.id===id && t.version===task.version?saved:t));
        }
        if(tasks.selected()===id)tasks.close();
        // Reopening a completed repeat would leave the next occurrence in place.
        if(receipt.nextTask || receipt.id!==id || receipt.line!==task.line)notify(message);
        else notify(message,{task:{id,done,version:receipt.version}});
        const problem=open.saved?await carryTaskChange(task.noteId,open.entry,plan):"";
        if(problem&&owner===generation.current)setError(problem);
      });
      return;
    }
    setPrefs(p=>({...p,pinnedTaskIds:p.pinnedTaskIds.filter(key=>key!==id)}));
    tasks.setItems(list=>list.map(t=>t.id===id ? {...t,done} : t));
    if(tasks.selected()===id)tasks.close();
    notify(message,{task:{id,done,version:task.version}});
  }
  return {
    account,remote,connected,queued,editsKept,error:error||loadError||recoveryError,tasksError,addedTasks,loading,saving,revision,noteCarry,refresh:()=>{setError("");refresh();},directories,orders,createFolder,changeFolder,orderFolders,deleteRecord,deleteNote,noteConflict,stageConflictCopy,saveNote,saveTask,prefs,preference,visit,
    notes,
    tasks,
    folder,branches,setBranches,
    setFolder,
    scope,
    setScope,
    newNote,
    newTask,suggestTask,homeTaskEntry,
    taskScope,
    copyTask,toggleTask,tickInNote, togglePreviewNotePin, pinTask, taskPinned, taskPinId,
    openSource,
    backFromNote, clearNoteTrail, returning,
    previousNote: noteHistory.at(-1)?.draft,
    recentEdits: account && edited.account===account ? edited.ids : [],
  };
}
export type Library = ReturnType<typeof useLibrary>;
