import { useContext, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { CaretRight, Lock } from "@phosphor-icons/react";
import { Loading } from "../design/Loading";
import { displayEvent, layoutCalendar, resolveZone, scheduleOf } from "./calendar-result.mjs";
import { calendarSequence, changedSince, subscribeCalendarChanges } from "./calendar-changes.mjs";
import { freshEvent, ResultNavigation } from "./NativeResult";
import { addCalendarDays } from "../calendar/calendar-availability.mjs";
import "./calendar-result.css";

type Identity={eventId:string;calendarId:string;readOnly:boolean};
type Shown=NonNullable<ReturnType<typeof displayEvent>>;
const READS_AT_ONCE=4;
const noon=(day:string)=>new Date(day+"T12:00:00Z");
const dayLabel=(day:string,options:Intl.DateTimeFormatOptions)=>noon(day).toLocaleDateString(undefined,{timeZone:"UTC",...options});
const clock=(at:string,zone:string)=>new Date(at).toLocaleTimeString(undefined,{timeZone:zone,hour:"2-digit",minute:"2-digit"});
const when=(event:Shown,zone:string)=>event.allDay
  ?(event.end===addCalendarDays(event.start,1)?dayLabel(event.start,{weekday:"short",day:"numeric",month:"short"})+" · all day"
    :dayLabel(event.start,{weekday:"short",day:"numeric",month:"short"})+" – "+dayLabel(addCalendarDays(event.end,-1),{weekday:"short",day:"numeric",month:"short"}))
  :new Date(event.start).toLocaleDateString(undefined,{timeZone:zone,weekday:"short",day:"numeric",month:"short"})+" "+clock(event.start,zone)+" – "+(
    new Date(event.start).toLocaleDateString(undefined,{timeZone:zone})===new Date(event.end).toLocaleDateString(undefined,{timeZone:zone})?"":new Date(event.end).toLocaleDateString(undefined,{timeZone:zone,weekday:"short",day:"numeric",month:"short"})+" ")+clock(event.end,zone);
const timeLabel=(event:Shown,part:string,zone:string)=>part==="all"?"All day":part==="from"?clock(event.start,zone)+" →":part==="until"?"→ "+clock(event.end,zone):clock(event.start,zone)+" – "+clock(event.end,zone);

/** Reads every event of a verified calendar answer by identity, a few at a time; null while loading, false when any read fails. */
function useEvents(events:Identity[]){
  const [state,setState]=useState<{events:Shown[];zone:string;device:boolean}|false|null>(null);
  const [attempt,setAttempt]=useState(0);
  const key=JSON.stringify(events);
  useEffect(()=>{
    const api=window.jarvisWindow;
    let live=true;
    setState(null);
    if(!api){setState(false);return;}
    const shown:(Shown|undefined)[]=[],zones:unknown[]=[];
    let next=0,failed=false;
    async function worker(){
      while(live&&!failed&&next<events.length){
        const at=next++,identity=events[at];
        try{
          const response=await api!.workspace<{timeZone?:unknown}>("calendarEvent",{id:identity.eventId,calendarId:identity.calendarId});
          const event=displayEvent(response,identity);
          if(!event)throw Error();
          shown[at]=event;zones.push(response?.timeZone);
        }catch{failed=true;}
      }
    }
    void Promise.all(Array.from({length:Math.min(READS_AT_ONCE,events.length)},worker)).then(()=>{
      if(!live)return;
      if(failed||shown.length!==events.length||shown.some(e=>!e)){setState(false);return;}
      const {zone,device}=resolveZone(zones);
      setState({events:shown as Shown[],zone,device});
    });
    return ()=>{live=false;};
  },[key,attempt]);
  return {state,retry:()=>setAttempt(n=>n+1)};
}

type Layout={events:Shown[];zone:string;device:boolean;range?:{first:string;last:string};complete:boolean;/** Why the calendar returned only part of it, from the answer's own source. Shown with the partial note, never as free time. */reason?:string};
const seen=new Map<string,number>();
/** The change counter the first time this snapshot was drawn in this run, so closing and reopening History cannot hide a later change. */
function firstSeen(key:string){
  if(!seen.has(key)){if(seen.size>=500)seen.delete(seen.keys().next().value!);seen.set(key,calendarSequence());}
  return seen.get(key)!;
}
/**
 * The one week or day layout, drawn from events that are already known. Event names open the event by its identity after a fresh read
 * when `actionable`; otherwise they are shown as plain text. It adds no numbered controls and no list of its own.
 * `bare` draws it inside a panel that already has its own title and surface. `stale` says a calendar change was saved after it was drawn.
 */
function CalendarLayout({title,layout,actionable,bare,footer,stale}:{title?:string;layout:Layout;actionable:boolean;bare?:boolean;footer?:ReactNode;stale?:boolean}){
  const nav=useContext(ResultNavigation);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const current=useRef(nav);
  current.current=nav;
  const {zone,device}=layout;
  const plan=layoutCalendar(layout.events,zone,layout.range);
  async function open(event:Shown){
    if(busy)return;
    setBusy(true);setError("");
    try{
      const entry=await freshEvent(window.jarvisWindow!,event.identity);
      current.current?.event(entry);
    }catch{setError("Couldn’t verify this event. Open the source to check its current state.");}
    finally{setBusy(false);}
  }
  const name=(event:Shown)=>event.subject||"Untitled event";
  const eventButton=(event:Shown,className:string,detail?:string)=>{
    const text=name(event)+", "+when(event,zone)+(event.location?", "+event.location:"")+(event.readOnly?", read-only":"");
    const content=<>
      {detail&&<time>{detail}</time>}
      <span className="cal-ev__name">{name(event)}{event.readOnly&&<Lock size={11} aria-hidden="true"/>}</span>
      {event.location&&<small>{event.location}</small>}
    </>;
    if(!actionable)return <div className={className+" is-static"} role="group" aria-label={text}>{content}</div>;
    return <button type="button" className={className} disabled={busy} title={text} aria-label={text} onClick={()=>void open(event)}>{content}</button>;
  };
  return <article className={(bare?"inline-calendar is-panel":"inline-result inline-calendar")} aria-label={title??"Calendar"} aria-busy={busy}>
    <header className="cal-head">{title&&<h3>{title}</h3>}<span className="cal-zone">{device?"Device time zone · ":"Time zone · "}{zone}</span></header>
    {!layout.complete&&(layout.reason
      ?<p className="cal-note" role="status" data-partial><span>This schedule may be incomplete.</span> <span data-partial-reason>{layout.reason}</span></p>
      :<p className="cal-note" role="status" data-partial>This schedule may be incomplete: the calendar returned only part of it.</p>)}
    {stale&&<p className="cal-note" role="status" data-stale="true">This is the schedule as it was shown, and your calendar has changed since.{nav&&<> <button type="button" className="cal-retry" onClick={()=>nav.calendar()}>Open Calendar</button></>}</p>}
    {plan.weeks.map(week=><div className={"cal-week"+(plan.layout==="day"?" is-day":"")} key={week.start} style={{"--cal-cols":week.days.length} as CSSProperties}>
      <div className="cal-heads" aria-hidden="true">{week.days.map(({day})=><span key={day}><b>{dayLabel(day,{weekday:"short"})}</b>{dayLabel(day,{day:"numeric",month:"short"})}</span>)}</div>
      {week.bars.length>0&&<ul className="cal-bars" style={{"--cal-lanes":week.lanes} as CSSProperties}>
        {week.bars.map(bar=><li key={bar.event.identity.calendarId+"/"+bar.event.identity.eventId} style={{"--col":bar.col,"--span":bar.span,"--lane":bar.lane+1} as CSSProperties}>
          {eventButton(bar.event,"cal-ev cal-ev--bar"+(bar.before?" is-open-start":"")+(bar.after?" is-open-end":""),when(bar.event,zone))}
        </li>)}
      </ul>}
      <div className="cal-cells">
        {week.days.map(({day,items})=><section className={"cal-cell"+(items.length?"":" is-empty")} key={day}>
          <h4 className="cal-cell__day">{dayLabel(day,{weekday:"long",day:"numeric",month:"long"})}</h4>
          {items.length>0&&<ul>{items.map(({event,part},i)=><li key={event.identity.calendarId+"/"+event.identity.eventId+"/"+i}>{eventButton(event,"cal-ev",timeLabel(event,part,zone))}</li>)}</ul>}
        </section>)}
      </div>
    </div>)}
    {error&&<p role="alert" className="cal-note">{error}</p>}
    {footer}
  </article>;
}

/** The layout built from the events' own reads. Mounted only once the owner opens the disclosure, so the reads never start by themselves. */
function LegacyLayout({title,events,fallback,footer}:{title:string;events:Identity[];fallback:ReactNode;footer:ReactNode}){
  const {state,retry}=useEvents(events);
  if(state===null)return <article className="inline-result inline-calendar" aria-label={title} aria-busy="true"><Loading shape="rows" rows={4} bare/></article>;
  if(state===false)return <>
    {fallback}
    <p className="cal-note" role="status">The calendar view could not be built, so the list is shown. <button type="button" className="cal-retry" onClick={retry}>Try again</button></p>
  </>;
  return <CalendarLayout title={title} layout={{events:state.events,zone:state.zone,device:state.device,complete:true}} actionable footer={footer}/>;
}

/**
 * A calendar answer from an older Jarvis (v1 `calendar`): it only names its events, so drawing them takes one read per event.
 * That never starts by itself. The result sits behind one disclosure, closed by default; opening it reads the events and draws the layout,
 * and if any event cannot be read the reply's own list and buttons are shown instead, so nothing is lost.
 */
export function CalendarResult({title,events,fallback,footer}:{title:string;events:Identity[];fallback:ReactNode;footer:ReactNode}){
  const nav=useContext(ResultNavigation);
  const [open,setOpen]=useState(false);
  const panel=useId();
  if(!nav||!window.jarvisWindow)return <>{fallback}</>;
  return <section className="cal-legacy" data-legacy-calendar>
    <button type="button" className="cal-disclosure" aria-expanded={open} aria-controls={panel} onClick={()=>setOpen(!open)}>
      <CaretRight size={14} aria-hidden="true"/><span>{title}</span><small>{events.length===1?"1 event":events.length+" events"}</small>
    </button>
    <div id={panel} hidden={!open}>{open&&<LegacyLayout title={title} events={events} fallback={fallback} footer={footer}/>}</div>
  </section>;
}

/**
 * A server-built `calendar-schedule` result: the week or day layout comes straight from its own timed and all-day events, with no
 * reads and no generic controls. When it is bound to a reply block, `fallback` (the reply's list) is shown only if the data is not
 * the exact shared shape or the event actions are unavailable here. `actionable` is false for anything that did not come from a
 * trusted source, so such a view is only displayed. A calendar change this app confirms after the schedule was drawn marks it stale
 * (`since` is the change counter when a live panel was drawn; `memory` remembers it for a history entry). It is never refreshed or widened.
 */
export function CalendarSchedule({title,data,fallback,footer,actionable=true,bare,since,memory,reason}:{title?:string;data:unknown;fallback?:ReactNode;footer?:ReactNode;actionable?:boolean;bare?:boolean;since?:number;memory?:string;/** The answer's `source.reason`, drawn beside the partial note so missing data is never read as free time. */reason?:string}){
  const nav=useContext(ResultNavigation);
  const schedule=scheduleOf(data);
  useSyncExternalStore(subscribeCalendarChanges,calendarSequence);
  if(!schedule)return <>{fallback??<p role="alert" className="cal-note">This calendar could not be shown.</p>}</>;
  const live=actionable&&!!nav&&!!window.jarvisWindow;
  if(!live&&fallback)return <>{fallback}</>;
  const base=since??(memory?firstSeen(memory):calendarSequence());
  return <CalendarLayout title={title} bare={bare} actionable={live} footer={footer} stale={changedSince(base,schedule.range)}
    layout={{events:schedule.events,zone:schedule.zone,device:false,range:schedule.range,complete:schedule.complete,reason}}/>;
}
