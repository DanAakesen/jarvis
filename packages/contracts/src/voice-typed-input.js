import { z } from 'zod';
import { mailSelectionSchema } from './mail.js';

export const voiceInputTextMaxChars = 4000;
export const voiceInputTextRejectionReasons = Object.freeze(['invalid', 'not_ready', 'busy', 'unavailable', 'conflict']);

export const voiceInputTextReadySchema = z.strictObject({
  type: z.literal('jarvis.voice.input_text.ready'),
  maxChars: z.literal(voiceInputTextMaxChars),
  interruptResponse: z.boolean().optional(),
  // The relay reads `microphoneSuspended` on a typed frame; a client sends it only after this is advertised.
  acceptsMicrophoneSuspended: z.boolean().optional(),
  // A typed frame may name the picture of the running camera or screen share taken at Send. Absent means `visual` is refused.
  acceptsVisualFrame: z.literal(true).optional(),
});
// A `POST /screen/frames` handle, uploaded with `turnId` set to this message's `clientMessageId` and echoed here unchanged.
export const voiceInputVisualSchema = z.strictObject({
  source: z.enum(['camera', 'screen']),
  turnId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  frameId: z.string().regex(/^[A-Za-z0-9_-]{32}$/u),
  capturedAt: z.iso.datetime({ offset: true }).max(40),
});
export const voiceInputTextSchema = z.strictObject({
  type: z.literal('jarvis.voice.input_text'),
  clientMessageId: z.uuid(),
  text: z.string().max(voiceInputTextMaxChars).refine(value => value.trim().length > 0),
  // Capture is paused right now (Maps speech, a system interruption), not muted; waives the live-speech busy for this Send only.
  microphoneSuspended: z.boolean().optional(),
  windowsOrigin: z.looseObject({}).optional(),
  windowsTabGrant: z.string().optional(),
  mailSelection: mailSelectionSchema.optional(),
  visual: voiceInputVisualSchema.optional(),
});
// The iPhone has no Windows origin, tab grant or Mail selection: a frame carrying one is invalid there.
export const voiceInputTextIphoneSchema = voiceInputTextSchema.omit({
  windowsOrigin: true,
  windowsTabGrant: true,
  mailSelection: true,
});
export const voiceInputTextReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    type: z.literal('jarvis.voice.input_text.receipt'),
    clientMessageId: z.uuid(),
    status: z.literal('accepted'),
    messageId: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('jarvis.voice.input_text.receipt'),
    clientMessageId: z.uuid(),
    status: z.literal('rejected'),
    reason: z.enum(voiceInputTextRejectionReasons),
  }),
]);

export const voiceReplyUnavailableReasons = Object.freeze(['timeout', 'ambiguous']);
// Session-local terminal state of an accepted typed turn: saved, but no reply will come for it.
export const voiceReplyUnavailableSchema = z.strictObject({
  type: z.literal('jarvis.voice.reply.unavailable'),
  messageId: z.string().min(1),
  reason: z.enum(voiceReplyUnavailableReasons),
});

// Sent once per call, after `jarvis.voice.input_text.ready`, and only on a Windows or iPhone call that is not a Home briefing. It is
// the one place a device learns what the relay accepts beyond the ordinary typed frame. A device that never received it (an older
// relay, a briefing call) sends no `jarvis.voice.work.stop` and no `joins`: a strict relay closes the call on the first and answers
// the second with an `invalid` receipt. `joins` is advertised only by a relay that can steer a verified running turn; absent means
// it cannot, and none does yet.
export const voiceControlReadySchema = z.strictObject({
  type: z.literal('jarvis.voice.control.ready'),
  workStop: z.literal(true),
  joins: z.literal(true).optional(),
});
// The typed frame a device may send for what the relay advertised. Only an advertised `joins` lets a frame name the stored press
// (an `accepted` receipt's `messageId`) it corrects; without it the ordinary frame is the only valid one.
export function voiceInputTextSchemaFor(control, { iphone = false } = {}) {
  const base = iphone ? voiceInputTextIphoneSchema : voiceInputTextSchema;
  return control?.joins === true ? base.extend({ joins: z.string().min(1).optional() }) : base;
}

const voiceWorkId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const voiceWorkIds = { callId: voiceWorkId, responseId: voiceWorkId };
// The lookups running in this call, sent whenever that set changes (never before the first lookup starts, and an empty set ends it).
// A device names one of them in `work.stop` with the ids it was sent; it never supplies an owner or a conversation.
export const voiceWorkActiveSchema = z.strictObject({
  type: z.literal('jarvis.voice.work.active'),
  work: z.array(z.strictObject(voiceWorkIds)),
});
export const voiceWorkStopSchema = z.strictObject({
  type: z.literal('jarvis.voice.work.stop'),
  callId: voiceWorkId,
  responseId: voiceWorkId.optional(),
});
export const voiceWorkStopStatuses = Object.freeze(['stopped', 'not_running', 'rejected']);
export const voiceWorkStopRejectionReasons = Object.freeze(['invalid', 'not_ready']);
// `stopped` and `not_running` echo the ids that were named; an `invalid` frame echoes none, because nothing in it can be trusted.
export const voiceWorkStopResultSchema = z.union([
  z.strictObject({
    type: z.literal('jarvis.voice.work.stop.result'),
    status: z.enum(['stopped', 'not_running']),
    callId: voiceWorkId,
    responseId: voiceWorkId.optional(),
  }),
  z.strictObject({
    type: z.literal('jarvis.voice.work.stop.result'),
    status: z.literal('rejected'),
    reason: z.literal('not_ready'),
    callId: voiceWorkId,
    responseId: voiceWorkId.optional(),
  }),
  z.strictObject({
    type: z.literal('jarvis.voice.work.stop.result'),
    status: z.literal('rejected'),
    reason: z.literal('invalid'),
  }),
]);
