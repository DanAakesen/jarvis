import {useState} from "react";
import {CaretDown,ThumbsDown,ThumbsUp,Archive} from "@phosphor-icons/react";
import {Button} from "../design/Buttons";
import {Loading} from "../design/Loading";
import {useWorkspaceRead} from "./useWorkspaceRead";
import {useEpochRefresh} from "./ProactiveOwner";
import {validItem,validDetail,stamp,inboxRows,inboxKey,ambiguousIds,confirmsClose,type InboxItem,type InboxDetail} from "./proactive-data";

const empty=()=>({items:[] as InboxItem[],truncated:false});
const valid=(v:ReturnType<typeof empty>)=>Array.isArray(v?.items)&&typeof v.truncated==="boolean"&&v.items.every(validItem);
const noDetail=():{item:InboxDetail}=>{throw Error("No saved Inbox item.");};
type Props={account:string|null;openNote:(path:string)=>void;editing:(path:string)=>boolean};
function Detail({account,row,openNote,editing,refresh}:Props&{row:InboxItem;refresh:(warning?:string)=>void}){
  const read=useWorkspaceRead(account,"inboxItem",{id:row.id},noDetail,validDetail);
  const [receipt,setReceipt]=useState<InboxDetail>();
  const [busy,setBusy]=useState(false);
  const [confirm,setConfirm]=useState(false);
  const [error,setError]=useState("");
  const item=receipt??read.data?.item;
  // An item that is open when the page refreshes is read again, so the next rating or close carries the current version.
  useEpochRefresh(()=>{if(busy)return;setReceipt(undefined);read.refresh();});
  const dirty=editing(row.path);
  async function send(action:"up"|"down"|"close"){
    if(!item||busy||dirty||item.closed||!window.jarvisWindow)return;
    setBusy(true);
    try{
      const data=await window.jarvisWindow.workspace<{item:InboxDetail}>(action==="close"?"closeInboxItem":"rateInboxItem",
        {id:item.id,expectedSha:item.sha,...(action==="close"?{}:{rating:action})});
      if(action==="close"){
        if(!confirmsClose(row,data?.item))throw Error("Unexpected destination.");
      }else{
        if(!validDetail(data)||data.item.id!==row.id||data.item.path!==row.path||data.item.lastFeedback!==action)
          throw Error("Update could not be verified.");
        setReceipt(data.item);
      }
      refresh();
    }catch{
      if(action==="close")refresh("Could not verify the move. Check Open and Closed before trying again.");
      setError("Reload the item before making another change.");
    }
    finally{setBusy(false);setConfirm(false);}
  }
  const exact=item&&item.id===row.id&&item.path===row.path&&item.closed===row.closed;
  const disabled=busy||dirty||!!error||read.loading;
  return <div className="pi-detail">
    {read.loading?<Loading rows={2}/>:!exact||read.error?<><p>{row.excerpt}</p>
      <p className="jv-sub" role="status">Inbox details unavailable. Open the saved note to read it.</p></>:
      <>
        <p className="pi-body">{item.content.replace(/<!--\s*jarvis-inbox:[a-f0-9]+\s*-->/gi,"").trim()||item.excerpt}</p>
        <div className="pi-meta">{item.path}</div>
        {item.lastNudgedAt&&<div className="pi-meta">Last nudge · {stamp(item.lastNudgedAt)}</div>}
        {item.lastFeedback&&<div className="pi-meta">{item.lastFeedback==="up"?"Useful":"Not useful"} {stamp(item.lastFeedbackAt)}</div>}
        {dirty&&<p role="status">Save or discard your note edits before changing this item.</p>}
        {!item.closed&&<div className="pi-actions">
          <Button disabled={disabled} aria-pressed={item.lastFeedback==="up"} onClick={()=>void send("up")}><ThumbsUp/>Useful</Button>
          <Button disabled={disabled} aria-pressed={item.lastFeedback==="down"} onClick={()=>void send("down")}><ThumbsDown/>Not useful</Button>
          {!confirm&&<Button disabled={disabled} onClick={()=>setConfirm(true)}><Archive/>Close item</Button>}
        </div>}
        {confirm&&<div className="pi-actions">Move this note to Inbox/Closed?
          <Button disabled={busy} onClick={()=>setConfirm(false)}>Cancel</Button>
          <Button disabled={disabled} onClick={()=>void send("close")}>Move to Closed</Button>
        </div>}
      </>}
    {error&&<p role="alert">{error}</p>}
    <div className="pi-actions">
      <Button disabled={busy} onClick={()=>openNote(row.path)}>Open in Notes</Button>
      {(error||read.error||!exact&&!read.loading)&&<Button disabled={busy||read.loading} onClick={()=>{setReceipt(undefined);setError("");read.refresh();}}>Reload item</Button>}
    </div>
  </div>;
}

export function InboxNotes(props:Props){
  const [scope,setScope]=useState("all");
  const [closed,setClosed]=useState(false);
  const [search,setSearch]=useState("");
  const [selected,setSelected]=useState("");
  const [warning,setWarning]=useState("");
  const page=useWorkspaceRead(props.account,"inboxItems",{...(scope==="all"?{}:{scope}),includeClosed:closed},empty,valid);
  useEpochRefresh(page.refresh);
  const rows=inboxRows(page.data?.items??[],closed,search);
  const duplicates=ambiguousIds(page.data?.items??[]);
  return <>
    <div className="pi-actions">
      <label className="jv-field jv-grow"><input type="search" aria-label="Search Inbox" placeholder="Find a note…" value={search} onChange={e=>setSearch(e.target.value)}/></label>
      <select className="jv-select" aria-label="Scope" value={scope} onChange={e=>setScope(e.target.value)}>
        <option value="all">All scopes</option><option value="work">Work</option><option value="personal">Personal</option>
      </select>
      <select className="jv-select" aria-label="Inbox status" value={closed?"closed":"open"} onChange={e=>setClosed(e.target.value==="closed")}>
        <option value="open">Open</option><option value="closed">Closed</option>
      </select>
    </div>
    {page.loading&&!page.data&&<Loading rows={3}/>}
    {warning&&<p role="alert">{warning} <Button onClick={()=>setWarning("")}>Dismiss</Button></p>}
    {page.error&&<p role="alert">Could not refresh the Inbox. <Button onClick={page.refresh}>Retry</Button></p>}
    {page.data&&<div className="pi-meta" role="status">{rows.length} {closed?"closed":"open"} {rows.length===1?"note":"notes"} · {page.data.truncated?"Filtered from the first 200 notes":"Newest first"}</div>}
    <div className="jv-setlist pi-list">{rows.map(item=>{
      const key=inboxKey(item),open=selected===key;
      return <article key={key}>
        <button type="button" className="pi-summary" aria-expanded={open} onClick={()=>setSelected(open?"":key)}>
          <span className="pi-meta">{[stamp(item.createdAt)||stamp(item.date)||"Undated",item.scope==="work"?"Work":item.scope==="personal"?"Personal":"Unscoped",item.lastFeedback==="up"?"Useful":item.lastFeedback==="down"?"Not useful":""].filter(Boolean).join(" · ")}</span>
          <strong>{item.title}</strong><CaretDown/>
          {!open&&item.excerpt&&<span className="pi-excerpt">{item.excerpt}</span>}
        </button>
        {open&&(duplicates.has(item.id)?<div className="pi-detail">
          <p>{item.excerpt}</p><div className="pi-meta">{item.path}</div>
          <p role="status">Multiple notes share this ID. Rating and closing are unavailable.</p>
          <Button onClick={()=>props.openNote(item.path)}>Open in Notes</Button>
        </div>:<Detail {...props} row={item} refresh={message=>{setWarning(message??"");page.refresh();}}/>)}
      </article>;
    })}</div>
  </>;
}
