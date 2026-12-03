import { SentAttachment } from "./SentAttachment";
import {CopyAction} from "../ui/CopyAction";
import { MarkdownText } from "../ui/MarkdownText";
import { ChatResultSlot } from "./ChatResultSlot";
import {VoiceSharing} from "./useVisualFeed";
import { ToolActivity, placeTools, type ActivityMessage } from "./ToolActivity";
import { lazy, Suspense, useContext, useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUp, ArrowDown,
  Microphone,
  MicrophoneSlash,
  Waveform,
  Stop,
  X,
  ArrowCounterClockwise,
} from "@phosphor-icons/react";
import { ChatOrbStage } from "../orb/ChatOrbStage";
import type { PreviewChat } from "./usePreviewChat";
import { ChatComposer } from "./ChatComposer";
import { Button, IconButton } from "../ui/Controls";
import type { GeneratedView } from "@jarvis/contracts";
const InlineResults=lazy(()=>import("./InlineResults"));

export function Activity({ chat }: { chat: PreviewChat }) {
  return (
    <span
      className={`chat-activity ${chat.busy ? "is-busy" : ""}`}
      role="status"
    >
      <span className="activity-mark" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className={chat.busy ? "state-shimmer" : ""}>{chat.status}</span>
    </span>
  );
}
export function ChatView({
  chat,
  reduced,
  full = false,
  backgroundMotion, openResult, onNote, account, replyTarget, clearTarget, openReminder,
}: {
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
  const desktopReady=useDeferredValue(true,false);
  const ready=desktopReady;
  const [ambient,setAmbient]=useState(!!full||reduced);
  useEffect(()=>{
    if (ambient || full || reduced) return;
    const timer=window.setTimeout(()=>setAmbient(true),240);
    return ()=>clearTimeout(timer);
  },[ambient,full,reduced]);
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
  const [follow,setFollow]=useState(true);
  const anchor=useRef<{row:Element;top:number}|null>(null);
  // Only mount the recent tail on open. Keep its first ID stable while
  // reading so incoming turns cannot push the reader out of the window.
  const [firstId,setFirstId]=useState<string|null>(null);
  const indexOf=(id:string|null|undefined)=>id?state.messages.findIndex((m:ActivityMessage)=>m.id===id):-1;
  const first=indexOf(firstId), target=indexOf(replyTarget);
  const start=full||firstId==="all"?0:Math.max(0,Math.min(
    first>=0?first:state.messages.length-(ambient||full||reduced?8:2),target>=0?target-2:Infinity));
  function earlier(){
    const row=messages.current?.querySelector(".chat-turn");
    if(row)anchor.current={row,top:row.getBoundingClientRect().top};
    setFollow(false);
    if(start>0)setFirstId(state.messages[Math.max(0,start-10)].id);
    else {setFirstId("all");void chat.more?.();}
  }
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element)return;
    const saved=anchor.current;
    if(saved && saved.row!==element.querySelector(".chat-turn")){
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
    if(!reduced)row.animate([{opacity:0.5},{opacity:1}],{duration:350});
    clearTarget(null);
  },[replyTarget,state.messages,state.voice,clearTarget,reduced,ready]);
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element||!follow||state.voice||replyTarget)return;
    let frame=0;
    const resize=new ResizeObserver(()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{element.scrollTop=Number.MAX_SAFE_INTEGER;});});
    resize.observe(element);
    const newest=element.querySelectorAll(".chat-turn");
    if(newest.length)resize.observe(newest[newest.length-1]);
    return ()=>{cancelAnimationFrame(frame);resize.disconnect();};
  },[follow,state.voice,replyTarget,state.messages.at(-1)?.id,ready]);
  const latest=()=>{
    anchor.current=null;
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
  return (
    <div
      className={`chat-view ${full ? "chat-view-full" : ""}`}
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
      {((ready&&(ambient||full||reduced))||state.voice)&&<ChatOrbStage activity={chat.orbState} voice={state.voice} busy={busy} still={reduced || !backgroundMotion} levels={chat.levels}/>}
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
            {chat.live&&<VoiceSharing/>}
            <div className="voice-orb-space" aria-hidden="true"/>
            <Activity chat={chat} />
            <div
              ref={transcript}
              onScroll={e=>{
                const view=e.currentTarget;
                followVoice.current=view.scrollHeight-view.scrollTop-view.clientHeight<36;
              }}
              className="voice-transcript"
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
              <IconButton
                label="End voice and return to typing"
                onClick={() => dispatch({ type: "voice", active: false })}
              >
                <X size={19} />
              </IconButton>
            </div>
            {chat.error && <p role="alert">{chat.error}</p>}
            {!chat.live && <p className="chat-footnote">Microphone and audio are off in this preview.</p>}
          </motion.div>
        )}
      </AnimatePresence>
      <div className="chat-typing" inert={state.voice} aria-hidden={state.voice}>
            <div
              className="chat-messages"
              ref={messages}
              onScroll={event=>{
                const el=event.currentTarget;
                if(!el.hasAttribute("data-scrolling"))el.setAttribute("data-scrolling","");
                clearTimeout(scrollFade.current);
                scrollFade.current=window.setTimeout(()=>el.removeAttribute("data-scrolling"),650);
                const bottom=el.scrollHeight-el.scrollTop-el.clientHeight<60;
                if(!full&&!bottom&&!firstId)setFirstId(state.messages[start]?.id??null);
                setFollow(bottom);
                if(!bottom&&el.scrollTop<90&&(start>0||chat.more)&&!anchor.current)earlier();
              }}
              role="log"
              aria-label="Conversation"
              aria-live="polite"
              aria-relevant="additions"
            >
              {ready&&(start>0||chat.more) && <Button variant="quiet" onClick={earlier}>Earlier messages</Button>}
              {!ready?null:state.messages.length === 0 ? (
                <div className="chat-welcome">
                  <h2>What’s on your mind?</h2>
                  <p>
                    A thought, a plan, a little clarity.
                    <br />
                    Start wherever you are.
                  </p>
                  <div className="chat-prompts">
                    {["Help me plan my day", "Talk an idea through"].map(
                      (text) => (
                        <Button
                          key={text}
                          onClick={() => {
                            dispatch({ type: "draft", text });
                            composer.current?.focus();
                          }}
                        >
                          {text}
                          <ArrowUp size={14} />
                        </Button>
                      ),
                    )}
                  </div>
                </div>
              ) : (
                state.messages.slice(start).map(
                  (message: ActivityMessage) => (
                    <div className={"chat-turn turn-"+message.role} tabIndex={-1} data-message={message.id} key={message.id}>
                    <motion.div
                      className={`chat-message is-${message.role}`}
                      key={message.id}
                      initial={message.historical?false:{ opacity: 0, y: reduced ? 0 : 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: reduced ? 0 : 0.25 }}
                    >
                      <span className="sr-only">
                        {message.role === "user"
                          ? "You"
                          : chat.live ? "Jarvis" : "Jarvis, sample reply"}
                        :{" "}
                      </span>
                      {message.role==="assistant"&&!!message.text&&<CopyAction label="reply" value={()=>message.text}/>}
                      {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><SentAttachment file={f} key={f.id}/>)}</div>}
                      {message.historical && !chat.live ? (
                        <>
                          <strong>{message.text.split("\n\n")[0]}</strong>
                          <p>
                            {message.text.split("\n\n").slice(1).join("\n")}
                          </p>
                        </>
                      ) : (
                        message.role==="assistant"?<MarkdownText source={message.text}/>:<p>{message.text}</p>
                      )}
                    </motion.div>
                      {message.reminderItemId && <Button variant="quiet" onClick={()=>openReminder(message.reminderItemId!)}>View reminder</Button>}
                      {Array.isArray(message.blocks)&&message.blocks.length>0&&<Suspense fallback={null}><InlineResults blocks={message.blocks} open={openResult} onNote={onNote} account={account}/></Suspense>}
                      {placement.has(message.id)&&<ToolActivity group={placement.get(message.id)!}/>}
                    </div>
                  ),
                )
              )}
              {results}
              {busy && (
                <div className="chat-progress">
                  <Activity chat={chat} />
                </div>
              )}
              {state.phase === "stopped" && (
                <div className="chat-stopped">
                  <span>Reply stopped.</span>
                  <Button
                    variant="quiet"
                    onClick={() => dispatch({ type: "retry" })}
                  >
                    <ArrowCounterClockwise size={15} />
                    Try again
                  </Button>
                </div>
              )}
            </div>
            {!follow&&<IconButton className="chat-jump" label="Jump to latest message" onClick={latest}><ArrowDown size={18}/></IconButton>}
            <ChatComposer
              onSend={latest}
              chat={chat}
              reduced={reduced}
              full={full}
              composer={composer}
              onVoice={startVoice}
            />
      </div>
    </div>
  );
}
