import { z } from 'zod';

const text = max => z.string().min(1).max(max)
  .refine(value => value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value));
const token = text(128);
const instant = z.iso.datetime({ precision: null }).refine(value => value.endsWith('Z'));
export const homeBriefingRefSchema = z.strictObject({ id: token, revision: token });
export const homeBriefingItemSchema = homeBriefingRefSchema.extend({
  headline: text(120),
  body: text(400),
  highlights: z.array(text(64)).min(1).max(2),
  expiresAt: instant,
  feedback: z.enum(['up', 'down']).nullable(),
}).refine(({ headline, body, highlights }) =>
  new Set(highlights).size === highlights.length &&
  highlights.every(word => headline.includes(word) || body.includes(word)));
export const homeBriefingSchema = z.strictObject({
  state: z.enum(['ready', 'empty', 'unavailable']),
  generatedAt: instant.nullable(),
  items: z.array(homeBriefingItemSchema).max(7),
}).refine(({ state, items }) => (state === 'ready') === (items.length > 0) &&
  new Set(items.map(item => item.id)).size === items.length);
export const homeBriefingFeedbackSchema = z.strictObject({
  expectedRevision: token, action: z.enum(['up', 'down', 'dismiss']),
});
export const homeBriefingRefreshSchema = z.strictObject({
  outcome: z.enum(['queued', 'coalesced', 'cooldown', 'paused', 'budget', 'unavailable']),
  retryAfterSeconds: z.number().int().nonnegative().nullable(),
  current: homeBriefingSchema,
});
export const homeBriefingConflictSchema = z.strictObject({
  error: z.literal('stale_briefing'), current: homeBriefingSchema,
});
export const homeBriefingVoiceStatusSchema = z.strictObject({
  type: z.literal('jarvis.voice.home_briefing'), status: z.enum(['bound', 'stale', 'unavailable']),
});
