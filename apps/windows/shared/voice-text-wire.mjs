// The typed-text wire of a live Voice call (Windows scope only), kept in this one module so a contract change lands here and
// nowhere else. A typed message travels on the call's own authenticated socket, never as a separate Chat turn, and never
// touches the microphone. Contract pin: backend 9939d831f, additive `microphoneSuspended` from 28fea0668 (docs/ios/integration-contract.md, "Windows Voice typed input").
//
//   capability  server `{type:"jarvis.voice.input_text.ready", maxChars:4000, interruptResponse?:boolean, acceptsMicrophoneSuspended?:boolean}`,
//               sent once the provider and session are ready. `interruptResponse:true` says a typed message may cancel the reply
//               in progress (the same path as speaking over it); absent or false, a message sent while Jarvis answers is `busy`.
//               `acceptsMicrophoneSuspended:true` says this relay understands `microphoneSuspended` below; an older relay omits it
//               and answers the unknown key with an `invalid` receipt, so the key is never sent without it, and never across a reconnect.
//   client      `{type:"jarvis.voice.input_text", clientMessageId:<UUID>, text, windowsOrigin?, windowsTabGrant?, mailSelection?, microphoneSuspended?:true}`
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
//   unknown     A socket that drops before the receipt leaves the outcome unknown. The id and text are never sent again on
//               another connection; History decides what happened.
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
  && (event.acceptsMicrophoneSuspended === undefined || typeof event.acceptsMicrophoneSuspended === "boolean");
/** Interrupting is on only when the server says so with exactly `true`. */
export const interruptsResponse = event => event?.interruptResponse === true;
/** `microphoneSuspended` is understood only when the server says so with exactly `true`. */
export const acceptsSuspendedMicrophone = event => event?.acceptsMicrophoneSuspended === true;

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
  briefing: "A call about a Home message is voice only. Your message is still here.",
  pending: "Jarvis is still confirming your last message. Your message is still here.",
  invalid: "Enter a message of up to 4,000 characters to send in a call.",
  attachments: "Attachments cannot go into a call. Remove them or end the call to send them in Chat.",
  followup: "A Home follow-up cannot go into a call. Clear it or end the call to send it in Chat.",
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
