import { useNoteSearch } from "../library/useNoteSearch";
import { ConversationSearch } from "./ConversationSearch";
import { SearchPane,type Detail } from "./SearchPane";
import type { PaneSize } from "./PaneResizer";
import { DesktopGraph } from "./DesktopGraph";
import { useEffect, useMemo, useState } from "react";
import { motion } from "motion/react";
import { ArrowUpRight, CheckCircle, Circle, FileText, MagnifyingGlass } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import type { PreviewChat } from "./usePreviewChat";
import { formatDate, type Library, type Note, type Task } from "../library/useLibrary";
import "./desktop-overview.css";
import "./search-space.css";

type Props = {
  pane?:PaneSize;
  library: Library;
  chat: PreviewChat;
  reduced: boolean;
  account: string | null;
  navigate: (section: "chat" | "tasks" | "notes") => void;
};

/** The Search page: the note graph with its search field, and the matching tasks, notes and conversation. */
export function DesktopOverview({ pane, library, chat, reduced, navigate, account }: Props) {
  const [detail,setDetail]=useState<Detail>(),[hidden,hide]=useState(false);
  const [width,setWidth]=useState(40);
  const [text,setText]=useState(""),[query,setQuery]=useState(""),[folder,setFolder]=useState("");
  useEffect(()=>{
    const timer=setTimeout(()=>setQuery(text.trim()),text.trim()?160:0);
    return ()=>clearTimeout(timer);
  },[text]);
  useEffect(()=>{setDetail(undefined);hide(false);},[query,folder,account]);
  const indexed = useNoteSearch(account, query, library.revision);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  function matches(...fields: string[]) {
    const text = fields.join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }
  const tasks = library.tasks.items.filter(t => (!folder || t.noteId?.startsWith(folder+"/") || library.taskScope(t)===folder) && matches(t.title, t.due, t.priority, library.taskScope(t)));
  const found = library.remote && indexed.connected && terms.length ? indexed.rows : library.notes.items.filter(n => matches(n.title, n.folder, n.body));
  const notes=folder?found.filter(n=>n.folder===folder||n.folder.startsWith(folder+"/")):found;
  const pathKey=JSON.stringify(query?[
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
  const rows=query?<div className="search-matches" key={query}><div className="overview-columns" data-search>
        <section><h2>Tasks</h2>
          {tasks.length ? tasks.map(t => <div key={t.id} data-node-path={t.noteId} className="overview-task">
            <IconButton label={(t.done ? "Reopen " : "Complete ") + t.title} onClick={() => library.toggleTask(t.id)}>{t.done ? <CheckCircle size={20}/> : <Circle size={20}/>}</IconButton>
            <Button variant="row" onClick={() => showTask(t)}><span className="library-row-text"><strong>{t.title}</strong><small>{[library.taskScope(t), t.due ? formatDate(t.due) : "", t.time].filter(Boolean).join(" · ")}</small></span><ArrowUpRight size={15}/></Button>
          </div>) : <p>No matching tasks.</p>}
        </section>
        <section><h2>Notes</h2>
          {indexed.error ? <p role="alert">{indexed.error} <Button variant="quiet" onClick={indexed.retry}>Retry search</Button></p> : indexed.pending ? <p role="status">Searching notes…</p> : notes.length ? notes.map(n => <Button key={n.id} data-node-path={n.id} variant="row" onClick={() => showNote(n)}><FileText size={20}/><span className="library-row-text"><strong>{n.title}</strong><small>{n.folder || "Vault"}</small></span><ArrowUpRight size={15}/></Button>) : <p>No matching notes.</p>}
        </section>
      </div>
      <ConversationSearch onHit={hit=>setDetail({kind:"Conversation",hit})} query={query} account={account} chat={chat}/>
      </div>:null;
  return <motion.div className="desktop-overview" initial={reduced ? false : { opacity: 0, y: 9 }}
    animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, ease: "easeOut" }}>
    <div className="overview-scroll search-space" data-query={!!query} data-pane={!!host} data-still={reduced}>
      <DesktopGraph account={account} search={query} searchField={<label className="overview-search"><MagnifyingGlass size={20} /><input autoFocus type="search" value={text} onChange={event => {setText(event.target.value);event.target.closest(".overview-scroll")?.scrollTo(0,0);}} aria-label="Search notes, tasks and conversation" maxLength={500} placeholder="Search notes, tasks and conversation" /></label>} highlight={paths} onFolder={setFolder}
        onNote={noteAt}/>
      {hidden&&query&&<Button className="show-search-results" variant="quiet" onClick={()=>hide(false)}>Show results<ArrowUpRight size={15}/></Button>}
      {host&&!hidden&&(query||detail)?
        <SearchPane library={library} source={id=>noteAt(id,id.split("/").slice(0,-1).join("/"),detail?.kind==="Task"?detail:undefined)} pane={pane??{width,setWidth}} reduced={reduced} host={host} detail={detail}
          back={()=>setDetail(detail?.kind==="Note"?detail.parent:undefined)} close={()=>{hide(true);setDetail(undefined);}}>
          {rows}
        </SearchPane>:!host?rows:null}
    </div>
  </motion.div>;
}
