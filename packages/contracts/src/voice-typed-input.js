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
