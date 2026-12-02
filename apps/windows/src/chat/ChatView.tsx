import { MarkdownText } from "../ui/MarkdownText";
import { ChatResultSlot } from "./ChatResultSlot";
import { ToolActivity, placeTools, type ActivityMessage } from "./ToolActivity";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  backgroundMotion,
}: {
  chat: PreviewChat;
  reduced: boolean;
  full?: boolean;
  backgroundMotion: boolean;
}) {
  const { state, dispatch, busy } = chat;
  const results=useContext(ChatResultSlot);
  const placement=placeTools(state.messages,chat.tools,busy);
  const messages = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const lastAssistant = [...state.messages]
    .reverse()
    .find((message: { role: string }) => message.role === "assistant");
  const [follow,setFollow]=useState(true);
  const anchor=useRef<{row:Element;top:number}|null>(null);
  function earlier(){
    const row=messages.current?.querySelector(".chat-turn");
    if(row)anchor.current={row,top:row.getBoundingClientRect().top};
    setFollow(false);
    void chat.more?.();
  }
  useLayoutEffect(()=>{
    const element=messages.current;
    if(!element)return;
    const saved=anchor.current;
    if(saved && saved.row!==element.querySelector(".chat-turn")){
      element.scrollTop+=saved.row.getBoundingClientRect().top-saved.top;
      anchor.current=null;
    }else if(follow){
      element.scrollTop=element.scrollHeight;
    }
  },[state.messages,state.phase,state.voice,chat.tools,follow]);
  const latest=()=>{
    anchor.current=null;
    setFollow(true);
    if(messages.current)messages.current.scrollTop=messages.current.scrollHeight;
  };
  useEffect(() => {
    if (!state.voice && state.input === "typing")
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
      <ChatOrbStage activity={chat.orbState} voice={state.voice} busy={busy} still={reduced || !backgroundMotion} levels={chat.levels}/>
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
            <div className="voice-orb-space" aria-hidden="true"/>
            <Activity chat={chat} />
            <div
              className="voice-transcript"
              role="log"
              aria-label="Voice transcript"
              aria-live="polite"
            >
              {state.input === "voice" ? (
                <p>
                  {state.transcript || "A little room to think out loud."}
                  <span className="transcript-caret" />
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
                setFollow(el.scrollHeight-el.scrollTop-el.clientHeight<60);
              }}
              role="log"
              aria-label="Conversation"
              aria-live="polite"
              aria-relevant="additions"
            >
              {chat.more && <Button variant="quiet" onClick={earlier}>Earlier messages</Button>}
              {state.messages.length === 0 ? (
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
                state.messages.map(
                  (message: ActivityMessage) => (
                    <div className={"chat-turn turn-"+message.role} key={message.id}>
                    <motion.div
                      className={`chat-message is-${message.role}`}
                      key={message.id}
                      initial={{ opacity: 0, y: reduced ? 0 : 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: reduced ? 0 : 0.25 }}
                    >
                      <span className="sr-only">
                        {message.role === "user"
                          ? "You"
                          : chat.live ? "Jarvis" : "Jarvis, sample reply"}
                        :{" "}
                      </span>
                      {!!message.attachments?.length&&<div className="sent-files">{message.attachments.map(f=><span key={f.id}>{f.name} · {Math.ceil(f.size/1024)} KB</span>)}</div>}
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
