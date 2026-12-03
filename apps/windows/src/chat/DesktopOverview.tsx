import { HomeActivity,type HealthRoute } from "./HomeActivity";
import { useNoteSearch } from "../library/useNoteSearch";
import { HealthCapture } from "./HealthCapture";
import "./desktop-health.css";
import { ConversationSearch } from "./ConversationSearch";
import { TodayBrief } from "./TodayBrief";
import { SearchPane,type Detail } from "./SearchPane";
import type { PaneSize } from "./PaneResizer";
import { DesktopGraph } from "./DesktopGraph";
import { useEffect, useMemo, useRef, useState } from "react";
import { motion } from "motion/react";
import { Barbell, PersonSimpleRun, ArrowUpRight, CheckCircle, Circle, FileText, MagnifyingGlass, NotePencil, Plus } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import { ChatComposer } from "./ChatComposer";
import type { PreviewChat } from "./usePreviewChat";
import { formatDate, localDate, type Library, type Note, type Task } from "../library/useLibrary";
import "./desktop-overview.css";
import "./search-space.css";

type Props = {
  pane?:PaneSize;
  records:{inspectNote:(id:string)=>void;inspectTask:(id:string)=>void;createRecord:(kind:"notes"|"tasks")=>void};
  page: "home" | "search";
  library: Library;
  chat: PreviewChat;
  reduced: boolean;
  account: string | null;
  openHealth:(route:HealthRoute)=>void;
  openCalendar: () => void;
  navigate: (section: "chat" | "tasks" | "notes") => void;
};

export function DesktopOverview({ records,pane,page, library, chat, reduced, navigate, account, openHealth, openCalendar }: Props) {
  const [entry,setEntry]=useState<"lift"|"workout">();
  const [saved,setSaved]=useState("");
  const [detail,setDetail]=useState<Detail>(),[hidden,hide]=useState(false);
  const [width,setWidth]=useState(40);
  const [text,setText]=useState(""),[query,setQuery]=useState(""),[folder,setFolder]=useState("");
  useEffect(()=>{
    const timer=setTimeout(()=>setQuery(text.trim()),text.trim()?160:0);
    return ()=>clearTimeout(timer);
  },[text]);
  const input = useRef<HTMLTextAreaElement>(null);

  useEffect(()=>{setDetail(undefined);hide(false);},[query,folder,account]);
  const today = localDate();
  const search = page === "search";
  const indexed = useNoteSearch(account, search ? query : "", library.revision);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  function matches(...fields: string[]) {
    const text = fields.join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }
  const tasks = search
    ? library.tasks.items.filter(t => (!folder || t.noteId?.startsWith(folder+"/") || library.taskScope(t)===folder) && matches(t.title, t.due, t.priority, library.taskScope(t)))
    : library.tasks.items.filter(t => !t.done && t.due && t.due <= today).sort((a,b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  const found = search
    ? library.remote && indexed.connected && terms.length ? indexed.rows : library.notes.items.filter(n => matches(n.title, n.folder, n.body))
    : library.notes.items.filter(n => n.pinned);
  const notes=search&&folder?found.filter(n=>n.folder===folder||n.folder.startsWith(folder+"/")):found;
  const pathKey=JSON.stringify(search&&query?[
    ...(!indexed.pending?notes.map(n=>n.id):[]),
    ...tasks.flatMap(t=>t.noteId?[t.noteId]:[])
  ]:[]);
  const paths=useMemo<string[]>(()=>JSON.parse(pathKey),[pathKey]);
  function openNote(note: Note) {
    library.setFolder(note.folder);
    library.notes.setQuery("");
    library.notes.open(note.id);
    navigate("notes");
  }
  function openTask(task: Task) {
    library.setScope("All");
    library.tasks.setQuery("");
    library.tasks.open(task.id);
    navigate("tasks");
  }
  function start(kind: "notes" | "tasks") {
    records.createRecord(kind);
  }
  const host=document.querySelector<HTMLElement>(".desktop-columns");
  function showNote(note:Note,parent?:Detail){
    hide(false);
    library.notes.close();void library.notes.open(note.id);
    setDetail({kind:"Note",note,parent,open:()=>openNote(note)});
  }
  function noteAt(path:string,directory:string,parent?:Detail){
    showNote(library.notes.items.find(n=>n.id===path)??{id:path,folder:directory,title:path.split("/").at(-1)??path,body:"",pinned:false},parent);
  }
  function showTask(task:Task){
    library.tasks.open(task.id);
    const selected:Detail={kind:"Task",task,open:()=>openTask(task)};
    setDetail(selected);
  }
  const rows=(!search||query)?<div className={search?"search-matches":"home-records"} key={search?query:"home"}><div className="overview-columns" data-search={search}>
        <section><h2>{search ? "Tasks" : "Due by today"}</h2>
          {tasks.length ? tasks.map(t => <div key={t.id} data-node-path={search?t.noteId:undefined} className="overview-task">
            <IconButton label={(t.done ? "Reopen " : "Complete ") + t.title} onClick={() => library.toggleTask(t.id)}>{t.done ? <CheckCircle size={20}/> : <Circle size={20}/>}</IconButton>
            <Button variant="row" onClick={() => search?showTask(t):records.inspectTask(t.id)}><span className="library-row-text"><strong>{t.title}</strong><small>{[library.taskScope(t), t.due ? formatDate(t.due) : "", t.time].filter(Boolean).join(" · ")}</small></span><ArrowUpRight size={15}/></Button>
          </div>) : <p>{search ? "No matching tasks." : "Nothing due today."}</p>}
        </section>
        <section><h2>{search ? "Notes" : "Pinned notes"}</h2>
          {indexed.error ? <p role="alert">{indexed.error} <Button variant="quiet" onClick={indexed.retry}>Retry search</Button></p> : indexed.pending ? <p role="status">Searching notes…</p> : notes.length ? notes.map(n => <Button key={n.id} data-node-path={search?n.id:undefined} variant="row" onClick={() => search?showNote(n):records.inspectNote(n.id)}><FileText size={20}/><span className="library-row-text"><strong>{n.title}</strong><small>{n.folder || "Vault"}</small></span><ArrowUpRight size={15}/></Button>) : <p>{search ? "No matching notes." : "Your pinned notes appear here."}</p>}
        </section>
      </div>
      {search&&!!query&&<ConversationSearch onHit={hit=>setDetail({kind:"Conversation",hit})} query={query} account={account} chat={chat}/>}
      </div>:null;
  return <motion.div className="desktop-overview" initial={reduced ? false : { opacity: 0, y: 9 }}
    animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, ease: "easeOut" }}>
    <div className={search?"overview-scroll search-space":"overview-scroll"} data-query={!!query} data-pane={!!host} data-still={reduced}>
      {search ? null :
        <div className="overview-date"><time dateTime={today}>{new Intl.DateTimeFormat(undefined,{weekday:"long",month:"long",day:"numeric"}).format(new Date())}</time>
          <div className="overview-actions"><Button onClick={() => start("notes")}><NotePencil size={17}/>New note</Button><Button onClick={() => start("tasks")}><Plus size={17}/>New task</Button>
            <IconButton label="Log workout" onClick={()=>{setSaved("");setEntry("workout");}}><PersonSimpleRun size={20}/></IconButton>
            <IconButton label="Log lift" onClick={()=>{setSaved("");setEntry("lift");}}><Barbell size={20}/></IconButton></div>
        </div>}
      {!search&&entry&&<HealthCapture account={account} key={entry} kind={entry} onClose={()=>setEntry(undefined)} onSaved={message=>{setEntry(undefined);setSaved(message);}}/>}
      {!search&&saved&&<p role="status">{saved}</p>}
      {!search && <TodayBrief refresh={saved} account={account} today={today} openCalendar={openCalendar} reduced={reduced}/>}
      {!search&&<HomeActivity key={today+saved} today={today} account={account} open={openHealth}/>}
      {search&&<DesktopGraph account={account} search={query} searchField={<label className="overview-search"><MagnifyingGlass size={20} /><input autoFocus type="search" value={text} onChange={event => {setText(event.target.value);event.target.closest(".overview-scroll")?.scrollTo(0,0);}} aria-label="Search notes, tasks and conversation" maxLength={500} placeholder="Search notes, tasks and conversation" /></label>} highlight={paths} onFolder={setFolder}
        onNote={noteAt}/>}
      {search&&hidden&&query&&<Button className="show-search-results" variant="quiet" onClick={()=>hide(false)}>Show results<ArrowUpRight size={15}/></Button>}
      {search?(host&&!hidden&&(query||detail)?
        <SearchPane library={library} source={id=>noteAt(id,id.split("/").slice(0,-1).join("/"),detail?.kind==="Task"?detail:undefined)} pane={pane??{width,setWidth}} reduced={reduced} host={host} detail={detail}
          back={()=>setDetail(detail?.kind==="Note"?detail.parent:undefined)} close={()=>{hide(true);setDetail(undefined);}}>
          {query&&rows}
        </SearchPane>:!host&&query?rows:null):rows}
      {!search && library.prefs.recentVisits.length>0 && <section><h2>Recent notes</h2>{library.prefs.recentVisits.slice(0,6).map(v=><Button variant="row" key={v.path} onClick={()=>records.inspectNote(v.path)}><FileText size={17}/>{library.notes.items.find(n=>n.id===v.path)?.title??v.path}</Button>)}</section>}
    </div>
    {!search && <ChatComposer chat={chat} full reduced={reduced} composer={input} onSend={() => navigate("chat")} onVoice={() => { navigate("chat"); chat.dispatch({type:"voice", active:true}); if (!chat.busy) chat.dispatch({type:"capture", input:"voice"}); }}/>}
  </motion.div>;
}
