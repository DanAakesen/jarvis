// UI preview only. No provider, microphone, audio playback or external action.
import { replyUnavailableNotice } from "./voice-text-wire.mjs";
/** @typedef {{key: string, executor: "lookup" | "provider", tool: string, phase: "running" | "unknown", stoppable: boolean, note?: string, effect?: "stopped" | "not_stopped"}} LiveWorkRow */
/** @typedef {{source: "camera" | "screen", label: string, state: "running" | "stopped" | "revoked"}} LiveShareState */
export const sampleTranscript =
  "Help me make a little space for focused work today.";
export const initialChat = {
  messages: [],
  draft: "",
  phase: "idle",
  // What an active Voice call is doing, kept apart from the typed Chat turn in `phase`
  // so typing, Steer and Stop only ever target a real Chat turn.
  voicePhase: "idle",
  // Real Voice progress: how many tool steps the server reports running and how many it started.
  voiceWork: null,
  // Whether the live call takes typed messages (`ready`, `waiting` for the server's capability, `connecting`, `reconnecting`, `briefing`), and what
  // a typed message is doing (`sending`, or `unconfirmed` when its receipt never came).
  voiceText: null,
  voiceSend: null,
  // True while the call's first typed message is binding it: the microphone cannot be switched on until the answer.
  micWait: false,
  // Typed Voice messages the server saved but could not confirm a reply for, by canonical message id, with the host's reason: `timeout` or `ambiguous`. Session-local, never stored. On the
  // Realtime call both mean "saved, no reply will come" (the relay cancels that response and stores no linked row), and a new Voice call clears them. Only a press that came from the optional
  // Live call (`unavailableLive`) can be an uncertainty: its `ambiguous` says the answer's storage could not be confirmed, so a reply may exist, and it is kept across new calls until its
  // verified answer shows in the original conversation (`answers`, `replyNotice`) or the owner changes, never because of a new press, an edit, speech or the next message.
  unavailable: {},
  // The ids in `unavailable` that came from a Live call (`native-unavailable` with `live`). Session-local. Realtime ids never get the Live uncertainty, retention or answer lookup.
  unavailableLive: {},
  // The answers Live's exact lookup located for such a Live press (`native-answer`): its canonical message id -> the stored answer id and the conversation of both. Session-local. An id here is
  // only what to look for: nothing clears a notice until that exact row is in History.
  answers: {},
  // Optional Live only (shared/live-voice.mjs): `liveCall` is true while a Live call is running (the stop controls show only then), `liveWork` is the work this call announced, as lines (`running` or
  // `unknown` outcome, whether one stop may name it, the last stop asked of it) and `liveNote` the one note under the stop controls. All stay empty on every other call, and a line leaves only
  // on the host's own finish: a stop result is never a removal. `liveShare` is the Live call's continuous video (merged host `2b0cd93e3`), null when nothing is shared now: its source, the feed's label and
  // `running`, `stopped` (Dan stopped it: the capture ended on this PC and the call goes on) or `revoked` (the host withdrew consent: only a new call shares again). `liveVideo` is the sources Dan may still choose
  // mid-call (camera, screen): only a call whose host advertised `reserveVideo` (backend `0bd7fdf63`, main `515948461`) and negotiated the video has it; null on every other call, where nothing can be chosen after the offer.
  liveCall: false,
  liveWork: /** @type {LiveWorkRow[]} */ ([]),
  liveNote: /** @type {string|null} */ (null),
  liveShare: /** @type {LiveShareState|null} */ (null),
  liveVideo: /** @type {("camera"|"screen")[]|null} */ (null),
  request: 0,
  input: "typing",
  transcript: "",
  voice: false,
  speaker: "user",
  muted: false,
  dismissed: -1,
};
export const sampleConversation = {
  ...initialChat,
  messages: [
    {
      id: "sample-question",
      role: "user",
      text: "What needs my attention today?",
    },
    {
      id: "sample-answer",
      role: "assistant",
      historical: true,
      text: "Two things for today.\n\nReview the release notes first.\n\nBook the moving van by 16:00.",
    },
  ],
};
export const isBusy = (phase) =>
  ["thinking", "working", "speaking"].includes(phase);
export function latestReplyId(messages) {
  for(let i=messages.length-1;i>=0;i--){
    const m=messages[i];
    if(m.role==="assistant"&&!m.historical&&m.id!=="streaming")return m.id;
  }
  return null;
}
export function visibleReplyRows(state, widgetReplyIds) {
  const replies = state.messages
    .filter((message) => message.role === "assistant" && !message.historical && !state.dismissedReplyIds?.has(message.id) &&
      (!widgetReplyIds || message.id === "streaming" || widgetReplyIds.has(message.id)))
    .map((message) => ({ ...message, kind: "reply" }));
  if (
    replies.length === 0 &&
    ["thinking", "working", "stopped"].includes(state.phase)
  ) {
    // Keep the same row when its pending state becomes the completed reply.
    replies.push({
      id: `${state.request}-assistant`,
      kind: "status",
      text: "",
    });
  }
  return replies.slice(-3);
}
/** The line a minimised voice call shows in the composer's place: what is being said now, otherwise the last line of
 *  Jarvis's latest reply, otherwise a prompt to speak. Only the last line, because the bar has room for one. */
export function voiceCaption(state) {
  const reply = [...state.messages].reverse().find((m) => m.role === "assistant" && m.text);
  const said = state.transcript || (state.input === "voice" ? "" : reply?.text) || "";
  const line = said.split(/\n+/).map((part) => part.trim()).filter(Boolean).at(-1);
  if (line) return { text: line, speaker: state.transcript ? state.speaker : "assistant" };
  return { text: state.muted ? "Microphone muted" : "Speak when you’re ready.", speaker: null };
}
/** Whether a running call takes the slot under the page: Chat's composer in the desktop window, the call bar in the
 *  widget. Everywhere except where the call already has its voice screen: on Chat, and on a page with Chat beside it.
 *  One slot for the window; Home's own composer steps aside. */
export function desktopCallBar({ voice, page, beside }) {
  return !!voice && page !== "chat" && !beside;
}
/** How long a call has run, as 0:07, 12:40 or 1:02:05. */
export function callClock(ms) {
  const all = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(all / 3600), m = Math.floor(all / 60) % 60, s = all % 60;
  const two = (n) => String(n).padStart(2, "0");
  return h ? h + ":" + two(m) + ":" + two(s) : m + ":" + two(s);
}
export function previewReply(text, agenda) {
  if (agenda && /today|my (day|tasks)|needs my attention/i.test(text)) {
    if (!agenda.length) return "You have no open tasks due today.";
    const count = agenda.length;
    return `You have ${count} ${count === 1 ? "task" : "tasks"} for today.\n\n${agenda.join("\n")}`;
  }
  return /plan|focus|today|day/i.test(text)
    ? "Start with one thing that deserves your full attention. Give it a quiet block of time, and let the smaller things wait.\n\nWhat would you like that one thing to be?"
    : "Let’s give that some room. We can explore the idea, turn it into a clear next step, or simply talk it through.\n\nWhere would you like to start?";
}
/** The host's reason for a saved typed message whose answer could not be confirmed: the answer's storage failed, so a reply may exist. */
export const replyUncertain = "ambiguous";
export const replyUncertainNotice = "Message saved. We could not confirm its reply, and one may exist. Check this conversation.";
/** True when the saved press came from a Live call; the Realtime call never produces an uncertainty. */
const fromLive = (state, id) => Object.hasOwn(state.unavailableLive, id);
/**
 * The line to show under a saved typed Voice message, or null. A Realtime press (either reason) keeps the existing "no reply" text: that call's relay ended the turn for good. A Live press
 * whose reason is `ambiguous` is only uncertainty (never "no reply", never a suggestion to send again); a Live `timeout` keeps the existing text. Only for a Live press does the verified
 * answer supersede it: the exact lookup of THIS press located `answerMessageId` (`native-answer`: the stored root press of its original Voice conversation) AND that very row, a Jarvis
 * row of that same conversation, is in the conversation. `replyToTurnId`, adjacency, a row of another conversation, a missing row, edits and speech never do, and a located answer says
 * only that a reply is stored: never that the work ran or was heard.
 */
export function replyNotice(state, id) {
  if (!Object.hasOwn(state.unavailable, id)) return null;
  if (!fromLive(state, id)) return replyUnavailableNotice;
  const answer = Object.hasOwn(state.answers, id) ? state.answers[id] : undefined;
  if (answer && state.messages.some(m => m.role !== "user" && m.id === answer.answerMessageId && m.sessionId === answer.sessionId)) return null;
  return state.unavailable[id] === replyUncertain ? replyUncertainNotice : replyUnavailableNotice;
}
export function chatTransition(state, event) {
  switch (event.type) {
    case "native-reset": return {...initialChat,owner:event.owner??null};
    case "native-patch": return {...state,...event.patch};
    case "native-unavailable-clear": {
      // A new call clears every notice except a Live uncertainty, which stays until its own verified answer or the owner.
      const kept=Object.fromEntries(Object.entries(state.unavailable).filter(([id,reason])=>reason===replyUncertain&&fromLive(state,id)));
      if(Object.keys(kept).length===Object.keys(state.unavailable).length)return state;
      return {...state,unavailable:kept,unavailableLive:Object.fromEntries(Object.entries(state.unavailableLive).filter(([id])=>Object.hasOwn(kept,id)))};
    }
    case "native-unavailable": {
      if(Object.hasOwn(state.unavailable,event.messageId))return state;
      const next={...state,unavailable:{...state.unavailable,[event.messageId]:event.reason}};
      return event.live===true?{...next,unavailableLive:{...state.unavailableLive,[event.messageId]:true}}:next;
    }
    case "native-answer": {
      const {messageId,answerMessageId,sessionId}=event;
      // Only the ids of a Live press that is itself in doubt, once: the first located answer stands. A Realtime press has no lookup.
      if(![messageId,answerMessageId,sessionId].every(value=>typeof value==="string"&&value)||!Object.hasOwn(state.unavailable,messageId)||!fromLive(state,messageId)||Object.hasOwn(state.answers,messageId))return state;
      return {...state,answers:{...state.answers,[messageId]:{answerMessageId,sessionId}}};
    }
    case "native-history": {
      const compare=(a,b)=>Number(a.id==="streaming")-Number(b.id==="streaming")||a.at.localeCompare(b.at)||a.id.length-b.id.length||a.id.localeCompare(b.id);
      const known=new Set(state.messages.map(m=>m.id));
      const checkpoint=event.checkpoint === undefined ? state.messages.findLast(m=>m.id!=="streaming")?.id : event.checkpoint;
      let notify=false;
      const byId=new Map(event.messages.map(m=>{
        if(event.sync && m.role==="assistant" && !known.has(m.id) &&
          (!checkpoint || BigInt(m.id)>BigInt(checkpoint))){
          notify=true;
          return [m.id,{...m,historical:false}];
        }
        return [m.id,m];
      }));
      for(const m of state.messages) {
        const stored=byId.get(m.id);
        if(!stored){ byId.set(m.id,m); continue; }
        const merged={...m,...stored,historical:m.historical && stored.historical};
        // A replay from a server without receipt details can arrive after a richer page.
        if(m.toolCalls?.length && stored.toolCalls?.length){
          merged.toolCalls=stored.toolCalls.map(call=>{
            const prior=m.toolCalls.find(old=>old.id===call.id && old.tool===call.tool && old.outcome===call.outcome);
            if(!prior || prior.activityId && call.activityId && prior.activityId!==call.activityId)return call;
            return {...call,
              ...(prior.activityId && !call.activityId ? {activityId:prior.activityId} : {}),
              ...(prior.itemNames && !call.itemNames ? {itemNames:prior.itemNames} : {}),
              ...(prior.incomplete ? {incomplete:true} : {}),
              ...(prior.startedAt !== undefined && call.startedAt === undefined ? {startedAt:prior.startedAt} : {}),
              ...(prior.endedAt !== undefined && call.endedAt === undefined ? {endedAt:prior.endedAt} : {}),...(prior.outcomeUnknown===true?{outcomeUnknown:true}:{}),
              ...(prior.status && !call.status?{status:prior.status}:{})};
          });
        }
        byId.set(m.id,merged);
      }
      return {...state,request:state.request+(notify?1:0),messages:[...byId.values()].sort(compare)};
    }
    case "native-clear-partial": return {...state,messages:state.messages.filter(m=>m.id!=="streaming")};
    case "native-steer": {
      const message=event.message;
      return chatTransition(state,{type:"native-history",messages:[message],sync:false});
    }
    case "native-message": {
      const message=event.message;
      // Replay can arrive after history has already supplied later steers
      // or hydrated attachments and receipts on the same row.
      const clean=chatTransition(state,{type:"native-clear-partial"});
      const existing=state.messages.find(m=>m.id===message.id);
      const merged=chatTransition(clean,{type:"native-history",messages:[existing?{...message,historical:existing.historical}:message],sync:false});
      const fresh=message.role==="assistant"&&!existing;
      return {...merged,request:state.request+Number(fresh),...(event.continuing?{phase:"thinking"}:message.role==="user"?{phase:"thinking",request:state.request+1}:{phase:"idle"})};
    }
    case "native-delta": {
      const prior=state.messages.find(m=>m.id==="streaming");
      return {...state,messages:[...state.messages.filter(m=>m.id!=="streaming"),{id:"streaming",role:"assistant",at:event.at,text:(prior?.text??"")+event.text}]};
    }
    case "native-progress": {
      // The server can identify narration after its text has already streamed.
      const partial = state.messages.find(message => message.id === "streaming");
      const text = partial?.text.trimStart();
      const progress = event.text.trimStart();
      if (!progress || !text?.startsWith(progress)) return state;
      const remainder = text.slice(progress.length);
      const messages = remainder.trim()
        ? state.messages.map(message => message === partial ? { ...partial, text: remainder } : message)
        : state.messages.filter(message => message !== partial);
      return { ...state, messages };
    }
    case "draft":
      return { ...state, draft: String(event.text).slice(0, 4000) };
    case "send": {
      const text = (event.text ?? state.draft).trim().slice(0, 4000);
      if (!text || isBusy(state.phase)) return state;
      return {
        ...state,
        draft: state.voice && event.text !== undefined ? state.draft : "",
        input: "typing",
        transcript: "",
        phase: "thinking",
        request: state.request + 1,
        messages: [
          ...state.messages.slice(-38),
          { id: `${state.request + 1}-user`, role: "user", text, ...(event.attachments?.length?{attachments:event.attachments}:{}) },
        ],
      };
    }
    case "working":
      return event.request === state.request && state.phase === "thinking"
        ? { ...state, phase: "working" }
        : state;
    case "reply": {
      if (
        event.request !== state.request ||
        !["thinking", "working"].includes(state.phase)
      )
        return state;
      const last = [...state.messages]
        .reverse()
        .find((message) => message.role === "user");
      return {
        ...state,
        phase: state.voice ? "speaking" : "idle",
        messages: [
          ...state.messages,
          {
            id: `${state.request}-assistant`,
            role: "assistant",
            text: previewReply(last.text, event.agenda),
          },
        ],
      };
    }
    case "settle":
      return event.request === state.request && state.phase === "speaking"
        ? { ...state, phase: "idle" }
        : state;
    case "stop":
      return {
        ...state,
        phase: "stopped",
        request: state.request + 1,
        input: "typing",
        transcript: "",
      };
    case "retry": {
      const last = [...state.messages]
        .reverse()
        .find((message) => message.role === "user");
      if (!last || isBusy(state.phase)) return state;
      return { ...state, phase: "thinking", request: state.request + 1 };
    }
    case "capture":
      return isBusy(state.phase)
        ? state
        : { ...state, phase: "idle", input: event.input, transcript: "" };
    case "transcript":
      return state.input === "typing"
        ? state
        : { ...state, transcript: event.text };
    case "finish-dictation":
      return {
        ...state,
        input: "typing",
        transcript: "",
        draft: [state.draft, state.transcript]
          .filter(Boolean)
          .join(" ")
          .slice(0, 4000),
      };
    case "cancel-capture":
      return { ...state, input: "typing", transcript: "" };
    case "voice":
      return {
        ...state,
        voice: event.active,
        muted: false,
        input: "typing",
        transcript: "",
        phase: state.phase === "speaking" ? "idle" : state.phase,
      };
    case "mute":
      return { ...state, muted: !state.muted, input: "typing", transcript: "" };
    case "dismiss-reply":
      return event.request === undefined || event.request === state.request
        ? { ...state, dismissed: state.request, dismissedReplyIds: new Set(state.messages
            .filter(message => message.role === "assistant" && !message.historical && message.id !== "streaming")
            .map(message => message.id).concat(`${state.request}-assistant`)) }
        : state;
    default:
      return state;
  }
}
