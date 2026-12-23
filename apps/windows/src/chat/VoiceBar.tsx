import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Microphone, MicrophoneSlash, PhoneDisconnect } from "@phosphor-icons/react";
import { callClock, voiceCaption } from "../../shared/chat.mjs";
import { LiveIcon, liveKind } from "../design/LiveIcon";
import { WaveMark } from "./ComposerDock";
import { LiveStopButtons, liveBarWords } from "./LiveControls";
import type { PreviewChat } from "./usePreviewChat";

/** A voice call away from its voice screen in the widget, in the composer's place (#2335): the composer is hidden for
 *  the call and comes back when it ends, so there is no typing from the bar. It shows the state with its live icon, the
 *  time, the last line said, Mute and End. The mark and the text open the voice screen. `compact` is the widget's mini
 *  bar, one row high. The desktop window keeps Chat's composer instead (`CallComposer`). */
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
  const stops = liveBarWords(chat);
  // A stop's answer replaces the last line said for the few seconds it stands.
  const small = stops.note ? <><span className="jv-sr">Jarvis: </span>{stops.note}</> : <>{line.speaker && <span className="jv-sr">{line.speaker === "assistant" ? "Jarvis: " : "You: "}</span>}{line.text}</>;
  // A dot while nothing is in progress (muted, waiting); the live icon of the state while it listens, thinks or speaks.
  const live = !state.muted && (busy || /listen|speak|connect|opening/i.test(shown));
  const info = <>
    <span className="jv-vbar__mark" aria-hidden="true"><WaveMark /></span>
    <span className="jv-vbar__text">
      <b id={id}>{live ? <LiveIcon kind={liveKind(shown)} size={14} /> : <i aria-hidden="true" />}
        <span className={/reconnect/i.test(shown) ? "is-caution" : undefined}>{shown}</span>
        {stops.running && <em className="jv-vbar__work">{stops.running}</em>}
        {voiceSince !== null && <time aria-hidden="true">{callClock(now - voiceSince)}</time>}</b>
      <small>{small}</small>
      {chat.liveControls && <span className="jv-sr" role="status">{stops.note}</span>}
    </span>
  </>;
  return <div className={"jv-float jv-vbar" + (compact ? " is-compact" : "")} role="group" aria-label="Voice call">
    {onOpen ? <button type="button" className="jv-vbar__open" aria-label="Open voice" aria-describedby={id} title="Open voice" onClick={onOpen}>{info}</button>
      : <div className="jv-vbar__open">{info}</div>}
    <button type="button" className="jv-vbar__btn" aria-pressed={state.muted} disabled={state.micWait && state.muted} aria-label={state.muted ? (state.micWait ? "Microphone waiting for Jarvis to take your message" : "Unmute microphone") : "Mute microphone"}
      title={state.muted ? (state.micWait ? "Microphone waiting for Jarvis to take your message" : "Unmute microphone") : "Mute microphone"} onClick={() => dispatch({ type: "mute" })}>
      {state.muted ? <MicrophoneSlash size={17} aria-hidden="true" /> : <Microphone size={17} aria-hidden="true" />}</button>
    <LiveStopButtons chat={chat} bar size={17} />
    <button type="button" className="jv-vbar__btn is-end" aria-label="End voice" title="End voice" onClick={onEnd}>
      <PhoneDisconnect size={17} aria-hidden="true" /><span aria-hidden="true">End</span></button>
  </div>;
}

/** The room a running call takes under a page, so it covers nothing. Ending the call from inside it gives the keyboard
 *  back to where it was before, or to the current page in the navigation. */
export function CallSlot({ composer, children }: { composer?: boolean; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null), before = useRef<HTMLElement | null>(null);
  // Runs before the slot leaves the page, while it still holds the focus. A voice screen that opens in the same step
  // (Open voice, Chat beside the page) focuses its own controls after this.
  useLayoutEffect(() => () => {
    const slot = root.current;
    if (!slot?.contains(document.activeElement)) return;
    const back = before.current?.isConnected && !slot.contains(before.current) ? before.current
      : document.querySelector<HTMLElement>('.jv-rail [aria-current="page"]');
    back?.focus({ preventScroll: true });
  }, []);
  return <div ref={root} className={"jv desktop-call" + (composer ? " is-composer" : "")} onFocus={event => {
    const from = event.relatedTarget;
    if (from instanceof HTMLElement && !event.currentTarget.contains(from)) before.current = from;
  }}>
    {children}
  </div>;
}

/** The widget's call bar under Notes and Tasks (see `desktopCallBar`). */
export function DesktopCallBar({ chat, onOpen }: { chat: PreviewChat; onOpen: () => void }) {
  return <CallSlot>
    <VoiceBar chat={chat} onOpen={onOpen} onEnd={() => chat.dispatch({ type: "voice", active: false })} />
  </CallSlot>;
}
