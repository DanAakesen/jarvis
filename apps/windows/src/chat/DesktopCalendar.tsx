import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { ArrowLeft, ArrowRight, Plus, CalendarBlank, CheckCircle } from "@phosphor-icons/react";
import { Button, IconButton } from "../ui/Controls";
import type { Library } from "../library/useLibrary";
import "./desktop-calendar.css";

type Period="Day"|"Week"|"Month";
import { previewCalendar, replacePreviewCalendar, type CalendarEntry as Entry } from "./calendar-data";
import {online} from "../ui/connectivity";
import {useEventDraft} from "./EventDraft";
import {dayKey,fieldTime,eventFields} from "../../shared/event-time.mjs";
function date(key:string){return new Date(key+"T00:00:00");}
function offset(d:Date,n:number){return new Date(d.getFullYear(),d.getMonth(),d.getDate()+n);}
function startOfWeek(d:Date){return offset(d,-((d.getDay()+6)%7));}
function span(period:Period, d:Date){
  const first=period==="Month"?startOfWeek(new Date(d.getFullYear(),d.getMonth(),1)):period==="Week"?startOfWeek(d):d;
  const last=period==="Month"?offset(startOfWeek(new Date(d.getFullYear(),d.getMonth()+1,0)),7):offset(first,period==="Week"?7:1);
  const days:Date[]=[]; for(let cursor=first;cursor<last;cursor=offset(cursor,1))days.push(cursor);
  return days;
}
export function occurs(e:Entry, day:Date){
  if(e.allDay)return e.start.slice(0,10)<=dayKey(day) && dayKey(day)<e.end.slice(0,10);
  return new Date(e.start)<offset(day,1) && new Date(e.end)>day;
}
const fmt=(d:Date,opts:Intl.DateTimeFormatOptions)=>d.toLocaleDateString(undefined,opts);
export function useEventEditor(account:string|null,selected:string) {
  const api=window.jarvisWindow;
  const {draft,begin,setDraft,busy,setBusy,error,setError,revision,snapshot,accepted,pending,syncingId,enqueue,update}=useEventDraft();
  const [confirmDelete,setConfirmDelete]=useState(false);
  function create(){
    setError("");setConfirmDelete(false);
    begin({id:crypto.randomUUID().replaceAll("-",""),subject:"",start:selected+"T09:00",end:selected+"T10:00",allDay:false,fresh:true});
  }
  function open(e:Entry){setError("");setConfirmDelete(false);begin({...e,original:e,start:e.allDay?e.start.slice(0,10):fieldTime(new Date(e.start)),end:e.allDay?e.end.slice(0,10):fieldTime(new Date(e.end)),fresh:false});}
  async function commit(remove=false){
    if(!draft||snapshot().busy||snapshot().draft!==draft)return;
    setBusy(true);setError("");
    try{
      const payload=remove?draft:eventFields(draft);
      if(api){
        if(!account)throw new Error("Sign in to save changes.");
        if(!remove&&!online()){
          await enqueue(draft);return;
        }
        if(remove)await api.workspace("deleteEvent",{id:draft.id,etag:draft.etag});
        else await api.workspace(draft.fresh?"createEvent":"saveEvent",{...payload,id:draft.id,...(draft.fresh?{}:{etag:draft.etag})});
      } else {
        const next = [...previewCalendar().filter(e => e.id !== draft.id), ...(remove ? [] : [{...payload,id:draft.id,etag:'"preview"'}])];
        replacePreviewCalendar(next);
      }
      setConfirmDelete(false);accepted();
    }catch(e){
      const message=e instanceof Error?e.message:"Could not confirm the event.";
      if(!remove&&account&&message.includes("server could not confirm the change")){
        try{await enqueue(draft);}catch{setError("Could not save this event on this PC.");}
      }else setError(message);
    }
    finally{setBusy(false);}
  }

  const queuedEvents=!draft&&pending.length>0&&<section className="calendar-pending" aria-label="Local calendar changes">
    {pending.map(({draft:event,review})=><Button key={event.id} variant="row" disabled={event.id===syncingId}
      onClick={()=>{begin(event,true);setError(review??"");}}>
      <CalendarBlank size={17}/><strong>{event.subject}</strong><small>{event.id===syncingId?"Syncing":review?"Review changes":"Waiting to sync"}</small>
    </Button>)}
  </section>;
  const editor=(!draft&&!pending.length)?null:<>{queuedEvents}{draft&&<form className="calendar-editor" onSubmit={e=>{e.preventDefault();void commit();}}><fieldset disabled={busy}><legend>{draft.fresh?"New event":"Event details"}</legend>
      {draft.location&&<small>{draft.location}</small>}
      <label>Title<input autoFocus className="ui-field" required maxLength={500} value={draft.subject} onChange={e=>setDraft({...draft,subject:e.target.value})}/></label>
      <label><input type="checkbox" checked={draft.allDay} onChange={e=>{const allDay=e.target.checked;setDraft({...draft,allDay,start:allDay?draft.start.slice(0,10):draft.start+"T09:00",end:allDay?dayKey(offset(date(draft.start.slice(0,10)),1)):draft.start+"T10:00"});}}/>All day</label>
      {(["start","end"] as const).map(key=><label key={key}>{key==="start"?"Start":draft.allDay?"End (exclusive)":"End"}<input className="ui-field" required type={draft.allDay?"date":"datetime-local"} value={draft[key]} onChange={e=>setDraft({...draft,[key]:e.target.value})}/></label>)}
      {pending.some(item=>item.draft.id===draft.id&&item.review)&&<Button variant="quiet" onClick={()=>{const copy={...draft,id:crypto.randomUUID().replaceAll("-",""),fresh:true,etag:undefined,original:undefined};update({draft:copy,initial:null,pending:pending.filter(item=>item.draft.id!==draft.id),error:""});}}>Keep my edit as a new event</Button>}
      {error&&<p role="alert">{error}</p>}
      <div className="overview-actions"><Button type="submit" variant="primary">Save</Button><Button onClick={()=>{setError("");setDraft(null);}}>Cancel</Button>{!draft.fresh&&<Button onClick={()=>{if(confirmDelete)void commit(true);else setConfirmDelete(true);}}>{confirmDelete?"Confirm delete":"Delete"}</Button>}</div>
    </fieldset></form>}</>;
  return {draft,begin,setConfirmDelete,busy,create,open,editor,revision};
}

export function DesktopCalendar({account,library,openTask,createTask}:{account:string|null;library:Library;openTask:(id:string)=>void;createTask:(date:string)=>void}){
  const [period,setPeriod]=useState<Period>("Week"),[selected,setSelected]=useState(()=>dayKey(new Date()));
  const [events,setEvents]=useState<Entry[]>(() => window.jarvisWindow ? [] : previewCalendar()),[revision,setRevision]=useState(0),[filter,setFilter]=useState("");
  const [error,setError]=useState(""),[loading,setLoading]=useState(false),[truncated,setTruncated]=useState(false);
  const {draft,begin,setConfirmDelete,busy,create,open,editor,revision:saved}=useEventEditor(account,selected);
  const [dropDate,setDropDate]=useState("");
  const dragged=useRef<{item:Entry;from:string}|null>(null);
  function dragProps(item:Entry,from:string) {
    return {
      draggable:!draft&&!busy,
      title:"Drag to reschedule",
      onDragStart:(e:DragEvent)=>{
        dragged.current={item,from};
        e.dataTransfer.effectAllowed="move";
        e.dataTransfer.setData("application/x-jarvis-calendar","event");
      },
      onDragEnd:()=>{dragged.current=null;setDropDate("");},
    };
  }
  function proposeMove(to:string) {
    const drag=dragged.current;
    setDropDate("");dragged.current=null;
    if(!drag||draft||to===drag.from)return;
    const {item,from}=drag;
    // Use date-only UTC timestamps to count whole days across DST.
    const days=(Date.parse(to)-Date.parse(from))/86400000;
    const shift=(stamp:string)=>{
      const value=item.allDay?stamp.slice(0,10):fieldTime(new Date(stamp));
      return dayKey(offset(date(value.slice(0,10)),days))+value.slice(10);
    };
    setSelected(to);setConfirmDelete(false);setError("");
    begin({...item,start:shift(item.start),end:shift(item.end),fresh:false},true);
  }
  const days=useMemo(()=>span(period,date(selected)),[period,selected]);
  const first=days[0].toISOString(),last=offset(days[days.length-1],1).toISOString();
  const api=window.jarvisWindow;
  useEffect(()=>{
    if(!api){setEvents(previewCalendar());return;}
    let active=true;setEvents([]);setError("");setTruncated(false);
    if(!account){setError("Sign in to load your calendar.");return;}
    setLoading(true);
    api.workspace<{events:Entry[];truncated?:boolean}>("calendar",{from:first,to:last}).then(data=>{if(active){setEvents(data.events);setTruncated(!!data.truncated);}}).catch(e=>{if(active)setError(e.message);}).finally(()=>{if(active)setLoading(false);});
    return ()=>{active=false;};
  },[api,account,first,last,revision,saved]);
  function move(direction:number){
    const d=date(selected);
    if(period==="Month") setSelected(dayKey(new Date(d.getFullYear(),d.getMonth()+direction,1)));
    else setSelected(dayKey(offset(d,direction*(period==="Day"?1:7))));
  }
  const visible=events.filter(e=>e.subject.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  const scheduled=visible.filter(e=>occurs(e,date(selected))).sort((a,b)=>a.start.localeCompare(b.start));
  const due=library.tasks.items.filter(t=>t.due===selected && t.title.toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
  return <div className="desktop-calendar"><div className="calendar-tools">
    <IconButton label="Previous period" onClick={()=>move(-1)}><ArrowLeft size={17}/></IconButton><h2>{fmt(date(selected),{month:"long",year:"numeric"})}</h2><IconButton label="Next period" onClick={()=>move(1)}><ArrowRight size={17}/></IconButton>
    <Button onClick={()=>setSelected(dayKey(new Date()))}>Today</Button><div className="calendar-periods">{(["Day","Week","Month"] as const).map(p=><Button variant="pill" key={p} aria-pressed={p===period} onClick={()=>setPeriod(p)}>{p}</Button>)}</div>
    <Button onClick={()=>createTask(selected)} aria-label="New task on selected date" disabled={!!api&&!account}><Plus size={16}/>Task</Button>
    <Button onClick={create} disabled={!!draft||!!api&&!account}><Plus size={16}/>Event</Button></div>
    <input className="ui-field" type="search" aria-label="Filter this calendar period" placeholder="Search this period" value={filter} onChange={e=>setFilter(e.target.value)}/>
    {error&&<div role="alert">{error} <Button variant="quiet" onClick={()=>setRevision(n=>n+1)}>Refresh</Button></div>}
    {loading&&<p role="status">Loading calendar…</p>}{truncated&&<p>Some events are outside the server’s result limit. Choose a shorter period.</p>}
    {period!=="Day"&&<div className="calendar-grid">{days.map(d=>{
      const key=dayKey(d), entries=visible.filter(e=>occurs(e,d)),taskCount=library.tasks.items.filter(t=>t.due===key&&!t.done).length;
      return <button type="button" className="calendar-day" key={key} data-drop={key===dropDate}
        onDragOver={e=>{if(dragged.current){e.preventDefault();setDropDate(key);}}}
        onDragLeave={()=>setDropDate("")}
        onDrop={e=>{e.preventDefault();proposeMove(key);}} aria-label={fmt(d,{dateStyle:"full"})} aria-pressed={key===selected} onClick={()=>setSelected(key)}>
        <small>{fmt(d,{weekday:"short"})}</small><strong>{d.getDate()}</strong>
        {entries.slice(0,2).map(e=><span {...dragProps(e,key)} key={e.id} onClick={event=>{if(!draft){event.stopPropagation();setSelected(key);open(e);}}}>{e.subject}</span>)}{entries.length>2&&<small>+{entries.length-2}</small>}{taskCount>0&&<small>{taskCount} {taskCount===1?"task":"tasks"}</small>}</button>;
    })}</div>}
    <section className="calendar-agenda"><h2>{fmt(date(selected),{weekday:"long",month:"long",day:"numeric"})}</h2>
      {!scheduled.length&&!due.length&&!loading&&!error&&<p>Nothing scheduled.</p>}
      {scheduled.map(e=><Button variant="row" {...dragProps(e,selected)} key={e.id} disabled={!!draft} onClick={()=>open(e)}><CalendarBlank size={18}/><strong>{e.subject}</strong><small>{e.allDay?"All day":new Date(e.start).toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"})}</small></Button>)}
      {due.map(t=><Button variant="row" key={t.id} onClick={()=>openTask(t.id)}><CheckCircle size={18}/><strong>{t.title}</strong><small>{t.done?"Completed":t.time?"Due "+t.time:"Due"}</small></Button>)}
    </section>
    {editor}
  </div>;
}
