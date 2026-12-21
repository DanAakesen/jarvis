import { z } from 'zod';
import { mailChangesSchema, mailDetailSchema, mailIdSchema, mailPageSchema, mailThreadsQuerySchema } from './mail.js';

// Additive contract for the durable Mail mirror. Every read below returns the shapes of the existing
// /mail/* reads plus freshness fields, so a consumer swaps the path prefix and keeps its parsers. Thread
// revisions are identical to Gmail's, so writes and Undo keep working unchanged against /mail/*.
const id = mailIdSchema;
const stamp = z.iso.datetime();
const count = z.int().nonnegative();

export const mailSyncPhaseSchema = z.enum([
  'idle', // Mirror complete and current; only incremental changes arrive.
  'recent', // Newest threads are being mirrored. Browsing the inbox already works.
  'history', // Whole history is being mirrored in resumable pages, newest first.
  'recovering', // Gmail history expired; the mirror is re-listed and unseen threads are pruned.
  'paused', // Waiting for quota or a Gmail Retry-After. nextAttemptAt says when.
  'reconnect', // Google sign-in is needed; local reads still work.
  'error', // Unexpected failure; retried with backoff.
]);

export const mailSyncStateSchema = z.strictObject({
  accountId: id,
  phase: mailSyncPhaseSchema,
  // True once the newest threads are mirrored. Before that, list reads are `stale` and may be partial.
  recentReady: z.boolean(),
  // True once every thread has been mirrored. While false, search and folders cover only what is mirrored.
  historyComplete: z.boolean(),
  counts: z.strictObject({ threads: count, messages: count, bodiesPending: count, bodiesUnavailable: count, files: count }),
  syncCursor: id.nullable(), // Current local change cursor; start `changes` from it after a full list.
  lastSyncedAt: stamp.nullable(), // Last time Gmail confirmed the mirror.
  nextAttemptAt: stamp.nullable(),
  notifications: z.strictObject({ state: z.enum(['off', 'watching', 'expired']), expiresAt: stamp.nullable() }),
  error: z.string().nullable(), // Short stable code (throttled, unavailable, reconnect), never message text.
});

// `bodies` re-reads messages whose body was stored as unavailable because Gmail returned an incomplete (possibly transient) part. Explicit only, bounded and rate limited.
// With `threadId` it targets that one thread of the authorized account, whatever its age, re-reads only its incomplete bodies and answers `bodies`.
export const mailSyncRefreshSchema = z.strictObject({ scope: z.enum(['changes', 'recent', 'full', 'bodies']).default('changes'), threadId: id.optional() })
  .refine(body => body.threadId === undefined || body.scope === 'bodies', { message: 'threadId needs scope bodies', path: ['threadId'] });
// Present only for a targeted `bodies` refresh. Read `result`, never the HTTP status (it is 200 for all four):
// refreshed: no body of the thread is cut short any more; still_incomplete: Gmail was read and a body is still cut short;
// deferred: nothing was read now (account backoff, another sync running, rate limit, or not finished in time), try again after `retryAfterSeconds`;
// complete: no body was cut short, no Gmail read was made. A thread the mirror lacks is 404 not_synced and one Gmail dropped is 404 missing.
export const mailSyncBodiesSchema = z.strictObject({
  threadId: id,
  result: z.enum(['refreshed', 'still_incomplete', 'deferred', 'complete']),
  retryAfterSeconds: z.number().int().min(1).max(3600).optional(),
});
export const mailSyncRefreshedSchema = z.strictObject({ state: mailSyncStateSchema, bodies: mailSyncBodiesSchema.optional() });

const fresh = {
  // `stale` from mailPageSchema keeps its meaning: the mirror is behind Gmail or still filling.
  source: z.literal('mirror'),
  complete: z.boolean(), // True only when the whole history is mirrored, the mirror is current, every search term was applied (unsupported is empty) and each term can be answered from what the mirror keeps. Free text reads a bounded set of body words and an attachment filter needs bodies, so neither is exhaustive; check this before saying "no more".
  // Query terms outside the supported Gmail subset. Never silently ignored; the result then excludes them.
  unsupported: z.array(z.string().max(128)).max(16),
};

export const mailSyncThreadsQuerySchema = mailThreadsQuerySchema;
export const mailSyncPageSchema = mailPageSchema.extend(fresh);

export const mailSyncDetailSchema = mailDetailSchema.extend({
  source: z.literal('mirror'),
  fetchedAt: stamp,
  // pending: the body is not mirrored yet, so text is empty and nothing is invented; it will be retried.
  // unavailable: the body cannot be read (damaged MIME part, see `contentGap` on the message); it is final for this
  // Gmail revision and never retried, and the message may still carry verified partial text.
  // ready: the body is whole, or `contentGap.status` is `alternative`.
  bodyStates: z.array(z.strictObject({ messageId: id, state: z.enum(['ready', 'pending', 'unavailable']) })),
}).superRefine((detail, ctx) => {
  const byId = new Map(detail.messages.map(message => [message.messageId, message]));
  detail.bodyStates.forEach(({ messageId, state }, index) => {
    const message = byId.get(messageId);
    const issue = (text) => ctx.addIssue({ code: 'custom', path: ['bodyStates', index, 'state'], message: text });
    if (!message) return issue('bodyStates must name a message of the thread');
    const gap = message.contentGap?.status;
    if (state === 'pending' && (gap || message.text || message.html)) issue('a pending body has no content and no gap');
    if (state !== 'unavailable' && gap && gap !== 'alternative') issue('a body with a gap that loses content is unavailable');
  });
});

export const mailSyncChangesQuerySchema = z.strictObject({ cursor: id, limit: z.coerce.number().int().min(1).max(500).default(200) });
export const mailSyncChangesSchema = mailChangesSchema.extend({
  hasMore: z.boolean(), // Call again with syncCursor until false.
  // resetRequired: generation changed (history expired, store rebuilt) or the log was compacted. Re-list.
  phase: mailSyncPhaseSchema,
});

export const mailSyncLabelsSchema = z.strictObject({
  labels: z.array(z.strictObject({ id, name: z.string(), type: z.enum(['system', 'user']), unread: count.nullable(), revision: id })),
  fetchedAt: stamp,
});

// Google Pub/Sub push envelope after the receiver verified it. Exposed so a verifier can be unit tested.
export const mailSyncNotificationSchema = z.strictObject({
  emailAddress: z.email(), historyId: z.union([z.string().regex(/^\d{1,24}$/u), z.int().nonnegative()]),
});
