import { SentAttachment } from "./SentAttachment";
import { ReplyHeading, ReplyContent } from "./ReplyContent";
import { MarkdownText } from "../ui/MarkdownText";
import { ChatReading, ChatResultSlot, type Reading } from "./ChatResultSlot";
import {VoiceSharing} from "./useVisualFeed";
import { openedUnverified, placeTools, type ActivityMessage } from "./ToolActivity";
import { lazy, Suspense, type UIEvent, useContext, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUp, ArrowDown, ClosedCaptioning,
  Microphone,
  MicrophoneSlash,
  Waveform,
  Stop,
  ArrowsOutSimple,
  X,
  ArrowCounterClockwise, ChatCircle, CalendarCheck, Lightbulb, ListChecks, ClockCounterClockwise,
} from "@phosphor-icons/react";
import { ChatOrbStage } from "../orb/ChatOrbStage";
import type { PreviewChat } from "./usePreviewChat";
import { ChatComposer } from "./ChatComposer";
import { Button, IconButton } from "../design/Buttons";
import { ChatSearch } from "./ChatSearch";
import "../design/chat.css";
import { LiveIcon, liveKind } from "../design/LiveIcon";
import type { GeneratedView } from "@jarvis/contracts";
const InlineResults=lazy(()=>import("./InlineResults"));
/** Ways to start an empty conversation: a name, and the words it puts in the composer. Nothing is sent until the owner sends it. */
const starters=[
  [CalendarCheck,"Plan my day","Help me plan my day"],
  [Lightbulb,"Think it through","Talk an idea through"],
  [ListChecks,"What needs me","What needs my attention today?"],
  [ClockCounterClockwise,"Catch me up","Catch me up on what changed since yesterday"],
] as const;
const greeting=()=>{const hour=new Date().getHours();return hour<5?"Still up?":hour<12?"Good morning":hour<18?"Good afternoon":"Good evening";};

export function Activity({ chat }: { chat: PreviewChat }) {
  return (
    <span
      className={`chat-activity ${chat.busy ? "is-busy" : ""}`}
      role="status"
    >
      {chat.busy ? <LiveIcon kind={liveKind(chat.status)} /> : <span className="activity-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>}
      <span className={chat.busy ? "state-shimmer" : ""}>{chat.status}</span>
    </span>
  );
}
export function ChatView({
  chat,
  reduced,
  full = false,
  beside, backgroundMotion, openResult, onNote, account, replyTarget, clearTarget, openReminder, jump, onExpand,
}: {
  beside?: { context: string; expand: () => void; close: () => void };
  /** The widget only: carries the voice session over to the full window. */
  onExpand?:()=>void;
  jump:(id:string)=>void;
  chat: PreviewChat;
  reduced: boolean;
  full?: boolean;
  backgroundMotion: boolean;
  replyTarget:string|null;
  clearTarget:(id:null)=>void;
  openReminder:(id:string)=>void;
  openResult:(id:string,view:GeneratedView)=>void;
  onNote:(path:string,directory:string)=>void;
  account:string|null;
}) {
  const { state, dispatch, busy } = chat;
  const results=useContext(ChatResultSlot);
  // Commit interactive controls first. React can yield while preparing
  // the history and ambient canvas without delaying the opening gesture.
  const ready=useDeferredValue(true,false);
  // The widget opens on the last two turns and adds the rest of the recent tail once its opening has settled.
  const [settled,setSettled]=useState(!!full||reduced);
  useEffect(()=>{
    if (settled || full || reduced) return;
    const timer=window.setTimeout(()=>setSettled(true),240);
    return ()=>clearTimeout(timer);
  },[settled,full,reduced]);
  const [existing]=useState(()=>new Set(state.messages.map((message:ActivityMessage)=>message.id)));
  const placement=placeTools(ready?state.messages:[],chat.tools,busy);
  const messages = useRef<HTMLDivElement>(null);
  const scrollFade=useRef(0);
  useEffect(()=>()=>clearTimeout(scrollFade.current),[]);
  const composer = useRef<HTMLTextAreaElement>(null);
  const transcript=useRef<HTMLDivElement>(null);
  const followVoice=useRef(true);
  useLayoutEffect(()=>{followVoice.current=true;},[state.speaker,state.voice]);
  useLayoutEffect(()=>{
    const view=transcript.current;
    if(view&&followVoice.current)view.scrollTop=view.scrollHeight;
  },[state.voice,state.speaker,state.transcript]);
  const lastAssistant = [...state.messages]
    .reverse()
    .find((message: { role: string }) => message.role === "assistant");
  // Keep the first visible message fixed as the pane changes width. A reader at the end follows new replies.
  const localReading=useRef<Reading>({});
  const reading=useContext(ChatReading)??localReading.current;
  const [follow,setFollow]=useState(!reading.id);
  const measured=useRef(0);
  function rememberLine(el:HTMLElement) {
    const top=el.getBoundingClientRect().top;
    const rows=el.querySelectorAll<HTMLElement>("[data-message]");
    let low=0, high=rows.length;
    while(low<high){
      const middle=(low+high)>>>1;
      if(rows[middle].getBoundingClientRect().bottom<=top)low=middle+1;
      else high=middle;
    }
    const row=rows[low];
    if(row){reading.id=row.dataset.message;reading.offset=row.getBoundingClientRect().top-top;}
  }
  // Captions (CC) stay as chosen on this PC. The share buttons of a live session are drawn by VoiceSharing into the row of voice controls.
  const [captions,setCaptions]=useState(()=>{try{return localStorage.getItem("jarvis.windows.voice.captions")!=="off";}catch{return true;}});
  const [shareSlot,setShareSlot]=useState<HTMLElement|null>(null);
  function toggleCaptions(){const next=!captions;setCaptions(next);try{localStorage.setItem("jarvis.windows.voice.captions",next?"on":"off");}catch{/* The choice then lasts for this visit only. */}}
  const anchor=useRef<{row:Element;top:number}|null>(null);
  // Only mount the recent tail on open. Keep its first ID stable while
  // reading so incoming turns cannot push the reader out of the window.
  const [firstId,setFirstId]=useState<string|null>(reading.first??null);
  const indexOf=(id:string|null|undefined)=>id?state.messages.findIndex((m:ActivityMessage)=>m.id===id):-1;
  const first=indexOf(firstId), target=indexOf(replyTarget);
  // Open on eight recent turns plus any live conversation. Prepend older history as the reader scrolls up.
  const liveStart=full?state.messages.findIndex((m:ActivityMessage)=>!m.historical):-1;
  const recent=state.messages.length-(settled||full||reduced?8:2);
  const start=firstId==="all"?0:Math.max(0,Math.min(
    first>=0?first:recent,liveStart>=0?liveStart:Infinity,target>=0?target-2:Infinity));
  function earlier(){
    const row=messages.current?.querySelector("[data-message]");
    if(row)anchor.current={row,top:row.getBoundingClientRect().top};
    setFollow(false);
    if(start>0)setFirstId(state.messages[Math.max(0,start-10)].id);
    else {setFirstId("all");void chat.more?.();}
  }
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element)return;
    const saved=anchor.current;
    if(saved && saved.row!==element.querySelector("[data-message]")){
      element.scrollTop+=saved.row.getBoundingClientRect().top-saved.top;
      anchor.current=null;
    }else if(follow){
      const frame=requestAnimationFrame(()=>{element.scrollTop=Number.MAX_SAFE_INTEGER;});
      return ()=>cancelAnimationFrame(frame);
    }
  },[state.messages,state.phase,state.voice,chat.tools,follow,start,ready]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element||!replyTarget||state.voice)return;
    const row=element.querySelector<HTMLElement>('[data-message="'+CSS.escape(replyTarget)+'"]');
    if(!row)return;
    setFirstId(state.messages[start]?.id??null);
    setFollow(false);
    row.focus({preventScroll:true});
    row.scrollIntoView({block:"center"});
    rememberLine(element);
    reading.first=state.messages[start]?.id;
    if(!reduced)row.animate([{opacity:0.5},{opacity:1}],{duration:350});
    clearTarget(null);
  },[replyTarget,state.messages,state.voice,clearTarget,reduced,ready]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element||state.voice||replyTarget||!ready)return;
    const position=()=>{
      measured.current=element.clientWidth;
      if(follow){element.scrollTop=element.scrollHeight;return;}
      if(!reading.id||anchor.current)return;
      const row=element.querySelector<HTMLElement>('[data-message="'+CSS.escape(reading.id)+'"]');
      if(row)element.scrollTop+=row.getBoundingClientRect().top-element.getBoundingClientRect().top-(reading.offset??0);
      else if(state.messages.length){reading.id=undefined;setFollow(true);}
    };
    position();
    const resize=new ResizeObserver(position);
    resize.observe(element);
    const newest=element.querySelectorAll("[data-message]");
    if(newest.length)resize.observe(newest[newest.length-1]);
    return ()=>resize.disconnect();
  },[follow,state.voice,replyTarget,state.messages.at(-1)?.id,ready]);
  const latest=()=>{
    anchor.current=null;
    reading.id=undefined;
    reading.first=undefined;
    setFollow(true);
    if(messages.current)messages.current.scrollTop=messages.current.scrollHeight;
  };
  useEffect(() => {
    if (!replyTarget && !state.voice && state.input === "typing")
      composer.current?.focus({ preventScroll: true });
  }, [state.voice, state.input]);
  const startVoice = () => {
    dispatch({ type: "voice", active: true });
    if (!busy) dispatch({ type: "capture", input: "voice" });
  };
  const scrolled=(event:UIEvent<HTMLDivElement>)=>{
    const el=event.currentTarget;
    if(!el.hasAttribute("data-scrolling"))el.setAttribute("data-scrolling","");
    clearTimeout(scrollFade.current);
    scrollFade.current=window.setTimeout(()=>el.removeAttribute("data-scrolling"),650);
    if(measured.current && measured.current!==el.clientWidth)return;
    const bottom=el.scrollHeight-el.scrollTop-el.clientHeight<60;
    if(bottom){reading.id=undefined;reading.first=undefined;}
    else if(!anchor.current){
      rememberLine(el);
      reading.first=state.messages[start]?.id;
      if(!firstId)setFirstId(reading.first??null);
    }
    setFollow(bottom);
    if(!bottom&&el.scrollTop<90&&(start>0||chat.more)&&!anchor.current)earlier();
  };
  const clock=(at?:string)=>at&&!Number.isNaN(Date.parse(at))?new Date(at).toLocaleTimeString(undefined,{hour:"2-digit",minute:"2-digit"}):"";
  const dayOf=(at?:string)=>{
    if(!at||Number.isNaN(Date.parse(at)))return "";
    const date=new Date(at), today=new Date(), days=Math.round((new Date(today.getFullYear(),today.getMonth(),today.getDate()).getTime()-new Date(date.getFullYear(),date.getMonth(),date.getDate()).getTime())/86400000);
    return days===0?"Today":days===1?"Yesterday":date.toLocaleDateString(undefined,{weekday:"short",day:"numeric",month:"short"});
  };
  type Row=ActivityMessage&{at?:string};
  const rows:Row[]=ready?state.messages.slice(start):[];
  const all:Row[]=state.messages, last=all.at(-1);
  const session=last?all.filter(m=>(m.sessionId??"")===(last.sessionId??"")&&(m.channel??"chat")===(last.channel??"chat")):[];
  const sub=!all.length?"New session":!chat.live?"Sample conversation":session[0]?.at&&last?.sessionId?"Session from "+clock(session[0].at)+" · "+session.length+(session.length===1?" message":" messages"):all.length+" messages loaded";
  const streaming=last?.id==="streaming";
  const pending = streaming ? [...rows].reverse().find(row => row.role === "user" && placement.get(row.id)?.active) : undefined;
  function followUp(prompt: string) {
    if (state.input === "dictation") return "Finish dictation before adding a follow-up.";
    const text = state.draft.endsWith(prompt) ? state.draft : state.draft.trim() ? state.draft + "\n\n" + prompt : prompt;
    if (text.length > (chat.live ? 20000 : 4000)) return "Shorten the draft to make room for this follow-up.";
    dispatch({type:"draft", text});
    composer.current?.focus({preventScroll:true});
    return "";
  }
  const liveTools=[...placement.values()].some(group=>group.active);
  // The thread and composer of the Jarvis design system, in the full window and in the widget. The page header belongs to
  // the full window. Voice keeps its own view until the new orb is built.
  // The empty conversation keeps a slot as tall as the composer, so the composer can rest in it whatever it holds.
  const frame=useRef<HTMLDivElement>(null), hello=full&&ready&&!all.length;
  useEffect(()=>{
    const root=frame.current, dock=root?.querySelector<HTMLElement>(":scope > .jv-dock");
    if(!hello||!root||!dock)return;
    const fit=new ResizeObserver(()=>root.style.setProperty("--jv-dock-h",dock.offsetHeight+"px"));
    fit.observe(dock);
    return ()=>fit.disconnect();
  },[hello]);
  const contextLine=beside ? "["+beside.context.replace(/\s+/g," ").slice(0,320)+"]" : "";
  const withContext=state.draft ? state.draft+"\n\n"+contextLine : contextLine+"\n";
  const included=state.draft.split("\n").includes(contextLine);
  const thread=<div ref={frame} className={"jv jv-chat"+(full?"":" jv-chat--widget")} inert={state.voice} aria-hidden={state.voice}>
    {full&&<header className="jv-pagehead">
      <h1>Chat</h1>{!beside&&<span className="jv-sub">{sub}</span>}
      {chat.live?<span className={"jv-fresh"+(chat.error?" is-failed":"")} title={chat.error||undefined}>{chat.error?"Connection problem":"Connected"}</span>:<span className="jv-fresh is-stale">Preview</span>}
      <span className="jv-grow"/>
      <ChatSearch chat={chat} account={account} jump={jump}/>
      {beside&&<>
        <IconButton label="Expand Chat" onClick={beside.expand}><ArrowsOutSimple size={15}/></IconButton>
        <IconButton label="Close Chat beside page" onClick={beside.close}><X size={15}/></IconButton>
      </>}
    </header>}
    {beside&&<div className="jv-context-choice">
      <span className="jv-trunc" title={contextLine}>{contextLine.slice(1,-1)}</span>
      <button type="button" className="jv-btn jv-btn--sm" disabled={included||state.input==="dictation"||withContext.length>(chat.live?20000:4000)}
        title="Insert this context as editable text in your shared draft" onClick={()=>{
          dispatch({type:"draft",text:withContext});
          composer.current?.focus({preventScroll:true});
        }}>{included?"In draft":"Add to draft"}</button>
    </div>}
    <div className="jv-chatscroll" ref={messages} onScroll={scrolled} role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions">
      <div className="jv-thread">
        {ready&&(start>0||chat.more)&&<button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={earlier}><ArrowUp size={14} aria-hidden="true"/>Earlier messages</button>}
        {/* An empty conversation in the full window greets, holds the composer in the middle of the page (the slot is where it rests) and offers a few ways to start. */}
        {ready&&!all.length&&(full?<div className="jv-empty jv-hello"><h2>{greeting()}</h2><span>What’s on your mind? A thought, a plan, a little clarity.</span>
          <div className="jv-hello__slot" aria-hidden="true"/>
          <div className="jv-hello__starts">{starters.map(([Icon,name,text])=><button type="button" key={name} className="jv-hello__start" onClick={()=>{dispatch({type:"draft",text});composer.current?.focus();}}><Icon aria-hidden="true"/><b>{name}</b><span>{text}</span></button>)}</div></div>
        :<div className="jv-empty"><ChatCircle aria-hidden="true"/><h2>What’s on your mind?</h2><span>A thought, a plan, a little clarity. Start wherever you are.</span>
          <div className="jv-row">{starters.slice(0,2).map(([,,text])=><button type="button" key={text} className="jv-btn jv-btn--sm" onClick={()=>{dispatch({type:"draft",text});composer.current?.focus();}}>{text}</button>)}</div></div>)}
        {rows.map((message,index)=>{
          const before=rows[index-1], user=message.role==="user", group=message===pending?undefined:placement.get(message.id==="streaming"&&pending?pending.id:message.id);
          const blocks=Array.isArray(message.blocks)&&message.blocks.length>0&&<Suspense fallback={null}><InlineResults blocks={message.blocks} open={openResult} onNote={onNote} account={account}/></Suspense>;
          const day=dayOf(message.at), newDay=!!day&&(!before||dayOf(before.at)!==day), newSession=!!message.sessionId&&(!before||before.sessionId!==message.sessionId);
          const label=[newDay||(newSession&&day)?day:"",newSession&&clock(message.at)?"session from "+clock(message.at):""].filter(Boolean).join(" · ");
          const live=message.id==="streaming";
          return <div className={"jv-turn "+(user?"is-user":"is-reply")} tabIndex={-1} data-message={message.id} key={message.id}>
            {label&&message.id!=="streaming"&&<div className="jv-divider"><span>{label}</span></div>}
            {user?<>
              <motion.div className="jv-bubble" initial={message.historical||existing.has(message.id)?false:{opacity:0,y:reduced?0:28}} animate={{opacity:1,y:0}} transition={{duration:reduced?0:.32,ease:[.2,.8,.2,1]}}>
                <span className="jv-sr">You: </span>
                {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><SentAttachment file={f} key={f.id}/>)}</div>}
                {message.text}
              </motion.div>
              {group&&<div className="jv-reply"><ReplyHeading group={group} status={group.active?chat.status:undefined}/></div>}
            </>:<div className="jv-reply">
              {!chat.live&&<span className="jv-sr">Sample reply</span>}
              <ReplyHeading group={group} status={live?"Replying":undefined}
                time={clock(message.at)} copy={live?undefined:message.text}/>
              {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><SentAttachment file={f} key={f.id}/>)}</div>}
              {full&&!live?<ReplyContent source={message.text} latest={message===last&&!busy} openTable={openResult} append={followUp}
                failed={!!group?.calls.some(c=>c.outcome==="error"&&!openedUnverified(c))}>{blocks}</ReplyContent>
                :<><MarkdownText source={message.text}/>{blocks}</>}
              {message.reminderItemId&&<div className="jv-msgmeta"><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>openReminder(message.reminderItemId!)}>View reminder</button></div>}
            </div>}
            {user&&message.reminderItemId&&<div className="jv-msgmeta"><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>openReminder(message.reminderItemId!)}>View reminder</button></div>}
          </div>;
        })}
        {results}
        {busy&&!streaming&&!liveTools&&<div className="jv-reply" role="status"><ReplyHeading status={chat.status}/></div>}
        {state.phase==="stopped"&&<div className="jv-msgmeta"><span>Reply stopped.</span><button type="button" className="jv-btn jv-btn--sm jv-btn--ghost" onClick={()=>dispatch({type:"retry"})}><ArrowCounterClockwise size={14} aria-hidden="true"/>Try again</button></div>}
      </div>
    </div>
    {!follow&&<button type="button" className="jv-icon-btn jv-chat__jump" aria-label="Jump to latest message" title="Jump to latest message" onClick={latest}><ArrowDown size={16} aria-hidden="true"/></button>}
    <ChatComposer onSend={latest} chat={chat} reduced={reduced} full={full} composer={composer} onVoice={startVoice}/>
  </div>;
  return (
    <div
      className={`chat-view ${full ? "chat-view-full chat-desk" : ""}`}
      data-voice={state.voice}
      data-motion={reduced ? "still" : "live"}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        if (state.input === "dictation" || state.voice) {
          event.stopPropagation();
          event.preventDefault();
          dispatch(
            state.input === "dictation"
              ? { type: "cancel-capture" }
              : { type: "voice", active: false },
          );
        }
      }}
    >
      {state.voice&&<ChatOrbStage activity={chat.orbState} still={reduced || !backgroundMotion} levels={chat.levels}/>}
      <AnimatePresence initial={false}>
        {state.voice && (
          <motion.div
            key="voice"
            className="voice-view"
            initial={{ opacity: 0, y: reduced ? 0 : 7 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : .25, ease:[.16,1,.3,1] }}
          >
            {chat.live&&<VoiceSharing slot={shareSlot}/>}
            <div className="voice-orb-space" aria-hidden="true"/>
            <Activity chat={chat} />
            <div
              ref={transcript}
              onScroll={e=>{
                const view=e.currentTarget;
                followVoice.current=view.scrollHeight-view.scrollTop-view.clientHeight<36;
              }}
              className="voice-transcript"
              style={captions?undefined:{display:"none"}}
              role="log"
              aria-label="Voice transcript"
              aria-live="polite"
            >
              {state.input === "voice" ? (
                <p className={state.speaker==="assistant"?"voice-reply":undefined}>
                  <span className="sr-only">{state.speaker==="assistant"?"Jarvis":"You"} </span>
                  {state.transcript || (state.muted?"Microphone muted":"Speak when you’re ready.")}
                  {state.speaker!=="assistant"&&!state.muted&&<span className="transcript-caret" />}
                </p>
              ) : state.phase === "speaking" || (!busy && lastAssistant) ? (
                <p className="voice-reply">{lastAssistant?.text}</p>
              ) : (
                <p>
                  {state.messages.at(-1)?.text ||
                    "A little room to think out loud."}
                </p>
              )}
            </div>
            {results}
            {chat.sharedTab&&<div className="voice-sharing">
              <span title={chat.sharedTab.title}>Sharing · {chat.sharedTab.title}</span>
              <Button variant="quiet" onClick={chat.stopSharing}>Stop sharing</Button>
            </div>}
            <div className="voice-controls">
              <IconButton label={captions?"Hide captions":"Show captions"} aria-pressed={captions} onClick={toggleCaptions}><ClosedCaptioning size={20} /></IconButton>
              <IconButton
                autoFocus
                label={
                  state.muted ? "Unmute microphone" : "Mute microphone"
                }
                aria-pressed={state.muted}
                onClick={() => dispatch({ type: "mute" })}
              >
                {state.muted ? (
                  <MicrophoneSlash size={20} />
                ) : (
                  <Microphone size={20} />
                )}
              </IconButton>
              <span ref={setShareSlot} style={{display:"contents"}}/>
              {chat.live ? null : busy ? (
                <Button onClick={() => dispatch({ type: "stop" })}>
                  <Stop size={17} />
                  Stop reply
                </Button>
              ) : (
                <Button
                  disabled={state.muted || state.input === "voice"}
                  title={
                    state.muted
                      ? "Unmute to try another sample"
                      : "Play a sample voice turn"
                  }
                  onClick={() => dispatch({ type: "capture", input: "voice" })}
                >
                  <Waveform size={18} />
                  {state.input === "voice" ? "Listening…" : "Try a voice turn"}
                </Button>
              )}
              {onExpand&&<IconButton label="Show in the full window" onClick={onExpand}><ArrowsOutSimple size={19} /></IconButton>}
              {full?<IconButton label="End voice and return to typing" onClick={() => dispatch({ type: "voice", active: false })}><X size={19} /></IconButton>
                :<Button className="voice-end" aria-label="End voice and return to typing" onClick={() => dispatch({ type: "voice", active: false })}>End</Button>}
            </div>
            {chat.error && <p role="alert">{chat.error}</p>}
            {!chat.live && <p className="chat-footnote">Microphone and audio are off in this preview.</p>}
          </motion.div>
        )}
      </AnimatePresence>
      {thread}
    </div>
  );
}
