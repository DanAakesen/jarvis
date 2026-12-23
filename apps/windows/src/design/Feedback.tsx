import { useEffect, useRef, useState } from "react";
import { Bell, CheckCircle, WarningCircle, X } from "@phosphor-icons/react";
import type { Library } from "../library/useLibrary";

type Notice = {
  message: string;
  error?: boolean;
  approvalId?: string;
  source?: "activity"|"approval"|"reply";
  undo?: () => void;
  /** Makes the message a button. Runs after the toast is dismissed; never kept in history. */
  open?: () => void;
  task?: { id: string; done: boolean; version?: string };
  /** One button that runs after the toast is dismissed, like Undo. Never kept in history. */
  action?: { label: string; run: () => void };
  /** Names a notice that one place owns: a new notice with the same tag replaces the shown one, and `withdraw` removes it when its action no longer applies. */
  tag?: string;
};
const notices = new EventTarget();

/** Announce confirmed changes only. No record contents go into the message. */
export function notify(message: string, options: Omit<Notice, "message"> = {}) {
  notices.dispatchEvent(new CustomEvent("saved", { detail: { message, ...options } }));
}
/** Removes the shown notice with this tag. The bell keeps its record. */
export function withdraw(tag: string) {
  notices.dispatchEvent(new CustomEvent("withdraw", { detail: tag }));
}

/** Recovery callbacks can change every render. Only a new failure should ring the bell. */
export function useFailureNotice(tag: string, message: string | null | undefined, reconnect?: (() => void) | null) {
  const latest = useRef(reconnect);
  const canReconnect = !!reconnect;
  useEffect(() => { latest.current = reconnect; }, [reconnect]);
  useEffect(() => {
    if (!message) return;
    notify(message, { tag, error: true, action: canReconnect
      ? { label: "Reconnect", run: () => latest.current?.() } : undefined });
    return () => withdraw(tag);
  }, [tag, message, canReconnect]);
}

type Entry=Notice & {id:string;at:number};
type History=Pick<Entry,"id"|"message"|"at"|"error"|"source">;

export function useNotifications(account:string|null){
  const [state,set]=useState({account,history:[] as History[],popups:[] as Entry[],unread:false});
  if(state.account!==account)set({account,history:[],popups:[],unread:false});
  useEffect(()=>{
    const show=(event:Event)=>{
      const entry:Entry={...(event as CustomEvent<Notice>).detail,id:crypto.randomUUID(),at:Date.now()};
      const {id,at,message,error,source}=entry;
      // Server activity already has a bell row. Never retain undo callbacks in history.
      set(old=>old.account!==account?old:{account,unread:true,
        history:source==="activity"||source==="approval"?old.history:[{id,at,message,error,source},...old.history].slice(0,100),
        popups:[entry,...old.popups.filter(p=>!entry.tag||p.tag!==entry.tag)].slice(0,3)});
    };
    const withdrawn=(event:Event)=>set(old=>old.account!==account||!old.popups.some(p=>p.tag===(event as CustomEvent<string>).detail)?old
      :{...old,popups:old.popups.filter(p=>p.tag!==(event as CustomEvent<string>).detail)});
    notices.addEventListener("saved",show);
    notices.addEventListener("withdraw",withdrawn);
    return ()=>{notices.removeEventListener("saved",show);notices.removeEventListener("withdraw",withdrawn);};
  },[account]);
  return {...state,read:()=>set(s=>({...s,unread:false,popups:[]})),
    dismiss:(id:string,remove=false)=>set(s=>({...s,popups:s.popups.filter(p=>p.id!==id),
      history:remove?s.history.filter(p=>p.id!==id):s.history}))};
}

type Decisions=Pick<ReturnType<typeof import("../ui/Activity").useActivity>,"pending"|"decide"|"deciding">;
export function Feedback({library,alerts,feed}:{library:Library;alerts:ReturnType<typeof useNotifications>;feed:Decisions}){
  return <div className="jv jv-feedback-stack">{alerts.popups.map(notice=>
    <Popup feed={feed} key={notice.id} library={library} notice={notice} dismiss={()=>alerts.dismiss(notice.id)}/>)}</div>;
}

function Popup({library,notice,dismiss,feed}:{feed:Decisions;library:Library;notice:Entry;dismiss:()=>void}){
  const [hovering,hover]=useState(false),[focused,focus]=useState(false);
  useEffect(()=>{
    if(hovering||focused||notice.approvalId)return;
    const timer=window.setTimeout(dismiss,notice.task||notice.undo||notice.action||notice.error?8500:5000);
    return ()=>clearTimeout(timer);
  },[notice,hovering,focused]);
  const Icon=notice.error?WarningCircle:notice.source?Bell:CheckCircle;
  const expected = notice.task;
  const task = expected && library.tasks.items.find(t => t.id === expected.id && t.done === expected.done && t.version === expected.version);
  const canToggle = task && !library.saving && !library.tasks.edits.has(task.id);
  const approval=notice.approvalId&&feed.pending.find(c=>c.id===notice.approvalId);
  if(notice.approvalId&&!approval)return null;
  return <div className="jv jv-toast jv-feedback" onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}
    onFocus={() => focus(true)} onBlur={() => focus(false)}>
    {notice.open&&!approval?<span role="status"><button type="button" className="jv-feedback-open" title="Open in Chat"
      onClick={()=>{dismiss();notice.open?.();}}><Icon size={18} aria-hidden="true"/><span>{notice.message}</span></button></span>
    :<><Icon size={18} aria-hidden="true"/><span role={notice.error?"alert":"status"}>{approval?<><strong>Approval requested</strong><span className="jv-approval-text">{approval.summary}</span>
      <span className="jv-approval-actions">
        <button type="button" className="jv-btn jv-btn--sm" disabled={!!feed.deciding} onClick={()=>void feed.decide(approval.id,"reject")}>Decline</button>
        <button type="button" className="jv-btn jv-btn--sm jv-btn--primary" disabled={!!feed.deciding} onClick={()=>void feed.decide(approval.id,"approve")}>Approve</button>
      </span></>:notice.message}</span></>}
    {(notice.undo || canToggle) && <button className="jv-btn jv-btn--sm" type="button" onClick={() => {
      dismiss();
      if (canToggle) library.toggleTask(task.id);
      else notice.undo?.();
    }}>Undo</button>}
    {notice.action && <button className="jv-btn jv-btn--sm" type="button" onClick={() => { dismiss(); notice.action?.run(); }}>{notice.action.label}</button>}
    <button className="jv-icon-btn jv-icon-btn--sm" aria-label="Dismiss confirmation" type="button" onClick={dismiss}><X size={14}/></button>
  </div>;
}
