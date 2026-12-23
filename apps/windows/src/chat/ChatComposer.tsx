import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { Camera, X, Image, File, ChatCircle, Monitor } from "@phosphor-icons/react";
import { currentFollowUp, forgetFollowUp, subscribeFollowUp } from "../home/briefing-store.mjs";
import { ComposerBar } from "./ComposerBar";
import { ComposerDock } from "./ComposerDock";
import { VoiceBar } from "./VoiceBar";
import { NOT_SHARING, offeredSources, ShareStatus, useVisualFeed } from "./useVisualFeed";
import { CameraCapture } from "./CameraCapture";
import { fileTypes, photoTypes } from "../../shared/attachments.mjs";
import { Button, IconButton } from "../design/Buttons";
import type { PreviewChat } from "./usePreviewChat";
import type { PickerTicket } from "./useAttachments";
import { gateNotice, refusals } from "../../shared/voice-text-wire.mjs";

// The behaviour of every composer: the draft, dictation, attachments, visual input, send, steer and stop.
// ComposerDock draws it for Home, Chat and the open widget; ComposerBar draws the one line of the widget's mini bar.
export function ChatComposer({
  chat,
  reduced,
  full,
  composer,
  onVoice,
  onSend,
  onOpenVoice,
  bar,
  onActivity,
  inlineVoice,
  voiceBand,
  typeDuringCall,
  yieldFocus,
}: {
  chat: PreviewChat;
  reduced: boolean;
  full: boolean;
  composer: RefObject<HTMLTextAreaElement | null>;
  onVoice: () => void;
  onSend?: () => void;
  /** Shows the voice screen of the running call. Without it the bar of a minimised call cannot open voice. */
  onOpenVoice?: () => void;
  /** The ask field of the widget's mini bar: one line, no attachments. */
  bar?: boolean;
  /** Fires on real typing so the shared Chat field can respond gently. */
  onActivity?: () => void;
  /** Inline voice controls rendered inside the composer bar in Interactive mode so typing to the call stays available. */
  inlineVoice?: ReactNode;
  /** Interactive Voice status band at the top of the composer, so the floating field never covers it. */
  voiceBand?: ReactNode;
  /** The full window keeps its composer during a call: Send and Enter then message the call itself, never a Chat turn. */
  typeDuringCall?: boolean;
  /** Takes the keyboard on appearing only when nothing else holds it, so a page Dan moved to keeps his place. */
  yieldFocus?: boolean;
}) {
  const { state, dispatch } = chat;
  // Steer and Stop belong to a typed Chat turn. A Voice call that is speaking or thinking is not one.
  const busy = chat.turnBusy;
  // In a live call, Send and Enter are a message to that call: its own session, never a Chat turn, whatever the microphone does.
  const inVoice = chat.live && state.voice;
  const voiceHint = chat.voiceStarting ? "Starting Voice…" : !inVoice ? "" : state.voiceSend === "sending" ? "Sending to Jarvis…" : state.voiceText === "connecting" ? "Voice is connecting. Typing opens when it is ready."
    : state.voiceText === "reconnecting" ? "Voice is reconnecting. Your draft stays here." : state.voiceText === "waiting" ? refusals.waiting : state.voiceText === "briefing" ? refusals.briefing : state.micWait ? gateNotice : "";
  const voiceBlocked = inVoice && (state.voiceText !== "ready" || state.voiceSend === "sending");
  const [more, setMore] = useState(false);
  const liveShare=state.liveCall?state.liveShare??NOT_SHARING:null;
  const liveSources=state.liveCall?state.liveVideo as ("camera"|"screen")[]|null:null;
  const visual=useVisualFeed();
  const owner=useId();
  // With several monitors the "+" menu that asked stays open to choose one.
  const monitors=visual.picking?.owner===owner?visual.picking.monitors:null;
  const open=more||!!monitors;
  const {cancelPick}=visual;
  const setMenu=useCallback((next:boolean)=>{if(!next)cancelPick(owner);setMore(next);},[cancelPick,owner]);
  useEffect(()=>()=>cancelPick(owner),[cancelPick,owner]);
  const [camera,setCamera]=useState(false);
  const picker=useRef<HTMLInputElement>(null);
  const pickerTicket=useRef<PickerTicket|undefined>(undefined);
  const pickerLate=useRef<AbortController|null>(null);
  function pick(photos:boolean){
    const input=picker.current;if(!input)return;
    const ticket=pickerTicket.current=chat.attachments.begin();
    // The chooser can answer after this composer was left (the screen changed while it was open). React no longer hears that answer, so
    // the element's own listener takes it, for the one message it was opened for: the ticket refuses a changed account or Home message.
    pickerLate.current?.abort();
    const late=pickerLate.current=new AbortController();
    const add=chat.attachments.add;
    input.addEventListener("change",()=>{
      if(input.isConnected)return;
      add(Array.from(input.files??[]),ticket);input.value="";
    },{once:true,signal:late.signal});
    input.accept=Object.keys(photos?photoTypes:fileTypes).map(key=>"."+key).join(",");setMenu(false);input.click();
  }
  const menu = useRef<HTMLDivElement>(null);
  const plus = useRef<HTMLButtonElement>(null);
  // The choices a call offered are not left open after it ends.
  useEffect(() => { if (!state.voice) setMenu(false); }, [state.voice, setMenu]);
  const dictating = state.input === "dictation";
  const text=dictating?chat.dictationText:state.draft;
  const wasDictating=useRef(false);
  useEffect(()=>{
    const finished=wasDictating.current&&!dictating;
    wasDictating.current=dictating;
    const el=composer.current,result=chat.dictationResult.current;
    if(!finished||!el||!result||el.value!==result.text)return;
    el.focus({preventScroll:true});
    el.setSelectionRange(result.start,result.end);
  },[dictating,composer,chat.dictationResult]);
  // A running reply, this app's own or one it only follows, is never steered by Send or Enter: only the explicit action below
  // does, for the exact reply shown here. In a Voice call Send is the call's own message and this does not apply.
  const running = chat.live && !inVoice ? chat.runningTurn : null;
  const steer = running && !chat.stopping && !dictating && text.trim() ? () => chat.steerReply(running.id) : null;
  const sendLabel = inVoice ? "Send to Jarvis in Voice" : "Send message";
  // While Ask Jarvis dictation runs, the Dock's trailing button is Send, not Voice: it finishes the dictation and sends the final text.
  // The widget's mini bar keeps finishing only, and a turn that cannot be steered keeps its Stop.
  const dictationSend = dictating && !bar && !(busy && !chat.live);
  const slot = dictationSend ? "send" : busy && !(inVoice && text.trim()) ? "stop" : text.trim() ? "send" : "voice";
  // The finished dictation sends through the one normal path below, from the latest render, and never after this composer is gone.
  const alive = useRef(true), sendFinal = useRef<(value: string) => void>(() => {});
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const focusComposer = useCallback(
    (element: HTMLTextAreaElement | null) => {
      composer.current = element;
      if (!yieldFocus || !document.activeElement || document.activeElement === document.body) element?.focus({ preventScroll: true });
    },
    [composer, yieldFocus],
  );
  useEffect(() => {
    if (!open) return;
    menu.current?.focus();
    const outside = (event: PointerEvent) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !plus.current?.contains(event.target as Node)
      )
        setMenu(false);
    };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [open, monitors, setMenu]);
  const submit = (value: string) => {
    if ((busy && !chat.live) || !value.trim()) return;
    if(inVoice){dispatch({type:"send",text:value,look:visual.sample});onSend?.();return;}
    if(visual.starting)return;
    try{
      const frame=visual.sample();
      visual.setError("");
      dispatch({type:"send",text:value,visual:frame});
    }catch(error){
      visual.setError(error instanceof Error?error.message:"Preview unavailable.");
      return;
    }
    onSend?.();
  };
  sendFinal.current = value => { if (alive.current) submit(value); };
  const send = () => {
    if(dictating){
      if(dictationSend)dispatch({type:"finish-dictation",submit:(value:string)=>sendFinal.current(value)});
      else dispatch({type:"finish-dictation"});
      return;
    }
    submit(text);
  };
  // "+" is the only place a share starts, on a Realtime call too: the one owner answers its frame requests. On a Live call a source is offered only where the call takes video (`offeredSources`),
  // and none while one is being asked for or running, until it is stopped. Sharing needs the desktop app; a plain browser preview offers none of it.
  const visualActions=window.jarvisWindow&&!visual.busy?offeredSources(visual.actions,liveShare,liveSources):[];
  const attachmentsFull=chat.attachments.items.length>=5||chat.attachments.uploading;
  // A share is not an attachment, so a full list of files does not disable it.
  const menuItems=monitors
    ? monitors.map(monitor=>({label:monitor.name,Icon:Monitor,disabled:false}))
    : [{ label: "Photos", Icon: Image },{ label: "Camera", Icon: Camera },{ label: "Files", Icon: File },...visualActions.map(({label,Icon})=>({label,Icon,disabled:false}))];
  function choose(label:string){
    const monitor=monitors?.find(item=>item.name===label);
    setMenu(false);
    if(monitor){visual.chooseMonitor(monitor);plus.current?.focus();return;}
    const action=visualActions.find(a=>a.label===label);
    if(action)action.run(owner);
    else if(label==="Camera"){visual.stop();setCamera(true);}
    else pick(label==="Photos");
  }
  const toggleDictation=()=>dispatch(dictating?{ type: "finish-dictation" }:{ type:"capture", input:"dictation",selection:composer.current?{
    original:state.draft,start:composer.current.selectionStart,end:composer.current.selectionEnd
  }:undefined });
  const picked=<input hidden ref={picker} type="file" multiple onChange={event=>{chat.attachments.add(Array.from(event.currentTarget.files??[]),pickerTicket.current);pickerTicket.current=undefined;event.currentTarget.value="";}}/>;
  // The Home message a follow-up is about. It is shown so the owner sees it, and nothing is sent with it until they send.
  const followUp=useSyncExternalStore(subscribeFollowUp,currentFollowUp);
  const notices=<>
      {followUp&&<div className="composer-files" aria-label="Home message for this follow-up"><span><ChatCircle size={14}/>{followUp.headline}<IconButton label="Remove the Home message" onClick={()=>forgetFollowUp()}><X size={12}/></IconButton></span></div>}
      {!!chat.attachments.items.length&&<div className="composer-files" aria-label="Files to send">{chat.attachments.items.map(item=><span key={item.key}><File size={14}/>{item.file.name}<IconButton disabled={chat.attachments.uploading} label={"Remove "+item.file.name} onClick={()=>chat.attachments.clear([item.key])}><X size={12}/></IconButton></span>)}</div>}
      {chat.attachments.error&&<p role="alert">{chat.attachments.error}</p>}
      {chat.attachments.uploading&&<span role="status" className="jv-wait">Attaching files…</span>}
      {voiceHint&&<span role="status" className="jv-wait">{voiceHint}</span>}
      {chat.conflict && <div role="alert">Your draft changed on another device. <Button type="button" onClick={()=>chat.chooseDraft(false)}>Use other draft</Button><Button type="button" onClick={()=>chat.chooseDraft(true)}>Keep mine</Button><details><summary>Compare</summary><p>{chat.conflict.text}</p></details></div>}
      {steer && <div className="composer-sync" role="status"><span>Jarvis is still answering. Enter and Send do not change that reply.</span>
        <Button type="button" variant="quiet" onClick={steer}>Steer this reply</Button>
      </div>}
      {!!chat.kept.length&&<ul className="composer-kept" aria-label="Messages Jarvis did not confirm, oldest first">{chat.kept.map((request,index)=>{
        const name=(request.kind==="steer"?"Follow-up ":"Message ")+(index+1)+": "+request.text;
        return <li key={request.id}>
          <span className="composer-kept-body"><span className="composer-kept-text">{name}</span>
            {(!!request.files.length||!!request.context)&&<span>{[request.context,...request.files].filter(Boolean).join(", ")}</span>}
            {!request.canRetry&&!!request.why&&<span>{request.why}</span>}</span>
          <span className="composer-kept-actions">
            <Button type="button" variant="quiet" disabled={!request.canRetry} title={request.why||undefined} aria-label={"Send again, "+name+(request.why?" (unavailable: "+request.why+")":"")} onClick={()=>chat.retryHeld(request.id)}>Send again</Button>
            <Button type="button" variant="quiet" aria-label={"Dismiss, "+name+". It is not sent and not looked for again."} onClick={()=>chat.dismissHeld(request.id)}>Dismiss</Button>
          </span>
        </li>;
      })}</ul>}
      {chat.error && <div className="composer-sync" role={state.voice?"alert":"status"}><span>{chat.error}</span>
        {chat.retrySync&&<Button type="button" variant="quiet" onClick={chat.retrySync}>Reconnect</Button>}
      </div>}
  </>;
  // In the widget, a call away from its voice screen takes the composer's place until it ends (#2335).
  // Ending it from the bar gives the keyboard back to the composer that returns.
  const ended=useRef(false);
  useEffect(()=>{
    if(state.voice||!ended.current)return;
    ended.current=false;
    composer.current?.focus({preventScroll:true});
  },[state.voice,composer]);
  if(state.voice&&!inlineVoice&&!typeDuringCall)return <VoiceBar chat={chat} compact={bar} onOpen={onOpenVoice} onEnd={()=>{ended.current=true;dispatch({type:"voice",active:false});}}/>;
  if(camera)return <CameraCapture onClose={()=>setCamera(false)} onPhoto={file=>chat.attachments.add([file])}/>;
  if(bar)return <ComposerBar bind={element=>{composer.current=element;}} text={text} busy={busy} live={chat.live} dictating={dictating} slot={slot} sendLabel={sendLabel}
    send={send} steer={steer ?? undefined} stop={()=>dispatch({type:"stop"})} voice={onVoice} toggleDictation={toggleDictation} cancelDictation={()=>dispatch({type:"cancel-capture"})}
    draft={value=>dispatch({type:"draft",text:value})} problem={chat.error||chat.attachments.error||""}/>;
  return <ComposerDock id={full?"home-message":"widget-message"} field={composer} bind={focusComposer} text={text} busy={busy} live={chat.live} dictating={dictating} dictationSend={dictationSend} slot={slot} sendLabel={sendLabel}
    more={open} setMore={setMenu} menuLabel={monitors?"Choose a screen":undefined} plus={plus} menu={menu} menuItems={menuItems} choose={choose} menuDisabled={attachmentsFull}
    send={send} stop={()=>dispatch({type:"stop"})} voice={onVoice} toggleDictation={toggleDictation} cancelDictation={()=>dispatch({type:"cancel-capture"})}
    draft={value=>{onActivity?.();dispatch({type:"draft",text:value});}} paste={files=>chat.attachments.add(files)} reduced={reduced}
    inlineVoice={inlineVoice} voiceActive={state.voice} voiceBand={voiceBand} sendBlocked={voiceBlocked?(voiceHint||"Jarvis is confirming your last message."):undefined} placeholder={inlineVoice||state.voice?"Message Jarvis in Voice":undefined}><ShareStatus/>{picked}{notices}</ComposerDock>;
}
