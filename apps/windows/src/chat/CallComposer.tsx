import { useEffect, useRef, useState } from "react";
import { ClosedCaptioning, Microphone, MicrophoneSlash, PhoneDisconnect, Waveform } from "@phosphor-icons/react";
import { callClock } from "../../shared/chat.mjs";
import { IconButton } from "../design/Buttons";
import { JarvisOrb } from "../orb/JarvisOrb";
import { setVoiceCaptions, useVoiceCaptions } from "../ui/device-preferences";
import { ChatComposer } from "./ChatComposer";
import { LiveStopButtons, liveBarWords } from "./LiveControls";
import { CallSlot } from "./VoiceBar";
import type { PreviewChat } from "./usePreviewChat";

// Chat's composer during a call: its row controls and the voice band above it. Chat draws them in Voice, and the shell
// draws the same composer under every other page. The call, draft, files and share live above it, so none is copied.

function VoiceElapsed({ since }: { since: number | null }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (since === null) return;
    const id = window.setInterval(() => tick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [since]);
  return since === null ? null : <time className="jv-ic-voice__time">{callClock(Math.max(0, now - since))}</time>;
}

export function CallControls({ chat }: { chat: PreviewChat }) {
  const { state, dispatch, busy } = chat;
  const captions = useVoiceCaptions();
  return <>
    <IconButton className="jv-ic-voice__btn" label={captions ? "Hide captions" : "Show captions"} aria-pressed={captions} onClick={() => setVoiceCaptions(!captions)}><ClosedCaptioning size={18} /></IconButton>
    <IconButton className="jv-ic-voice__btn" label={state.muted ? (state.micWait ? "Microphone waiting for Jarvis to take your message" : "Unmute microphone") : "Mute microphone"} disabled={state.micWait && state.muted} aria-pressed={state.muted} onClick={() => dispatch({ type: "mute" })}>
      {state.muted ? <MicrophoneSlash size={18} /> : <Microphone size={18} />}
    </IconButton>
    <LiveStopButtons chat={chat} className="jv-ic-voice__btn" size={18} />
    {!chat.live && !busy && <IconButton className="jv-ic-voice__btn" disabled={state.muted || state.input === "voice"} label={state.input === "voice" ? "Listening…" : "Play a sample voice turn"} onClick={() => dispatch({ type: "capture", input: "voice" })}><Waveform size={18} /></IconButton>}
    <IconButton className="jv-ic-voice__end" label="End voice and return to typing" onClick={() => dispatch({ type: "voice", active: false })}><PhoneDisconnect size={18} /></IconButton>
  </>;
}

export function CallBand({ chat, still, browser }: { chat: PreviewChat; still: boolean; browser?: boolean }) {
  const { state } = chat;
  const captions = useVoiceCaptions();
  const words = liveBarWords(chat);
  const caption = state.transcript || (state.muted ? "Microphone muted" : state.input === "voice" ? "Speak when you’re ready." : "");
  return <div className={"jv-ic-voice" + (browser ? " is-browser" : "")} data-muted={state.muted} role="region" aria-label="Voice">
    <div className="jv-ic-voice__orb"><JarvisOrb reduced={still} activity={chat.orbState} levels={chat.levels} /></div>
    <div className="jv-ic-voice__words">
      <div className="jv-ic-voice__state">
        <i className={"jv-ic-voice__dot" + (state.muted ? " is-muted" : "")} aria-hidden="true" />
        <span>{state.muted ? "Muted" : chat.status}</span>
        {words.running && <span>{words.running}</span>}
        <VoiceElapsed since={chat.voiceSince} />
        {!chat.live && <span className="jv-ic-voice__preview">Preview</span>}
      </div>
      <p className="jv-ic-voice__caption" aria-live="polite">{words.note ?? (captions ? caption : "")}</p>
    </div>
  </div>;
}

/** Chat's composer under a page that has no call of its own on screen (see `desktopCallBar`). The shell draws one for
 *  the whole window, so it stays in place while the owner moves between pages. */
export function CallComposer({ chat, reduced, backgroundMotion }: { chat: PreviewChat; reduced: boolean; backgroundMotion: boolean }) {
  const composer = useRef<HTMLTextAreaElement>(null);
  return <CallSlot composer>
    {/* A call is running, so the composer's row offers no Voice button and `onVoice` is never asked for. */}
    <ChatComposer chat={chat} reduced={reduced} full typeDuringCall yieldFocus composer={composer} onVoice={() => {}}
      inlineVoice={<CallControls chat={chat} />} voiceBand={<CallBand chat={chat} still={reduced || !backgroundMotion} />} />
  </CallSlot>;
}
