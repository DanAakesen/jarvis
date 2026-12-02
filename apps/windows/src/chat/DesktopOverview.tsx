import { HomeActivity,type HealthRoute } from "./HomeActivity";
import { useNoteSearch } from "../library/useNoteSearch";
import { HealthCapture } from "./HealthCapture";
import "./desktop-health.css";
import { ConversationSearch } from "./ConversationSearch";
import { TodayBrief } from "./TodayBrief";
import { useRef, useState } from "react";
import { motion } from "motion/react";
import { Barbell, PersonSimpleRun, ArrowUpRight, CheckCircle, Circle, FileText, MagnifyingGlass, NotePencil, Plus } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import { ChatComposer } from "./ChatComposer";
import type { PreviewChat } from "./usePreviewChat";
import { formatDate, localDate, type Library, type Note, type Task } from "../library/useLibrary";
import "./desktop-overview.css";

type Props = {
  page: "home" | "search";
  library: Library;
  chat: PreviewChat;
  reduced: boolean;
  account: string | null;
  openHealth:(route:HealthRoute)=>void;
  openCalendar: () => void;
  navigate: (section: "chat" | "tasks" | "notes") => void;
};

export function DesktopOverview({ page, library, chat, reduced, navigate, account, openHealth, openCalendar }: Props) {
  const [entry,setEntry]=useState<"lift"|"workout">();
  const [saved,setSaved]=useState("");
  const [query, setQuery] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const today = localDate();
  const search = page === "search";
  const indexed = useNoteSearch(account, search ? query : "");
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  function matches(...fields: string[]) {
    const text = fields.join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  }
  const tasks = search
    ? library.tasks.items.filter(t => matches(t.title, t.due, t.priority, library.taskScope(t)))
    : library.tasks.items.filter(t => !t.done && t.due && t.due <= today).sort((a,b) => a.due.localeCompare(b.due) || a.time.localeCompare(b.time));
  const notes = search
    ? library.remote && terms.length ? indexed.rows : library.notes.items.filter(n => matches(n.title, n.folder, n.body))
    : library.notes.items.filter(n => n.pinned);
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
    if (kind === "notes") library.newNote();
    else library.newTask();
    navigate(kind);
  }
  return <motion.div className="desktop-overview" initial={reduced ? false : { opacity: 0, y: 9 }}
    animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.2, ease: "easeOut" }}>
    <div className="overview-scroll">
      {search ? <label className="overview-search"><MagnifyingGlass size={20} /><input autoFocus type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search notes, tasks and conversation" maxLength={500} placeholder="Search notes, tasks and conversation" /></label> :
        <div className="overview-date"><time dateTime={today}>{new Intl.DateTimeFormat(undefined,{weekday:"long",month:"long",day:"numeric"}).format(new Date())}</time>
          <div className="overview-actions"><Button onClick={() => start("notes")}><NotePencil size={17}/>New note</Button><Button onClick={() => start("tasks")}><Plus size={17}/>New task</Button>
            <IconButton label="Log workout" onClick={()=>{setSaved("");setEntry("workout");}}><PersonSimpleRun size={20}/></IconButton>
            <IconButton label="Log lift" onClick={()=>{setSaved("");setEntry("lift");}}><Barbell size={20}/></IconButton></div>
        </div>}
      {!search&&entry&&<HealthCapture key={entry} kind={entry} onClose={()=>setEntry(undefined)} onSaved={message=>{setEntry(undefined);setSaved(message);}}/>}
      {!search&&saved&&<p role="status">{saved}</p>}
      {!search && <TodayBrief key={saved} account={account} today={today} openCalendar={openCalendar} reduced={reduced}/>}
      {!search&&<HomeActivity key={today+saved} today={today} account={account} open={openHealth}/>}
      {search&&<ConversationSearch query={query} account={account} chat={chat}/>}
      <div className="overview-columns">
        <section><h2>{search ? "Tasks" : "Due by today"}</h2>
          {tasks.length ? tasks.map(t => <div key={t.id} className="overview-task">
            <IconButton label={(t.done ? "Reopen " : "Complete ") + t.title} onClick={() => library.toggleTask(t.id)}>{t.done ? <CheckCircle size={20}/> : <Circle size={20}/>}</IconButton>
            <Button variant="row" onClick={() => openTask(t)}><span className="library-row-text"><strong>{t.title}</strong><small>{[library.taskScope(t), t.due ? formatDate(t.due) : "", t.time].filter(Boolean).join(" · ")}</small></span><ArrowUpRight size={15}/></Button>
          </div>) : <p>{search ? "No matching tasks." : "Nothing due today."}</p>}
        </section>
        <section><h2>{search ? "Notes" : "Pinned notes"}</h2>
          {indexed.error ? <p role="alert">{indexed.error} <Button variant="quiet" onClick={indexed.retry}>Retry search</Button></p> : indexed.pending ? <p role="status">Searching notes…</p> : notes.length ? notes.map(n => <Button key={n.id} variant="row" onClick={() => openNote(n)}><FileText size={20}/><span className="library-row-text"><strong>{n.title}</strong><small>{n.folder || "Vault"}</small></span><ArrowUpRight size={15}/></Button>) : <p>{search ? "No matching notes." : "Your pinned notes appear here."}</p>}
        </section>
      </div>
      {!search && library.prefs.recentVisits.length>0 && <section><h2>Recent notes</h2>{library.prefs.recentVisits.slice(0,6).map(v=><Button variant="row" key={v.path} onClick={()=>{library.setFolder(v.path.split("/").slice(0,-1).join("/"));void library.notes.open(v.path);navigate("notes");}}><FileText size={17}/>{library.notes.items.find(n=>n.id===v.path)?.title??v.path}</Button>)}</section>}
    </div>
    {!search && <ChatComposer chat={chat} full reduced={reduced} composer={input} onSend={() => navigate("chat")} onVoice={() => { navigate("chat"); chat.dispatch({type:"voice", active:true}); if (!chat.busy) chat.dispatch({type:"capture", input:"voice"}); }}/>}
  </motion.div>;
}
