import { Loading } from "../design/Loading";
import { useRef, useState } from "react";
import type { Routine } from "@jarvis/contracts";
import { ArrowClockwise, CaretLeft, CaretRight, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import { count, Pane } from "../settings/parts";
import { useWorkspaceRead } from "./useWorkspaceRead";

type Row={id:string;type:string;title:string;snippet:string};
type Version={content:string;revision:number;changedAt:string;source?:{messageId?:string}};
type Memory=Row & {content:string;history:Version[]};
type Page={items?:Row[];routines?:Routine[];hasMore?:boolean;count?:number};
const validPage=(p:Page)=>Array.isArray(p?.items)||Array.isArray(p?.routines);
let demo:Memory[]=[{id:"1",type:"memory",title:"Morning briefing",snippet:"Include today's appointments.",content:"Include today's appointments.",history:[]}];
let routines:Routine[]=[{id:"preview",kind:"browser",key:"preview",goal:"Open my daily report",steps:[]}];
const previewMemories=()=>({items:demo});
const previewRoutines=()=>({routines});
const api=window.jarvisWindow;

function Source({id}:{id:string}){
  const [text,setText]=useState("");
  async function show(){
    try{
      const page=await api?.workspace<{messages:{id:string;text:string}[]}>("history",{sourceMessageId:id});
      setText(page?.messages.find(m=>String(m.id)===String(id))?.text||"Source message unavailable.");
    }catch{setText("Could not load the source message.");}
  }
  return text?<blockquote>{text}</blockquote>:<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>void show()}>Read source message</button>;
}

function RecordEditor({row,routine,refresh}:{row:Memory;routine?:Routine;refresh:()=>void}){
  const [value,setValue]=useState(row.content);
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function save(remove:boolean){
    if(busy)return;
    setBusy(true);
    setError("");
    try{
      const id=String(row.id), text=value.trim();
      if(api){
        const current=routine
          ? (await api.workspace<{routines:Routine[]}>("routines")).routines.find(r=>r.id===id)
          : await api.workspace<Memory>("memoryDetail",{id});
        if(!current||("content" in current?current.content:current.name??current.goal)!==row.content)
          throw Error("This changed on another device. Copy your edits and refresh before trying again.");
        await api.workspace(routine?(remove?"deleteRoutine":"renameRoutine"):(remove?"forgetMemory":"saveMemory"),{id,text});
      }else if(routine){
        routines=remove?routines.filter(r=>r.id!==id):routines.map(r=>r.id===id?{...r,name:text}:r);
      }else{
        demo=remove?demo.filter(m=>m.id!==id):demo.map(m=>m.id===id?{...m,content:text,snippet:text}:m);
      }
      refresh();
    }catch(e){setError(e instanceof Error?e.message:"Unable to save.");}
    finally{setBusy(false);setConfirm(false);}
  }
  return <div className="jv-record">
    {routine?<span className="jv-field"><input aria-label="Routine name" maxLength={80} value={value} disabled={busy} onChange={e=>setValue(e.target.value)}/></span>
      :<textarea className="jv-textbox" aria-label="Memory" rows={4} maxLength={2000} value={value} disabled={busy} onChange={e=>setValue(e.target.value)}/>}
    {routine&&(routine.steps.length?<><span className="jv-sub">Steps, in order (read only)</span>
      <ol>{routine.steps.map((step,i)=><li key={i}><span className="jv-count">{i+1}</span>{step.operation.replaceAll("_"," ")} {step.target?.name??step.keys?.join(" + ")}</li>)}</ol></>
      :<span className="jv-sub">This routine has no recorded steps.</span>)}
    {!!row.history.length&&<details><summary>History</summary>
      {row.history.map(v=><article key={v.revision}><small>{new Date(v.changedAt).toLocaleString()}</small><p>{v.content}</p>
        {v.source?.messageId&&<Source id={v.source.messageId}/>}</article>)}
    </details>}
    {error&&<p className="jv-setalert" role="alert"><WarningCircle/>{error}</p>}
    <footer>{confirm?<><span className="jv-grow">{routine?"Delete this routine?":"Forget this memory?"}</span>
      <button type="button" className="jv-btn jv-btn--sm" onClick={()=>setConfirm(false)} disabled={busy}>Cancel</button>
      <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={busy} onClick={()=>void save(true)}>{routine?"Delete":"Forget"}</button></>
      :<><span className="jv-grow"/><span className="jv-sub jv-num">{count(value.length,routine?80:2000)}</span>
        <button type="button" className="jv-btn jv-btn--sm" aria-label={routine?"Delete routine":"Forget memory"} disabled={busy} onClick={()=>setConfirm(true)}>{routine?"Delete":"Forget"}</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={busy||value===row.content||!value.trim()} onClick={()=>void save(false)}>Save changes</button></>}
    </footer>
  </div>;
}

export function SavedKnowledge({account,isRoutine}:{account:string|null;isRoutine:boolean}){
  const [input,setInput]=useState("");
  const [query,setQuery]=useState("");
  const [offset,setOffset]=useState(0);
  const [selected,setSelected]=useState<string>();
  const [detail,setDetail]=useState<Memory>();
  const [error,setError]=useState("");
  const page=useWorkspaceRead<Page>(account,isRoutine?"routines":"memories",isRoutine?{}:{query,offset:String(offset)},isRoutine?previewRoutines:previewMemories,validPage);
  const rows=isRoutine?(page.data?.routines??[]).map(r=>({id:r.id,title:r.name??r.goal,snippet:r.kind==="pc"?"PC":"Browser",type:"routine"}))
    :(page.data?.items??[]).filter(r=>r.type==="memory");
  const visible=isRoutine||!api?rows.filter(r=>(r.title+" "+r.snippet).toLowerCase().includes(query.toLowerCase())):rows;
  const request=useRef(0);
  function reset(){request.current++;setSelected(undefined);setDetail(undefined);setError("");}
  const refresh=()=>{reset();page.refresh();};
  async function select(row:Row){
    const wasOpen=selected===row.id;
    reset();
    if(wasOpen)return;
    const token=request.current;
    setSelected(row.id);
    try{
      const item=isRoutine?{...row,content:row.title,history:[]}:api?await api.workspace<Memory>("memoryDetail",{id:String(row.id)}):demo.find(m=>m.id===row.id);
      if(token===request.current)setDetail(item);
    }catch(e){if(token===request.current)setError(e instanceof Error?e.message:"Could not open this item.");}
  }
  const size=page.data?.count??visible.length;
  return <Pane footer={<span className="jv-sub">{isRoutine?"Each routine is saved on its own. Delete asks once.":"Each memory is saved on its own. Forget asks once before it removes the memory."}</span>}>
    <form className="jv-setbar" onSubmit={e=>{e.preventDefault();reset();setQuery(input.trim());setOffset(0);}}>
      <label className="jv-field jv-grow"><MagnifyingGlass/>
        <input aria-label="Search saved items" type="search" placeholder={isRoutine?"Find a routine":"Find a memory"} maxLength={500} value={input} onChange={e=>{setInput(e.target.value);if(!e.target.value){reset();setQuery("");setOffset(0);}}}/></label>
      <button type="submit" className="jv-btn">Search</button>
      {(offset>0||page.data?.hasMore)&&<>
        {!!visible.length&&<span className="jv-sub jv-num">{offset+1} – {offset+size}</span>}
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Previous" title="Previous" disabled={!offset} onClick={()=>{reset();setOffset(Math.max(0,offset-50));}}><CaretLeft/></button>
        <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Next" title="Next" disabled={!page.data?.hasMore} onClick={()=>{reset();setOffset(offset+(page.data?.count??50));}}><CaretRight/></button>
      </>}
      <button type="button" className="jv-icon-btn jv-icon-btn--fill" aria-label="Refresh saved items" title="Refresh saved items" onClick={refresh}><ArrowClockwise/></button>
    </form>
    {(error||page.error)&&<p className="jv-setalert" role="alert"><WarningCircle/>{error||page.error}</p>}
    {!visible.length&&!page.error&&(page.loading?<Loading rows={5} bare/>:<div className="jv-empty" role="status"><MagnifyingGlass/>No matching items</div>)}
    {!!visible.length&&<section className="jv-setsec"><div className="jv-setlist">{visible.map(row=><article className={"jv-know"+(selected===row.id?" is-open":"")} key={row.id}>
      <button type="button" className="jv-know__row" aria-expanded={selected===row.id} onClick={()=>void select(row)}>
        <span><b>{row.title}</b><small>{row.snippet}</small></span><CaretRight/>
      </button>
      {selected===row.id&&(detail?.id===row.id?<RecordEditor row={detail} routine={page.data?.routines?.find(r=>r.id===row.id)} refresh={refresh}/>:!error&&<p className="jv-sub" role="status">Opening…</p>)}
    </article>)}</div></section>}
  </Pane>;
}
