// UI preview only. No provider, microphone, audio playback or external action.
export const sampleTranscript =
  "Help me make a little space for focused work today.";
export const initialChat = {
  messages: [],
  draft: "",
  phase: "idle",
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
export function chatTransition(state, event) {
  switch (event.type) {
    case "native-reset": return {...initialChat,owner:event.owner??null};
    case "native-patch": return {...state,...event.patch};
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
      for(const m of state.messages) { const stored=byId.get(m.id); byId.set(m.id,stored ? {...m,...stored,historical:m.historical && stored.historical} : m); }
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
