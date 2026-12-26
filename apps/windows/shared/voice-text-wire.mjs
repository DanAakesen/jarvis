// The typed-text wire of a live Voice call (Windows scope only), kept in this one module so a contract change lands here and
// nowhere else. A typed message travels on the call's own authenticated socket, never as a separate Chat turn, and never
// touches the microphone. Contract pin: backend 9939d831f, additive `microphoneSuspended` from 28fea0668 (docs/ios/integration-contract.md, "Windows Voice typed input").
//
//   capability  server `{type:"jarvis.voice.input_text.ready", maxChars:4000, interruptResponse?:boolean, acceptsMicrophoneSuspended?:boolean, acceptsVisualFrame?:boolean}`,
//               sent once the provider and session are ready. `interruptResponse:true` says a typed message may cancel the reply
//               in progress (the same path as speaking over it); absent or false, a message sent while Jarvis answers is `busy`.
//               `acceptsMicrophoneSuspended:true` says this relay understands `microphoneSuspended` below; an older relay omits it
//               and answers the unknown key with an `invalid` receipt, so the key is never sent without it, and never across a reconnect.
//               `acceptsVisualFrame:true` says a typed message of this call may carry `visual` below; without it the message is text alone.
//   view        Live only, while the call is sharing: one JPEG of the already shared track is sampled on Send and uploaded with
//               `POST /screen/frames {sessionId:<jarvisSessionId>, frame:<base64>, turnId:<clientMessageId>, mode:"handle",
//               liveShareId}`, the shareId of the running share's `jarvis.live.share.bound` (live-transport.mjs). It answers
//               `{frameId, capturedAt, turnId}` with a 32-character frameId, or 409 `share_ended`. The message then carries
//               `visual:{source, turnId, frameId, capturedAt}`, exactly those four keys. A retry repeats the same block and uploads
//               nothing. A frame that cannot be uploaded, or whose share or call changed since it was sampled, sends nothing at all,
//               and the typed words stay in the box. `429 {code:"frame_rate_limited", retryAfterMs}` alone is waited out (up to 5 s)
//               and the identical upload made once more, if Dan is still where he pressed Send; `daily_limit`, `budget_exhausted` and
//               a lost answer never are.
//   client      `{type:"jarvis.voice.input_text", clientMessageId:<UUID>, text, windowsOrigin?, windowsTabGrant?, mailSelection?, microphoneSuspended?:true, visual?}`
//               Up to 4000 UTF-16 units, not blank; the server trims the outer whitespace. The origin, grant and Mail selection
//               only on the frame that binds the call (the first frame of any kind), with the same meaning as on the first audio.
//               After a typed binding the first audio carries only `timingVersion`: a grant or selection there closes the call.
//               `microphoneSuspended:true` is read per frame and remembered nowhere: only while capture is suspended right now
//               (a live track the OS or source paused, manual mute off). Anything else omits it; it never means a manual mute.
//   server      `{type:"jarvis.voice.input_text.receipt", clientMessageId, status:"accepted", messageId}` once the turn is
//               stored (`messageId` is the Chat message id History returns), or `status:"rejected", reason` with nothing changed:
//               `invalid` | `not_ready` | `busy` | `unavailable` | `conflict`.
//   ordering    No `input_transcript` for a typed turn. The receipt can follow the first events of the reply, because the new
//               reply is queued while the cancelled one ends. A `conflict` after an accepted receipt is ignored.
//   dedup       Per connection. The same id and text after an accepted receipt replays it. The same id with other text while
//               the first is unanswered closes the call (1008), so this client never sends that.
//   unknown     A socket that drops before the receipt leaves the outcome unknown and History decides what happened. Realtime never sends that id
//               and text on another connection. Live repeats the same id, text and `visual` on Dan's next Send, also after a reconnect; there only
//               `accepted` answers it, because a stored press conflicts in the new conversation and `busy`/`not_ready` come before the id is looked up.
//   unanswered  server `{type:"jarvis.voice.reply.unavailable", messageId, reason:"timeout"|"ambiguous"}`: additive, once per
//               accepted typed message, after its accepted receipt, when the server finally gives up on a reply (never on an
//               interruption, rejection, interim retry, completed reply or unconfirmed disconnect). `messageId` is the
//               canonical id of the accepted receipt. The message is saved; nothing was answered and nothing is resent.

export const inputTextReadyType = "jarvis.voice.input_text.ready";
export const inputTextType = "jarvis.voice.input_text";
export const receiptType = "jarvis.voice.input_text.receipt";
/** Sent to the renderer when a receipt arrives after its message was already reported unconfirmed. */
export const lateReceiptType = "jarvis.voice.input_text.late";
/** Sent to the renderer while the call's first typed message is binding it: the microphone must wait for the answer. */
export const gateType = "jarvis.voice.input_gate";
export const maxText = 4000;
export const receiptWaitMs = 12000;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const validClientMessageId = value => typeof value === "string" && uuid.test(value);
export const validText = value => typeof value === "string" && value.trim().length > 0 && value.length <= maxText && !loneSurrogate.test(value);
export const validReady = event => event?.type === inputTextReadyType && event.maxChars === maxText
  && (event.interruptResponse === undefined || typeof event.interruptResponse === "boolean")
  && (event.acceptsMicrophoneSuspended === undefined || typeof event.acceptsMicrophoneSuspended === "boolean")
  && (event.acceptsVisualFrame === undefined || typeof event.acceptsVisualFrame === "boolean");
/** Interrupting is on only when the server says so with exactly `true`. */
export const interruptsResponse = event => event?.interruptResponse === true;
/** `microphoneSuspended` is understood only when the server says so with exactly `true`. */
export const acceptsSuspendedMicrophone = event => event?.acceptsMicrophoneSuspended === true;
/** `visual` is understood only when the server says so with exactly `true`. */
export const acceptsVisualFrames = event => event?.acceptsVisualFrame === true;

const jpeg = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/;
// The host's cap on the decoded JPEG (MAX_SCREEN_FRAME_BYTES, apps/backend/src/vision/screen.ts).
const maxFrameBytes = 1_000_000;
const decodedBytes = base64 => Math.floor(base64.length * 3 / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
export const validView = view => (view?.source === "camera" || view?.source === "screen")
  && typeof view.frame === "string" && decodedBytes(view.frame) <= maxFrameBytes && jpeg.test(view.frame);
/** The message's `visual` block from the server's answer to the frame upload, or null when that answer is not for this message. */
export function visualRef(source, turnId, answer) {
  return answer?.turnId === turnId && typeof answer.frameId === "string" && /^[A-Za-z0-9_-]{32}$/.test(answer.frameId)
    && typeof answer.capturedAt === "string" && Number.isFinite(Date.parse(answer.capturedAt))
    ? { source, turnId, frameId: answer.frameId, capturedAt: answer.capturedAt } : null;
}
export const withView = (frame, visual) => (visual ? { ...frame, visual } : frame);

/** @returns {object|null} the frame, or null when the id or text is not one the server would take */
export function inputTextFrame(clientMessageId, text, binding, mailSelection, microphoneSuspended) {
  if (!validClientMessageId(clientMessageId) || !validText(text)) return null;
  return {
    type: inputTextType, clientMessageId, text,
    ...(binding ? { windowsOrigin: binding.origin, ...(binding.grant ? { windowsTabGrant: binding.grant } : {}) } : {}),
    ...(binding && mailSelection ? { mailSelection } : {}),
    ...(microphoneSuspended === true ? { microphoneSuspended: true } : {}),
  };
}

export const reasons = Object.freeze({
  busy: "Jarvis is still answering or working. Your message is still here. Send it when Jarvis is done.",
  not_ready: "Voice is not ready for a typed message yet. Your message is still here.",
  unavailable: "This call cannot take typed messages. Your message is still here.",
  conflict: "That message was already sent as something else. Edit it and send it again.",
  invalid: "Jarvis could not use that message. Your message is still here.",
});
export const rejectionText = reason => reasons[reason] ?? reasons.invalid;

export const replyUnavailableType = "jarvis.voice.reply.unavailable";
export const replyUnavailableNotice = "Message saved. No reply received.";
const unavailableReasons = new Set(["timeout", "ambiguous"]);
/** The server's "saved but never answered" event, or null when it is not exactly one. Extra fields are dropped. */
export function validReplyUnavailable(event) {
  if (!event || event.type !== replyUnavailableType || !unavailableReasons.has(event.reason)) return null;
  const id = event.messageId;
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? { type: replyUnavailableType, messageId: id, reason: event.reason } : null;
}

export const refusals = Object.freeze({
  idle: "Start Voice before sending a message to it.",
  connecting: "Voice is still connecting. Your message is still here.",
  reconnecting: "Voice is reconnecting. Your message is still here.",
  waiting: "Voice is not ready for a typed message yet. Your message is still here.",
  briefing: "Start by asking about the Home message aloud. Your draft stays here.",
  pending: "Jarvis is still confirming your last message. Your message is still here.",
  invalid: "Enter a message of up to 4,000 characters to send in a call.",
  view: "View not included. Your message is still here. Send again, or stop sharing to send it without the view.",
  moved: "You changed page while sending, so nothing was sent. Your message is still here. Send again.",
  movedRetry: "You're on a different page from when you first sent this. Go back to it and send again, or check History.",
  attachments: "Attachments cannot go into a call. Remove them or end the call to send them in Chat.",
  followup: "A Home follow-up cannot go into a call. Clear it or end the call to send it in Chat.",
  mail: "Voice has not received the selected email yet. Your message is still here. Send again.",
  mailRetryOther: "You first sent this with another email selected. Go back to it and send again, or check History.",
  mailRetryNone: "You first sent this with no email selected. Leave Mail and send again, or check History.",
  mailRetryChanged: "That email changed since you first sent this. Check History, then edit your message to send it again.",
  changed: "The signed-in account changed. Your message was not sent.",
  unknown: "Jarvis may already have that message, because the call dropped before it confirmed. Check the conversation, then send it as a new message if it is not there.",
});
export const unconfirmedNotice = "Jarvis did not confirm your message. Check the conversation before you send it again; it will not be sent twice by itself.";
export const gateNotice = "The microphone starts once Jarvis has taken your first typed message.";
export const gateDropped = "Jarvis was taking your typed message and did not hear the last few words. Say that again.";

const reasonSet = new Set(Object.keys(reasons));
/** A receipt from the server, or null when it is not exactly one. Nothing is repaired. */
export function validReceipt(event) {
  if (!event || event.type !== receiptType || !validClientMessageId(event.clientMessageId)) return null;
  if (event.status === "accepted") return typeof event.messageId === "string" && event.messageId.length > 0 && event.messageId.length <= 200 && event.reason === undefined
    ? { clientMessageId: event.clientMessageId, status: "accepted", messageId: event.messageId } : null;
  if (event.status === "rejected") return reasonSet.has(event.reason) && event.messageId === undefined
    ? { clientMessageId: event.clientMessageId, status: "rejected", reason: event.reason } : null;
  return null;
}
