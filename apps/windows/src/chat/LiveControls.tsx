import { Stop } from "@phosphor-icons/react";
import { liveStopMessages, liveWorkWords } from "../../shared/live-voice.mjs";
import type { LiveWorkRow } from "../../shared/chat.mjs";
import { IconButton } from "../design/Buttons";
import type { PreviewChat } from "./usePreviewChat";

/* The optional Live trial's controls and the work they act on. Everything here is drawn from `chat.liveControls` and `chat.state.liveWork`, which exist only for a running
   Live call (shared/live-voice.mjs): on Realtime, in a packaged build and with no call, none of it renders. The words say what was asked or what Jarvis said, never that
   work or movement stopped, and a line leaves the list only when Jarvis says it finished. */

/** Why the stops cannot be sent right now, or "" when they can. They stay available while Jarvis is working or talking: a stop with nothing to stop is answered "nothing running". */
const whyOff = (voiceText: string | null) => (voiceText === "connecting" ? "connecting to Jarvis" : voiceText === "reconnecting" ? "reconnecting to Jarvis" : "");

const rowsOf = (chat: PreviewChat): LiveWorkRow[] => chat.state.liveWork;
/** The calls this list shows, so another list can leave them to it. */
export const liveWorkKeys = (chat: PreviewChat) => new Set(rowsOf(chat).map(row => row.key));

const runningCount = (chat: PreviewChat) => rowsOf(chat).filter(row => row.phase === "running").length;

/** Stop all work beside the microphone's Mute. `bar` draws it as the call bar's round button, otherwise as the voice screen's icon button. The microphone is the only mute: there is no
    speaker control, Jarvis's voice plays on and typing is never held. The press asks the host to stop work and stays available whatever the call is doing, except while it connects or reconnects. */
export function LiveStopButtons({ chat, bar, size = 20, className }: { chat: PreviewChat; bar?: boolean; size?: number; className?: string }) {
  const controls = chat.liveControls;
  if (!controls) return null;
  const off = whyOff(chat.state.voiceText);
  const running = runningCount(chat);
  const work = off ? `Stop all work is unavailable while ${off}` : running > 0 ? `Stop all work, ${running} running` : "Stop all work";
  const press = (send: () => Promise<unknown>) => () => { void send(); };
  if (bar) {
    return <button type="button" className="jv-vbar__btn" disabled={!!off} aria-label={work} title={work} onClick={press(controls.stopAll)}><Stop size={size} aria-hidden="true" /></button>;
  }
  return <IconButton className={className} label={work} disabled={!!off} onClick={press(controls.stopAll)}><Stop size={size} /></IconButton>;
}

/** What the call bar adds under its state: the running count, and the one note while it lasts. */
export function liveBarWords(chat: PreviewChat) {
  if (!chat.liveControls) return { running: null as string | null, note: null as string | null };
  const running = runningCount(chat);
  return { running: running > 0 ? `${running} running` : null, note: chat.state.liveNote };
}

/** The call's continuous video, as the controller reports it (shared/live-voice.mjs): sharing now with its one Stop, stopped by Dan (the call goes on), or ended by Jarvis (only a new Live call shares again).
    On a call whose host reserved video (`liveVideo`) Dan may choose camera or screen while it is not shared; on any other call only the same source resumes. */
function LiveVideo({ chat, full }: { chat: PreviewChat; full: boolean }) {
  const controls = chat.liveControls;
  const share = chat.state.liveShare;
  const choices = chat.state.liveVideo as ("camera" | "screen")[] | null;
  if (!controls) return null;
  // The widget's call view has no composer, so the choice is made after expanding; the call carries on.
  const where = full ? "" : " in the full window";
  const choose = choices && choices.length > 0 ? "Choose " + choices.join(" or ") + where : null;
  if (!share) {
    return choose ? <ul className="jv-livework__list" aria-label="Live video">
      <li className="jv-livework__row" data-phase="off">
        <span className="jv-livework__tool jv-trunc">Video</span>
        <span className="jv-livework__state">Not shared</span>
        <span className="jv-livework__kind">{choose}</span>
      </li>
    </ul> : null;
  }
  const what = share.source === "camera" ? "camera" : "screen";
  return <ul className="jv-livework__list" aria-label="Live video">
    <li className="jv-livework__row" data-phase={share.state}>
      <span className="jv-livework__tool jv-trunc" title={share.label}>{"Video · " + share.label}</span>
      <span className="jv-livework__state">{share.state === "running" ? "Sharing " + what : share.state === "stopped" ? "Stopped" : "Ended by Jarvis"}</span>
      {share.state === "stopped" && <span className="jv-livework__kind">{choose ? choose + " to share again" : "Choose the same source" + where + " to resume"}</span>}
      {share.state === "running" && <IconButton className="jv-livework__stop" label="Stop video" onClick={() => { void controls.stopVideo(); }}><Stop size={14} /></IconButton>}
    </li>
  </ul>;
}

/** The work the call announced, one line each with its own Stop, and the note about the last stop asked. The note's region is always present so a change is announced. */
export function LiveWork({ chat, full = true }: { chat: PreviewChat; full?: boolean }) {
  const controls = chat.liveControls;
  if (!controls) return null;
  const { liveNote: note, voiceText } = chat.state;
  const rows = rowsOf(chat);
  const off = whyOff(voiceText);
  return <div className="jv-livework">
    <LiveVideo chat={chat} full={full} />
    {rows.length > 0 && <ul className="jv-livework__list" aria-label="Work Jarvis is running">
      {rows.map(row => {
        const name = row.tool || "work";
        const why = off ? `Stop ${name} is unavailable while ${off}` : !row.stoppable ? `Stop ${name} is unavailable: another item shares its name. Use Stop all work.` : `Stop ${name}`;
        return <li key={row.key} className="jv-livework__row" data-phase={row.phase} data-syn-line={row.phase === "running" ? "live:" + row.key : undefined}>
          <span className="jv-livework__tool jv-mono jv-trunc" title={name}>{name}</span>
          <span className="jv-livework__kind">{row.executor === "lookup" ? "Lookup" : "Work"}</span>
          <span className={"jv-livework__state" + (row.phase === "unknown" ? " is-unknown" : "")} title={row.phase === "unknown" ? "Jarvis no longer lists this lookup as running. Whether it finished is not known." : undefined}>{liveWorkWords[row.phase]}</span>
          {row.note && <span className="jv-livework__state">{liveWorkWords[row.note as keyof typeof liveWorkWords]}</span>}
          {row.effect && <span className="jv-livework__state">{row.effect === "stopped" ? liveStopMessages.device.stopped : liveStopMessages.device.not_stopped}</span>}
          {row.phase === "running" && <IconButton className="jv-livework__stop" label={why} disabled={!row.stoppable || !!off} onClick={() => { void controls.stopOne(row.key); }}><Stop size={14} /></IconButton>}
        </li>;
      })}
    </ul>}
    <p className="jv-livework__note" role="status">{note}</p>
  </div>;
}
