import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from "react";
import {ArrowClockwise,WarningCircle} from "@phosphor-icons/react";
import {Loading,refreshDim} from "../design/Loading";
import {Row} from "../settings/parts";
import {cancelConfirmed,cancelConflict,cancelFailure,countText,localTime,moneyText,parseInboxStatus,parseReminder,parseReminders,parseXWrite,xUsageLine,type InboxStatus,type Reminder,type XAllowance} from "./proactive-owner";

/** One counter for the whole Proactive page. A bump re-reads every panel in place: nothing remounts and no draft is lost. */
export type Epoch={n:number;source:string};
export const RefreshEpoch=createContext<Epoch>({n:0,source:""});
/** Re-read when the page asks for it. A panel that caused the bump itself passes its own name and does not read twice. */
export function useEpochRefresh(refresh:()=>void,ignore?:string){
  const {n,source}=useContext(RefreshEpoch);
  const seen=useRef(n),latest=useRef(refresh);
  latest.current=refresh;
  useEffect(()=>{
    if(n===seen.current)return;
    seen.current=n;
    if(source!==ignore)latest.current();
  },[n,source,ignore]);
}

export const reconcileGapMs=3000;
/** The page reads again when the window returns to the front. Several signals close together count as one read. */
export function useReconcile(reconcile:()=>void){
  const last=useRef(0),latest=useRef(reconcile);
  latest.current=reconcile;
  useEffect(()=>{
    const run=()=>{
      if(document.visibilityState==="hidden")return;
      const now=Date.now();
      if(now-last.current<reconcileGapMs)return;
      last.current=now;
      latest.current();
    };
    document.addEventListener("visibilitychange",run);
    window.addEventListener("focus",run);
    return ()=>{document.removeEventListener("visibilitychange",run);window.removeEventListener("focus",run);};
  },[]);
}

export type OwnerRead<T>={status:"loading"|"ok"|"missing"|"forbidden"|"unavailable";data?:T;readAt?:number;message?:string};
/** A read of an owner control that an older server may not have. It says which of the four cases it is, keeps the last good value
 *  when a later read fails, drops an answer that belongs to another account, and never runs two reads at once. */
export function useOwnerSection<T>(account:string|null,operation:string,parse:(raw:unknown)=>T|null){
  const key=JSON.stringify([account,operation]);
  const [read,setRead]=useState<OwnerRead<T>&{key:string}>({key,status:"loading"});
  const run=useRef({generation:0,busy:false,queued:false});
  const parseRef=useRef(parse);
  parseRef.current=parse;
  const loadRef=useRef<()=>void>(()=>{});
  loadRef.current=()=>{
    const api=window.jarvisWindow,state=run.current;
    if(!api||!account){setRead({key,status:"missing"});return;}
    if(state.busy){state.queued=true;return;}
    state.busy=true;
    const mine=state.generation;
    const settle=(next:(previous:OwnerRead<T>)=>OwnerRead<T>)=>{
      if(mine!==state.generation)return;
      state.busy=false;
      setRead(previous=>({...next(previous.key===key?previous:{status:"loading"}),key}));
      if(state.queued){state.queued=false;loadRef.current();}
    };
    api.workspace<any>(operation).then(raw=>{
      if(raw?.refused){
        const status=Number(raw.refused.status);
        if([404,405,501].includes(status))return settle(()=>({status:"missing"}));
        if(status===403)return settle(()=>({status:"forbidden"}));
        return settle(previous=>({...previous,status:"unavailable",message:"The server could not read this just now."}));
      }
      const data=parseRef.current(raw);
      if(data===null)return settle(previous=>({...previous,status:"unavailable",message:"Jarvis returned an incomplete report."}));
      settle(()=>({status:"ok",data,readAt:Date.now()}));
    }).catch(()=>settle(previous=>({...previous,status:"unavailable",message:"Jarvis could not be reached."})));
  };
  useEffect(()=>{
    const state=run.current;
    state.generation+=1;state.busy=false;state.queued=false;
    setRead({key,status:"loading"});
    loadRef.current();
  },[key]);
  const current:OwnerRead<T>=read.key===key?read:{status:"loading"};
  return {...current,refresh:()=>loadRef.current()};
}

const clock=(at:number)=>new Date(at).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
const when=(value:string|null)=>localTime(value);

/** The words for a section that cannot show its value. Returns nothing when there is a value to show. */
export function OwnerNotice({read,what,retry}:{read:OwnerRead<unknown>&{refresh?:()=>void};what:string;retry:()=>void}){
  if(read.status==="loading"&&read.data===undefined)return <Loading rows={2}/>;
  if(read.status==="missing")return <p className="jv-sub" role="status">{what} is not on this server yet.</p>;
  if(read.status==="forbidden")return <p className="jv-sub" role="status">This account cannot read {what.toLowerCase()}.</p>;
  if(read.status==="unavailable")return <p className="jv-sub" role="alert"><WarningCircle aria-hidden="true"/>
    {read.data!==undefined?<> {what} could not be refreshed. What is shown was read at {clock(read.readAt??Date.now())}. </>:<> {what} could not be read just now. </>}
    <button type="button" className="jv-btn jv-btn--sm" onClick={retry}><ArrowClockwise/>Retry</button></p>;
  return null;
}

type Cancel={id:string;scope?:"single"|"series"};
function ReminderRow({reminder,busy,message,open,onOpen,onKeep,onCancel}:{
  reminder:Reminder;busy:boolean;message?:string;open:boolean;onOpen:()=>void;onKeep:()=>void;onCancel:(scope?:"single"|"series")=>void;
}){
  const series=reminder.needsSeriesConfirmation||reminder.recurring;
  const lines=[
    reminder.nextAt&&when(reminder.nextAt),
    reminder.recurring&&"Repeats "+(reminder.cadence??"on a schedule"),
    reminder.state==="retrying"&&"Delivery is being retried",
    !reminder.canCancel&&"Cannot be cancelled here"+(reminder.reason?": "+reminder.reason:"")
  ].filter(Boolean).join(" · ");
  return <Row plain label={reminder.title} help={lines||undefined}>
    {reminder.canCancel&&!open&&<button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={onOpen}>Cancel…</button>}
    {open&&<span className="jv-proactive__actions" role="group" aria-label={"Cancel "+reminder.title}>
      {series?<>
        {reminder.scopes.includes("single")&&<button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={()=>onCancel("single")}>Cancel only the next one</button>}
        {reminder.scopes.includes("series")&&<button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={busy} onClick={()=>onCancel("series")}>Cancel the whole series</button>}
        <span className="jv-sub">This reminder repeats.</span>
      </>:<>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--danger" disabled={busy} onClick={()=>onCancel()}>Cancel reminder</button>
        <span className="jv-sub">It will not fire.</span>
      </>}
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy} onClick={onKeep}>Keep it</button>
    </span>}
    {message&&<span className="jv-sub" role="alert">{message}</span>}
  </Row>;
}

/** Reminders Jarvis will send, from the same list the iPhone shows. A reminder is cancelled only when the server says it can be. */
export function Reminders({account}:{account:string|null}){
  const read=useOwnerSection(account,"proactiveReminders",parseReminders);
  useEpochRefresh(read.refresh);
  const [open,setOpen]=useState<string|null>(null);
  const [busy,setBusy]=useState<string|null>(null);
  const [notes,setNotes]=useState<Readonly<Record<string,string>>>({});
  const [announce,setAnnounce]=useState("");
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{setOpen(null);setBusy(null);setNotes({});setAnnounce("");},[account]);
  async function cancel(reminder:Reminder,scope?:Cancel["scope"]){
    const api=window.jarvisWindow;
    if(!api||busy)return;
    setBusy(reminder.id);
    setNotes(previous=>{const {[reminder.id]:_,...rest}=previous;return rest;});
    try{
      const result=await api.workspace<any>("cancelReminder",{id:reminder.id,expectedRevision:reminder.revision,...(scope?{scope}:{}),...(scope==="series"?{confirmSeries:true}:{})});
      if(!alive.current)return;
      if(result?.refused){
        const current=result.refused.status===409?parseReminder(result.refused.reminder):null;
        setNotes(previous=>({...previous,[reminder.id]:result.refused.status===409?cancelConflict:cancelFailure}));
        if(current)setOpen(null);
        read.refresh();
        return;
      }
      if(!cancelConfirmed(reminder.id,result))throw new Error("unconfirmed");
      setOpen(null);
      setAnnounce(result.alreadyCancelled===true?"Already cancelled. "+reminder.title:"Reminder cancelled. "+reminder.title);
      read.refresh();
    }catch{
      if(alive.current)setNotes(previous=>({...previous,[reminder.id]:cancelFailure}));
    }finally{if(alive.current)setBusy(null);}
  }
  const data=read.data;
  return <section className="jv-setlist" aria-label="Reminders">
    <div className="jv-sr" role="status" aria-live="polite">{announce}</div>
    <OwnerNotice read={read} what="Reminders" retry={read.refresh}/>
    {data&&(!data.available?<p className="jv-sub" role="status">Reminders are not available. The server could not read them just now.</p>
      :!data.reminders.length?<p className="jv-sub">No reminders waiting. Ask Jarvis in Chat to remind you of something.</p>
      :<div className={read.status==="unavailable"?refreshDim.trim():undefined}>{data.reminders.map(reminder=>
        <ReminderRow key={reminder.id} reminder={reminder} busy={busy===reminder.id} message={notes[reminder.id]} open={open===reminder.id}
          onOpen={()=>setOpen(reminder.id)} onKeep={()=>setOpen(null)} onCancel={scope=>void cancel(reminder,scope)}/>)}</div>)}
  </section>;
}

/** How Inbox follow-ups are doing. Read only: the ceiling and nudges are set on the server. */
export function InboxFollowUps({account}:{account:string|null}){
  const read=useOwnerSection(account,"inboxStatus",parseInboxStatus);
  useEpochRefresh(read.refresh);
  const s:InboxStatus|undefined=read.data;
  const rows:[string,ReactNode][]=s?[
    ["Nudges",s.nudgesEnabled===null?"Not reported":s.nudgesEnabled?"On":"Off"],
    ["Live items",countText(s.live)],["Nudged in the last 7 days",countText(s.nudged)],["Thumbs up",countText(s.up)],["Thumbs down",countText(s.down)],
    ["Spent today",moneyText(s.today,s.currency)],["Spent in 30 days",moneyText(s.last30,s.currency)],["Daily ceiling",moneyText(s.ceiling,s.currency)],
    ["Last rated",s.lastRatedAt?when(s.lastRatedAt):"Not reported"]
  ]:[];
  return <section className="jv-setlist" aria-label="Inbox follow-ups">
    <OwnerNotice read={read} what="Inbox follow-ups" retry={read.refresh}/>
    {s&&<div className={read.status==="unavailable"?refreshDim.trim():undefined}>{rows.map(([name,value])=><Row plain key={name} label={name}><span className="num-sm">{value}</span></Row>)}</div>}
    {s&&<p className="jv-sub">The ceiling and nudges are set on the server. This page only shows how they are doing.</p>}
  </section>;
}

/** How many X posts Jarvis may read per UTC day. It saves in place with its own guarded write, apart from the settings Save. */
export function XAllowanceRow({latest}:{latest:XAllowance}){
  const [shown,setShown]=useState(latest);
  const [text,setText]=useState<string|null>(null);
  const [began,setBegan]=useState(latest.cap);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  useEffect(()=>{setShown(latest);},[latest]);
  const typed=text===null?shown.cap:Number(text);
  const valid=text===null||(text.trim()!==""&&Number.isInteger(typed)&&typed>=shown.minimum&&typed<=shown.maximum);
  const pending=text!==null&&valid&&typed!==shown.cap;
  const elsewhere=text!==null&&shown.cap!==began&&typed!==shown.cap;
  async function save(){
    const api=window.jarvisWindow;
    if(!api||busy||!pending)return;
    setBusy(true);setMessage("");
    const sent=typed;
    try{
      const result=await api.workspace<any>("saveXAllowance",{expectedXDailyPostCap:shown.cap,xDailyPostCap:sent});
      if(!alive.current)return;
      if(result?.refused){
        const current=Number(result.refused.current?.xDailyPostCap);
        if(result.refused.status===409&&Number.isInteger(current)){setShown(previous=>({...previous,cap:current}));setMessage("The allowance changed elsewhere (now "+current+"). Your number is kept.");}
        else setMessage(result.refused.status===404||result.refused.status===503?"The X allowance could not be saved just now. Your number is kept.":"The server did not accept that number. Your number is kept.");
        return;
      }
      const written=parseXWrite(result);
      if(!written||written.cap!==sent)throw new Error("unconfirmed");
      setShown(written);setText(null);setBegan(written.cap);setMessage("Allowance saved.");
    }catch{
      if(alive.current)setMessage("Could not confirm the allowance. Your number is kept.");
    }finally{if(alive.current)setBusy(false);}
  }
  return <Row plain label="X post allowance" help={"How many posts from watched accounts Jarvis may read per UTC day. 0 pauses reading until the next day. "+xUsageLine(shown)}>
    <span className="jv-proactive__ceiling">
      <span className="jv-field"><input type="number" aria-label="X post allowance per UTC day" min={shown.minimum} max={shown.maximum} value={text??String(shown.cap)} aria-invalid={!valid||undefined}
        onChange={event=>{if(text===null)setBegan(shown.cap);setText(event.currentTarget.value);setMessage("");}}
        onKeyDown={event=>{if(event.key==="Enter"){event.preventDefault();void save();}}}/></span>
      <button type="button" className="jv-btn jv-btn--sm" disabled={busy||!pending} onClick={()=>void save()}>{busy?"Saving…":"Save allowance"}</button>
    </span>
    {!valid&&<span className="jv-sub" role="alert">Enter a whole number from {shown.minimum} to {shown.maximum}.</span>}
    {elsewhere&&!message&&<span className="jv-sub" role="status">The allowance changed elsewhere (now {shown.cap}). Your number is kept.</span>}
    {message&&<span className="jv-sub" role="status">{message}</span>}
  </Row>;
}
