import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, ArrowUpRight, CaretLeft, Bell, Check, X } from "@phosphor-icons/react";
import { Button, IconButton } from "./Controls";
import { useWorkspaceRead } from "./useWorkspaceRead";
import {trackReminders} from "../../shared/reminders.mjs";
import { Jobs, Reminder, Suggestions, type TaskSuggestion } from "./BackgroundActivity";
import {resolveFactory,type FactoryLocation} from "../chat/factory-navigation";
import type {Project} from "../chat/factory-data";
import "./activity.css";

type Feed={
  confirmations:{id:string;summary:string;expiresAt:string}[];
  running:{id:string;title:string;activity:string}[];
  items:{id:string;category:string;title:string;at:string;link?:string|null}[];
};
const sample:Feed={confirmations:[],running:[{id:"31",title:"Restore keyboard focus",activity:"Checking keyboard navigation"}],items:[{id:"2",category:"attention",title:"Polish the calendar transition",link:"task:32",at:new Date().toISOString()},{id:"3",category:"release",title:"Deployment completed",at:new Date().toISOString()},{id:"1",category:"release",title:"A new release is available",at:new Date().toISOString()}]};
const preview=()=>({...sample});
const valid=(s:Feed)=>Array.isArray(s?.confirmations)&&Array.isArray(s.running)&&Array.isArray(s.items);

export function useActivity(account:string|null,focus:(id:string)=>boolean,create:(item:TaskSuggestion)=>boolean,navigate:()=>void,chat:()=>void,notifications:boolean){
  const feed=useWorkspaceRead(account,"activity",{},preview,valid);
  useEffect(()=>{
    const api=window.jarvisWindow;
    if(!account||!notifications||!api)return;
    const track=trackReminders();
    let active=true,busy=false,timer=0,delay=30000;
    async function poll(){
      if(!active||busy||!api)return;
      busy=true;clearTimeout(timer);
      try{
        const {items}=await api.workspace<{items:unknown[]}>("findings",{state:"open"});
        if(active)for(const id of track(items))api.notify("reminder",id);
        delay=30000;
      }catch{delay=Math.min(delay*2,300000);}
      finally{busy=false;if(active)timer=window.setTimeout(poll,delay);}
    }
    void poll();
    window.addEventListener("online",poll);
    return ()=>{active=false;clearTimeout(timer);window.removeEventListener("online",poll);};
  },[account,notifications]);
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
  const [factory,setFactory]=useState<FactoryLocation>();
  useEffect(()=>{setTarget(null);setFactory(undefined);},[account]);
  return {...feed,pending,account,focus,create,target,setTarget,factory,setFactory,navigate,chat};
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
  const itemTarget=feed.target?.startsWith("activity:")?feed.target.slice(9):null;
  const reminderId=feed.target?.startsWith("reminder:")?feed.target.slice(9):null;
  const discuss=()=>{
    if(!dialog.current?.open)return;
    dialog.current.close();feed.setTarget(null);feed.chat();
  };
  const intent=useRef(0);
  async function task(id:string){
    if(busy)return;
    const ticket=++intent.current;
    setBusy(true);setError("");
    try{
      const api=window.jarvisWindow;
      const sample=api?null:await import("../chat/factory-data");
      const projects=api?await api.workspace<Project[]>("factoryProjects",{}):sample!.sampleProjects();
      const projectId=await resolveFactory({taskId:id},projects,
        async id=>api?api.workspace("factoryTask",{id,eventLimit:"1"}):sample!.sampleDetail(id),
        async()=>{throw Error("Missing task ID.");});
      if(ticket!==intent.current||!dialog.current?.open)return;
      if(document.querySelector('[data-factory-project][data-creating="yes"]'))throw Error("Finish the current Factory request first.");
      dialog.current.close();
      feed.setTarget(null);
      feed.setFactory({projectId,taskId:id,commandId:crypto.randomUUID()});
      feed.navigate();
    }catch(e){if(ticket===intent.current)setError(e instanceof Error?e.message:"Could not open this task.");}
    finally{setBusy(false);}
  }
  const openTask=(id:string,title:string)=> <div><Button className="activity-task" variant="quiet"
    aria-label={"Open Factory task "+title} disabled={busy} onClick={()=>void task(id)}>
    <span>{title}</span><ArrowUpRight size={15} aria-hidden/>
  </Button></div>;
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
  async function dismissGroup(items:Feed["items"]){
    if(busy)return;
    setBusy(true);setError("");
    try{
      // Match iPhone: clear the visible snapshot only. New arrivals stay.
      for(const {id} of items){
        if(!dialog.current?.open)break;
        try{
          if(window.jarvisWindow)await window.jarvisWindow.workspace("dismissActivity",{id});
          else sample.items=sample.items.filter(item=>item.id!==id);
        }catch(e){if(!(e instanceof Error&&e.message.includes("HTTP 404")))throw e;}
      }
    }catch{setError("Could not dismiss every item. Check the remaining activity.");}
    finally{feed.refresh();setBusy(false);}
  }
  const groups=new Map<string,Feed["items"]>();
  for(const item of feed.data?.items??[]){
    const group=groups.get(item.category)??[];
    group.push(item);groups.set(item.category,group);
  }
  const activityRow=(item:Feed["items"][number])=><article key={item.id} data-selected={item.id===itemTarget}>
          <IconButton label="Dismiss activity" disabled={busy||feed.loading} onClick={()=>void act(item.id)}><X size={16}/></IconButton>
          <small>{item.category} · {new Date(item.at).toLocaleString()}</small>
          {item.link&&/^task:[1-9]\d{0,18}$/.test(item.link)?openTask(item.link.slice(5),item.title):<p>{item.title}</p>}
        </article>;
  const show=()=>{setTab("Recent");setError("");setOpen(true);feed.refresh();};
  useEffect(()=>{
    if(!feed.target)return;
    show();

  },[feed.target]);
  const found=!!feed.data?.items.some(i=>i.id===itemTarget);
  useEffect(()=>{
    if(open&&found)dialog.current?.querySelector('[data-selected=true]')?.scrollIntoView({block:"nearest"});
  },[open,found,itemTarget]);
  const missing=!reminderId&&!feed.loading&&feed.data&&feed.target&&(itemTarget
    ? !feed.data.items.some(i=>i.id===itemTarget)
    : !feed.pending.some(c=>c.id===feed.target));
  if(widget&&!feed.pending.length&&!open&&!feed.target)return null;
  return <>
    {widget?<Button variant="quiet" className="widget-attention" onClick={show}><Bell size={15}/>Review request</Button>
      :<IconButton label="Activity" aria-haspopup="dialog" className="activity-trigger" data-attention={feed.pending.length>0} onClick={show}><Bell size={19}/></IconButton>}
    <dialog className="attention-sheet" ref={dialog} aria-label="Activity" onClose={()=>{intent.current++;setOpen(false);feed.setTarget(null);}}
      onKeyDown={e=>{if(e.key==="Escape")e.stopPropagation();}}
      onClick={e=>{if(e.target===dialog.current)dialog.current?.close();}}>
      {open&&<div>
        <header>{reminderId&&<IconButton label="Back to activity" onClick={()=>feed.setTarget(null)}><CaretLeft size={17}/></IconButton>}
          <h2>{reminderId?"Task reminder":"Activity"}</h2><IconButton label="Refresh activity" onClick={()=>{feed.refresh();setVersion(n=>n+1);}}><ArrowClockwise size={17}/></IconButton>
          <IconButton label="Close activity" onClick={()=>dialog.current?.close()}><X size={17}/></IconButton></header>
        {reminderId?<Reminder key={reminderId+":"+version} account={feed.account} id={reminderId} discuss={discuss}/>:<>
        {missing&&!feed.error&&<p role="status">This item expired or was resolved on another device.</p>}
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
        {tab==="Suggestions"&&<Suggestions discuss={discuss} key={version} account={feed.account} create={item=>{
          if(feed.create(item))dialog.current?.close();else setError("Finish the current task draft before adding another.");
        }}/>}
        {tab==="Recent"&&feed.data?.running.map(task=><article key={task.id}><small>Working</small>{openTask(task.id,task.title)}<small>{task.activity}</small></article>)}
        {tab==="Recent"&&Array.from(groups,([category,items])=><section key={category}>
          {activityRow(items[0])}
          {items.length>1&&<div className="activity-older">
            <Button variant="quiet" aria-label={"Dismiss "+items.length+" "+category+" updates"}
              disabled={busy||feed.loading} onClick={()=>void dismissGroup(items)}>Dismiss group</Button>
            <details key={itemTarget??category} open={items.slice(1).some(i=>i.id===itemTarget)||undefined}>
              <summary>{items.length-1} earlier {items.length===2?"update":"updates"}</summary>
              {items.slice(1).map(activityRow)}
            </details>
          </div>}
        </section>)}
        {tab==="Recent"&&!feed.pending.length&&!feed.data?.items.length&&!feed.data?.running.length&&!feed.error&&<p role="status">{feed.loading?"Checking activity…":"All caught up"}</p>}
        </>}
      </div>}
    </dialog>
  </>;
}
