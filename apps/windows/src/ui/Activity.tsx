import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, ArrowUpRight, CaretLeft, Trash, Bell, Check, X } from "@phosphor-icons/react";
import { Button, IconButton } from "../design/Buttons";
// The bell and the widget's line stand in the shell, which draws its own controls.
import { Button as ShellButton, IconButton as ShellIconButton } from "../design/Buttons";
import { useWorkspaceRead } from "./useWorkspaceRead";
import { Jobs, Reminder, Suggestions, type TaskSuggestion } from "./BackgroundActivity";
import {type FactoryLocation} from "../chat/factory-navigation";
import {resolveTask} from "../chat/resolve-task";
import {notify,useNotifications} from "../design/Feedback";
import "./activity.css";

type Feed={
  confirmations:{id:string;summary:string;expiresAt:string}[];
  running:{id:string;title:string;activity:string}[];
  items:{id:string;category:string;title:string;at:string;link?:string|null}[];
};
const sample:Feed={confirmations:[],running:[{id:"31",title:"Restore keyboard focus",activity:"Checking keyboard navigation"}],items:[{id:"2",category:"attention",title:"Polish the calendar transition",link:"task:32",at:new Date().toISOString()},{id:"3",category:"release",title:"Deployment completed",at:new Date().toISOString()},{id:"1",category:"release",title:"A new release is available",at:new Date().toISOString()}]};
const preview=()=>({...sample});
const valid=(s:Feed)=>Array.isArray(s?.confirmations)&&Array.isArray(s.running)&&Array.isArray(s.items);

export function useActivity(account:string|null,focus:(id:string)=>boolean,create:(item:TaskSuggestion)=>boolean,navigate:()=>void,chat:()=>void){
  const alerts=useNotifications(account);
  const seen=useRef<Set<string>|null>(null);
  useEffect(()=>{seen.current=null;},[account]);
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
  const [deciding,setDeciding]=useState("");
  const lock=useRef(new Set<string>());
  const owner=useRef(account);
  owner.current=account;
  const [resolved,setResolved]=useState<string[]>([]);
  useEffect(()=>{setResolved([]);setDeciding("");},[account]);
  const pending=feed.data?.confirmations.filter(c=>!resolved.includes(c.id)&&Date.parse(c.expiresAt)>Date.now())??[];
  async function decide(id:string,decision:"approve"|"reject"){
    if(!account||owner.current!==account||!window.jarvisWindow||lock.current.has(id))return;
    if(!pending.some(c=>c.id===id&&Date.parse(c.expiresAt)>Date.now())){
      notify("This request is no longer available.",{error:true});feed.refresh();return;
    }
    lock.current.add(id);
    setDeciding(id);
    try{
      await window.jarvisWindow.workspace("resolveConfirmation",{id,decision});
      if(owner.current!==account)return;
      setResolved(previous=>[id,...previous].slice(0,100));
      notify(decision==="approve"?"Approval sent.":"Request declined.");
    }catch(e){
      if(owner.current!==account)return;
      const expired=e instanceof Error&&e.message.includes("404");
      if(expired)setResolved(previous=>[id,...previous].slice(0,100));
      notify(expired?"This request is no longer available.":"Decision unconfirmed. Check Activity before trying again.",{error:true});
    }finally{
      lock.current.delete(id);if(owner.current===account){setDeciding("");feed.refresh();}
    }
  }
  useEffect(()=>{
    if(!account||!feed.data)return;
    const rows=[...feed.data.items.map(i=>({key:"item:"+i.id,source:"activity" as const,message:i.title})),
      ...pending.map(c=>({key:"approval:"+c.id,approvalId:c.id,source:"approval" as const,message:"Approval requested · "+c.summary}))];
    const previous=seen.current;
    seen.current=new Set(rows.map(r=>r.key));
    for(const r of rows)if(previous?!previous.has(r.key):r.source==="approval")notify(r.message,{source:r.source,approvalId:"approvalId" in r?r.approvalId:undefined});
  },[account,feed.data]);
  const expires=Math.min(...pending.map(c=>Date.parse(c.expiresAt)));
  useEffect(()=>{
    if(!Number.isFinite(expires))return;
    const timer=window.setTimeout(()=>refresh.current(),Math.max(10,expires-Date.now()+25));
    return ()=>clearTimeout(timer);
  },[expires]);
  const [target,setTarget]=useState<string|null>(null);
  const [factory,setFactory]=useState<FactoryLocation>();
  useEffect(()=>{setTarget(null);setFactory(undefined);},[account]);
  return {...feed,alerts,decide,deciding,pending,account,focus,create,target,setTarget,factory,setFactory,navigate,chat};
}

export function Activity({feed,widget=false,library,openTask:inspectVaultTask}:{feed:ReturnType<typeof useActivity>;widget?:boolean;library?:import("../library/useLibrary").Library;openTask?:(id:string)=>void}){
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
      const projectId=await resolveTask(id);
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
  async function act(id:string){
    if(busy)return;
    setBusy(true);
    setError("");
    try{
      if(window.jarvisWindow)await window.jarvisWindow.workspace("dismissActivity",{id});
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
          <IconButton label="Dismiss activity" disabled={busy||feed.loading} onClick={()=>void act(item.id)}><Trash size={16}/></IconButton>
          <small>{item.category} · {new Date(item.at).toLocaleString()}</small>
          {item.link&&/^task:[1-9]\d{0,18}$/.test(item.link)?openTask(item.link.slice(5),item.title):<p>{item.title}</p>}
        </article>;
  const show=()=>{feed.alerts.read();setTab("Recent");setError("");setOpen(true);feed.refresh();};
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
    {widget?<ShellButton variant="quiet" className="widget-attention" onClick={show}><Bell size={15}/>Review request</ShellButton>
      :<ShellIconButton label="Activity" aria-haspopup="dialog" className="activity-trigger" data-attention={feed.pending.length>0||feed.alerts.unread} onClick={show}><Bell size={19}/></ShellIconButton>}
    <dialog className="attention-sheet jv" ref={dialog} aria-label="Activity" onClose={()=>{intent.current++;setOpen(false);feed.setTarget(null);}}
      onKeyDown={e=>{if(e.key==="Escape")e.stopPropagation();}}
      onClick={e=>{if(e.target===dialog.current)dialog.current?.close();}}>
      {open&&<div>
        <header>{reminderId&&<IconButton label="Back to activity" onClick={()=>feed.setTarget(null)}><CaretLeft size={17}/></IconButton>}
          <h2>{reminderId?"Task reminder":"Activity"}</h2><IconButton label="Refresh activity" onClick={()=>{feed.refresh();setVersion(n=>n+1);}}><ArrowClockwise size={17}/></IconButton>
          <IconButton label="Close activity" onClick={()=>dialog.current?.close()}><X size={17}/></IconButton></header>
        {reminderId?<Reminder key={reminderId+":"+version} account={feed.account} id={reminderId} discuss={discuss} library={library} openTask={id=>{dialog.current?.close();inspectVaultTask?.(id);}}/>:<>
        {missing&&!feed.error&&<p role="status">This item expired or was resolved on another device.</p>}
        {(error||feed.error)&&<p role="alert">{error||feed.error}</p>}
        {[...feed.pending].sort((a,b)=>Number(b.id===feed.target)-Number(a.id===feed.target)).map(c=><article key={c.id}><small>Needs approval · expires {new Date(c.expiresAt).toLocaleTimeString()}</small>
          <p>{c.summary}</p><footer>
            <Button disabled={busy||!!feed.deciding} onClick={()=>void feed.decide(c.id,"reject")}>Decline</Button>
            <Button variant="primary" disabled={busy||!!feed.deciding} onClick={()=>void feed.decide(c.id,"approve")}><Check size={15}/>Approve</Button>
          </footer></article>)}
        {!widget&&<nav className="attention-tabs jv-seg" aria-label="Activity sections" data-control="choice">
          {["Recent","Jobs","Suggestions"].map(name=><button type="button" key={name} aria-pressed={tab===name} onClick={()=>{setTab(name);setError("");}}>{name}</button>)}
        </nav>}
        {tab==="Jobs"&&<Jobs key={version} account={feed.account} open={id=>{if(!feed.focus(id))return false;dialog.current?.close();return true;}}/>}
        {tab==="Suggestions"&&<Suggestions discuss={discuss} key={version} account={feed.account} create={item=>{
          if(feed.create(item))dialog.current?.close();else setError("Finish the current task draft before adding another.");
        }}/>}
        {tab==="Recent"&&feed.alerts.history.map(item=><article key={item.id}>
          <IconButton label="Delete notification" onClick={()=>feed.alerts.dismiss(item.id,true)}><Trash size={16}/></IconButton>
          <small>{item.error?"Error":item.source==="reply"?"Chat":"Jarvis"} · {new Date(item.at).toLocaleString()}</small>
          <p>{item.message}</p>
        </article>)}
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
        {tab==="Recent"&&!feed.alerts.history.length&&!feed.pending.length&&!feed.data?.items.length&&!feed.data?.running.length&&!feed.error&&<p role="status">{feed.loading?"Checking activity…":"All caught up"}</p>}
        </>}
      </div>}
    </dialog>
  </>;
}
