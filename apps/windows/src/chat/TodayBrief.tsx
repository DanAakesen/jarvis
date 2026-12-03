import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, CalendarBlank, Plus, Sparkle } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { Button, IconButton } from "../ui/Controls";
import { occurs, useEventEditor } from "./DesktopCalendar";
import { previewCalendar, type CalendarEntry } from "./calendar-data";

type Brief = { text:string; maxVisibleLines?:number; state:string; unavailableSources:string[]; generatedAt:string };
type Agenda = { events:CalendarEntry[]; truncated?:boolean };
type Read<T> = { data?:T; error?:string };
function BriefText({brief}:{brief:Brief}) {
  const [expanded,setExpanded]=useState(false);
  const [long,setLong]=useState(false);
  const ref=useRef<HTMLParagraphElement>(null);
  const lines=Math.max(1,Math.min(6,Math.round(brief.maxVisibleLines??3)));
  useLayoutEffect(()=>{
    const p=ref.current!;
    const measure=()=>setLong(p.scrollHeight>parseFloat(getComputedStyle(p).lineHeight)*lines+1);
    const observer=new ResizeObserver(measure);
    observer.observe(p);
    measure();
    return ()=>observer.disconnect();
  },[lines,brief.text]);
  return <>
    <p ref={ref} id="daily-brief-text" style={{display:"-webkit-box",WebkitBoxOrient:"vertical",
      WebkitLineClamp:expanded?undefined:lines,overflow:"hidden",whiteSpace:"pre-line"}}>{brief.text}</p>
    {long&&<Button variant="quiet" aria-controls="daily-brief-text" aria-expanded={expanded}
      onClick={()=>setExpanded(!expanded)}>{expanded?"Show less":"Read full brief"}</Button>}
  </>;
}
export function TodayBrief({ account, today, openCalendar, reduced, refresh }: { refresh:string; account:string|null; today:string; openCalendar:()=>void; reduced:boolean }) {
  const [brief, setBrief] = useState<Read<Brief>>({});
  const [agenda, setAgenda] = useState<Read<Agenda>>({});
  const [version, setVersion] = useState(0);
  const [expanded,setExpanded]=useState(false);
  const {draft,editor,open,create,revision}=useEventEditor(account,today);
  useEffect(() => {
    let current = true;
    const api = window.jarvisWindow;
    const start = new Date(today + "T00:00:00");
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    setBrief({});
    setAgenda({});
    if (!api) {
      setBrief({data:{text:"Review the release notes before the walkthrough. The moving van is due to be booked by 16:00.",state:"generated",unavailableSources:[],generatedAt:""}});
      setAgenda({data:{events:previewCalendar()}});
    } else if (account) {
      const errorText = (e:unknown) => e instanceof Error ? e.message : "Could not load this part of your day.";
      api.workspace<Brief>("homeBrief").then(data => {if(current)setBrief({data});}).catch(e => {if(current)setBrief({error:errorText(e)});});
      api.workspace<Agenda>("calendar",{from:start.toISOString(),to:end.toISOString()}).then(data => {if(current)setAgenda({data});}).catch(e => {if(current)setAgenda({error:errorText(e)});});
    }
    return () => {current = false;};
  }, [account,today,version,refresh,revision]);
  function retry(error:string) {return <div role="alert"><small>{error}</small><Button variant="quiet" onClick={()=>setVersion(v=>v+1)}>Retry</Button></div>;}
  const events = agenda.data?.events.filter(e=>occurs(e,new Date(today+"T00:00:00")));
  const rows = events?.slice().sort((a,b)=>a.start.localeCompare(b.start)).slice(0,expanded?undefined:3);
  const fields=editor&&<motion.div key={draft?.id} initial={reduced?false:{opacity:0,y:-5}} animate={{opacity:1,y:0}} transition={{duration:.18}}>{editor}</motion.div>;
  return <div className="today-lead">
    <motion.section className="today-card today-brief" initial={reduced?false:{opacity:0,y:8}} animate={{opacity:1,y:0}}>
      <h2><Sparkle size={19}/>Daily brief</h2>
      {brief.error ? retry(brief.error) : brief.data?.text ? <BriefText brief={brief.data}/> : <p>{brief.data?"No brief available yet.":"Loading your brief…"}</p>}
      {!!brief.data?.unavailableSources?.length && <small>Unavailable sources · {brief.data.unavailableSources.join(", ")}</small>}
    </motion.section>
    <motion.section className="today-card today-schedule" initial={reduced?false:{opacity:0,y:8}} animate={{opacity:1,y:0}} transition={{delay:reduced?0:0.06}}>
      <header><h2><CalendarBlank size={19}/>Today’s schedule</h2><IconButton label="New event today" disabled={!!draft||!!window.jarvisWindow&&!account} onClick={create}><Plus size={18}/></IconButton>
        <IconButton label="Open Calendar" onClick={openCalendar}><ArrowUpRight size={17}/></IconButton></header>
      {(!draft||!rows?.some(e=>draft.id===e.id))&&fields}
      {agenda.error ? retry(agenda.error) : events ? events.length ? rows?.map(e=>draft?.id===e.id?fields:<Button variant="row" key={e.id} disabled={!!draft} onClick={()=>open(e)} className="schedule-entry"><time dateTime={e.start}>{e.allDay?"All day":new Date(e.start).toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"})}</time><span>{e.subject}</span></Button>) : !draft&&<small>No events scheduled today.</small> : <small>Loading your schedule…</small>}
      {events && events.length>3 && <Button variant="quiet" disabled={!!draft} aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"Show fewer":"Show all "+events.length+" events"}</Button>}
      {agenda.data?.truncated&&<small>Some events were omitted by the calendar service.</small>}
    </motion.section>
  </div>;
}
