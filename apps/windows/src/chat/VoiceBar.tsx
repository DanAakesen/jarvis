import { useEffect, useId, useState } from "react";
import { Microphone, MicrophoneSlash, PhoneDisconnect } from "@phosphor-icons/react";
import { callClock, voiceCaption } from "../../shared/chat.mjs";
import { LiveIcon, liveKind } from "../design/LiveIcon";
import { WaveMark } from "./ComposerDock";
import type { PreviewChat } from "./usePreviewChat";

/** A voice call away from its voice screen, in the composer's place (#2335): the composer is hidden for the call and
 *  comes back when it ends, so the two are never shown together and there is no typing during a call. The bar shows the
 *  state with its live icon, the time, the last line said, Mute and End. The mark and the text open the voice screen.
 *  `compact` is the widget's mini bar, one row high. */
export function VoiceBar({ chat, compact, onOpen, onEnd }: { chat: PreviewChat; compact?: boolean; onOpen?: () => void; onEnd: () => void }) {
  const { state, dispatch, busy, status, voiceSince } = chat;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const id = useId();
  const line = voiceCaption(state);
  const shown = state.muted ? "Microphone muted" : status;
  // A dot while nothing is in progress (muted, waiting); the live icon of the state while it listens, thinks or speaks.
  const live = !state.muted && (busy || /listen|speak|connect|opening/i.test(shown));
  const info = <>
    <span className="jv-vbar__mark" aria-hidden="true"><WaveMark /></span>
    <span className="jv-vbar__text">
      <b id={id}>{live ? <LiveIcon kind={liveKind(shown)} size={14} /> : <i aria-hidden="true" />}
        <span className={/reconnect/i.test(shown) ? "is-caution" : undefined}>{shown}</span>
        {voiceSince !== null && <time aria-hidden="true">{callClock(now - voiceSince)}</time>}</b>
      <small>{line.speaker && <span className="jv-sr">{line.speaker === "assistant" ? "Jarvis: " : "You: "}</span>}{line.text}</small>
    </span>
  </>;
  return <div className={"jv-float jv-vbar" + (compact ? " is-compact" : "")} role="group" aria-label="Voice call">
    {onOpen ? <button type="button" className="jv-vbar__open" aria-label="Open voice" aria-describedby={id} title="Open voice" onClick={onOpen}>{info}</button>
      : <div className="jv-vbar__open">{info}</div>}
    <button type="button" className="jv-vbar__btn" aria-pressed={state.muted} aria-label={state.muted ? "Unmute microphone" : "Mute microphone"}
      title={state.muted ? "Unmute microphone" : "Mute microphone"} onClick={() => dispatch({ type: "mute" })}>
      {state.muted ? <MicrophoneSlash size={17} aria-hidden="true" /> : <Microphone size={17} aria-hidden="true" />}</button>
    <button type="button" className="jv-vbar__btn is-end" aria-label="End voice" title="End voice" onClick={onEnd}>
      <PhoneDisconnect size={17} aria-hidden="true" /><span aria-hidden="true">End</span></button>
  </div>;
}
