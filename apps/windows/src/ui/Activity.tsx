import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, Bell, Check, X } from "@phosphor-icons/react";
import { Button, IconButton } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { Jobs, Suggestions, type TaskSuggestion } from "./BackgroundActivity";
import "./activity.css";

type Feed={
  confirmations:{id:string;summary:string;expiresAt:string}[];
  running:{id:string;title:string;activity:string}[];
  items:{id:string;category:string;title:string;at:string}[];
};
const sample:Feed={confirmations:[],running:[],items:[{id:"1",category:"release",title:"A new release is available",at:new Date().toISOString()}]};
const preview=()=>({...sample});
const valid=(s:Feed)=>Array.isArray(s?.confirmations)&&Array.isArray(s.running)&&Array.isArray(s.items);

export function useActivity(account:string|null,focus:(id:string)=>boolean,create:(item:TaskSuggestion)=>boolean){
  const feed=useWorkspaceRead(account,"activity",{},preview,valid);
  const refresh=useRef(feed.refresh);
  refresh.current=feed.refresh;
  useEffect(()=>{
    if(!account)return;
    let timer=0;
    const update=()=>{if(!timer)timer=window.setTimeout(()=>{timer=0;refresh.current();},240);};
    const off=window.jarvisWindow?.onWorkspaceEvent(e=>{
      if(["ready","now","job","board"].includes(e.type))update();
    });
    window.addEventListener("focus",update);
    return ()=>{off?.();clearTimeout(timer);window.removeEventListener("focus",update);};
  },[account]);
  const pending=feed.data?.confirmations.filter(c=>Date.parse(c.expiresAt)>Date.now())??[];
  const expires=Math.min(...pending.map(c=>Date.parse(c.expiresAt)));
  useEffect(()=>{
    if(!Number.isFinite(expires))return;
    const timer=window.setTimeout(()=>refresh.current(),Math.max(10,expires-Date.now()+25));
    return ()=>clearTimeout(timer);
  },[expires]);
  const [target,setTarget]=useState<string|null>(null);
  useEffect(()=>setTarget(null),[account]);
  return {...feed,pending,account,focus,create,target,setTarget};
}

export function Activity({feed,widget=false}:{feed:ReturnType<typeof useActivity>;widget?:boolean}){
  const dialog=useRef<HTMLDialogElement>(null);
  const [tab,setTab]=useState("Recent");
  const [version,setVersion]=useState(0);
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    const sheet=dialog.current;
    const parent=sheet?.closest(widget?".panel-shell":".full-chat-main");
    if(!open||!sheet||!parent)return;
    const position=()=>{
      const r=parent.getBoundingClientRect();
      const width=Math.min(400,r.width-20);
      sheet.style.width=width+"px";
      sheet.style.left=(r.right-width-10)+"px";
      sheet.style.top=(r.top+10)+"px";
      sheet.style.maxHeight=(r.height-20)+"px";
    };
    position();
    const observer=new ResizeObserver(position);
    observer.observe(parent);
    sheet.showModal();
    return ()=>observer.disconnect();
  },[open,widget]);
  async function act(id:string,decision?:"approve"|"reject"){
    if(busy)return;
    setBusy(true);
    setError("");
    try{
      if(window.jarvisWindow)await window.jarvisWindow.workspace(decision?"resolveConfirmation":"dismissActivity",{id,decision});
      else sample.items=sample.items.filter(item=>item.id!==id);
    }catch(e){
      const message=e instanceof Error?e.message:"The server could not confirm your choice.";
      setError(message.includes("404")?"This request is no longer available.":message);
    }finally{feed.refresh();setBusy(false);}
  }
  const show=()=>{setTab("Recent");setError("");setOpen(true);feed.refresh();};
  useEffect(()=>{
    if(!feed.target)return;
    show();
    if(!feed.pending.some(c=>c.id===feed.target))setError("This request has expired or was resolved on another device.");
  },[feed.target]);
  if(widget&&!feed.pending.length&&!open&&!feed.target)return null;
  return <>
    {widget?<Button variant="quiet" className="widget-attention" onClick={show}><Bell size={15}/>Review request</Button>
      :<IconButton label="Activity" aria-haspopup="dialog" className="activity-trigger" data-attention={feed.pending.length>0} onClick={show}><Bell size={19}/></IconButton>}
    <dialog className="attention-sheet" ref={dialog} aria-label="Activity" onClose={()=>{setOpen(false);feed.setTarget(null);}}
      onKeyDown={e=>{if(e.key==="Escape")e.stopPropagation();}}
      onClick={e=>{if(e.target===dialog.current)dialog.current?.close();}}>
      {open&&<div>
        <header><h2>Activity</h2><IconButton label="Refresh activity" onClick={()=>{feed.refresh();setVersion(n=>n+1);}}><ArrowClockwise size={17}/></IconButton>
          <IconButton label="Close activity" onClick={()=>dialog.current?.close()}><X size={17}/></IconButton></header>
        {(error||feed.error)&&<p role="alert">{error||feed.error}</p>}
        {[...feed.pending].sort((a,b)=>Number(b.id===feed.target)-Number(a.id===feed.target)).map(c=><article key={c.id}><small>Needs approval · expires {new Date(c.expiresAt).toLocaleTimeString()}</small>
          <p>{c.summary}</p><footer>
            <Button disabled={busy||feed.loading} onClick={()=>void act(c.id,"reject")}>Decline</Button>
            <Button variant="primary" disabled={busy||feed.loading} onClick={()=>void act(c.id,"approve")}><Check size={15}/>Approve</Button>
          </footer></article>)}
        {!widget&&<nav className="attention-tabs" aria-label="Activity sections">
          {["Recent","Jobs","Suggestions"].map(name=><Button key={name} aria-pressed={tab===name} variant="quiet" onClick={()=>{setTab(name);setError("");}}>{name}</Button>)}
        </nav>}
        {tab==="Jobs"&&<Jobs key={version} account={feed.account} open={id=>{if(!feed.focus(id))return false;dialog.current?.close();return true;}}/>}
        {tab==="Suggestions"&&<Suggestions key={version} account={feed.account} create={item=>{
          if(feed.create(item))dialog.current?.close();else setError("Finish the current task draft before adding another.");
        }}/>}
        {tab==="Recent"&&feed.data?.running.map(task=><article key={task.id}><small>Working</small><p>{task.title}</p><small>{task.activity}</small></article>)}
        {tab==="Recent"&&feed.data?.items.map(item=><article key={item.id}>
          <IconButton label="Dismiss activity" disabled={busy||feed.loading} onClick={()=>void act(item.id)}><X size={16}/></IconButton>
          <small>{item.category} · {new Date(item.at).toLocaleString()}</small><p>{item.title}</p>
        </article>)}
        {tab==="Recent"&&!feed.pending.length&&!feed.data?.items.length&&!feed.data?.running.length&&!feed.error&&<p role="status">{feed.loading?"Checking activity…":"All caught up"}</p>}
      </div>}
    </dialog>
  </>;
}
