import { useEffect, useState } from "react";
import { ArrowUpRight, CalendarBlank, Sparkle } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { Button, IconButton } from "../ui/Controls";
import { previewCalendar, type CalendarEntry } from "./calendar-data";

type Brief = { text:string; state:string; unavailableSources:string[]; generatedAt:string };
type Agenda = { events:CalendarEntry[]; truncated?:boolean };
type Read<T> = { data?:T; error?:string };
export function TodayBrief({ account, today, openCalendar, reduced }: { account:string|null; today:string; openCalendar:()=>void; reduced:boolean }) {
  const [brief, setBrief] = useState<Read<Brief>>({});
  const [agenda, setAgenda] = useState<Read<Agenda>>({});
  const [version, setVersion] = useState(0);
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
      setAgenda({data:{events:previewCalendar().filter(e => new Date(e.start) < end && new Date(e.end) > start)}});
    } else if (account) {
      const errorText = (e:unknown) => e instanceof Error ? e.message : "Could not load this part of your day.";
      api.workspace<Brief>("homeBrief").then(data => {if(current)setBrief({data});}).catch(e => {if(current)setBrief({error:errorText(e)});});
      api.workspace<Agenda>("calendar",{from:start.toISOString(),to:end.toISOString()}).then(data => {if(current)setAgenda({data});}).catch(e => {if(current)setAgenda({error:errorText(e)});});
    }
    return () => {current = false;};
  }, [account,today,version]);
  function retry(error:string) {return <div role="alert"><small>{error}</small><Button variant="quiet" onClick={()=>setVersion(v=>v+1)}>Retry</Button></div>;}
  const events = agenda.data?.events;
  return <div className="today-lead">
    <motion.section className="today-card today-brief" initial={reduced?false:{opacity:0,y:8}} animate={{opacity:1,y:0}}>
      <h2><Sparkle size={19}/>Daily brief</h2>
      {brief.error ? retry(brief.error) : <p>{brief.data?.text ?? "Loading your brief…"}</p>}
      {!!brief.data?.unavailableSources?.length && <small>Unavailable sources · {brief.data.unavailableSources.join(", ")}</small>}
    </motion.section>
    <motion.section className="today-card today-schedule" initial={reduced?false:{opacity:0,y:8}} animate={{opacity:1,y:0}} transition={{delay:reduced?0:0.06}}>
      <header><h2><CalendarBlank size={19}/>Today’s schedule</h2><IconButton label="Open Calendar" onClick={openCalendar}><ArrowUpRight size={17}/></IconButton></header>
      {agenda.error ? retry(agenda.error) : events ? events.length ? [...events].sort((a,b)=>a.start.localeCompare(b.start)).slice(0,3).map(e=><div key={e.id} className="schedule-entry"><time dateTime={e.start}>{e.allDay?"All day":new Date(e.start).toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"})}</time><span>{e.subject}</span></div>) : <small>No events scheduled today.</small> : <small>Loading your schedule…</small>}
      {events && events.length>3 && <Button variant="quiet" onClick={openCalendar}>View all {events.length} events</Button>}
    </motion.section>
  </div>;
}
