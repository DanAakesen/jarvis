import { z } from 'zod';

const text = max => z.string().min(1).max(max)
  .refine(value => value.trim() === value && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value));
const token = text(128);
const instant = z.iso.datetime({ precision: null }).refine(value => value.endsWith('Z'));
export const homeBriefingRefSchema = z.strictObject({ id: token, revision: token });
const card = homeBriefingRefSchema.extend({
  headline: text(120),
  body: text(400),
  highlights: z.array(text(64)).min(1).max(2),
  expiresAt: instant,
  feedback: z.enum(['up', 'down']).nullable(),
});
const highlighted = ({ headline, body, highlights }) =>
  new Set(highlights).size === highlights.length &&
  highlights.every(word => headline.includes(word) || body.includes(word));
export const homeBriefingItemSchema = card.refine(highlighted);
const briefing = item => z.strictObject({
  state: z.enum(['ready', 'empty', 'unavailable']),
  generatedAt: instant.nullable(),
  items: z.array(item).max(7),
}).refine(({ state, items }) => (state === 'ready') === (items.length > 0) &&
  new Set(items.map(entry => entry.id)).size === items.length);
export const homeBriefingSchema = briefing(homeBriefingItemSchema);
// GET /home/briefing with `X-Jarvis-Home-Seen: 1`. Installed readers check exact keys, so only a reader that asks gets
// `seen`; an older server ignores the header and sends none.
export const homeBriefingWithSeenSchema = briefing(card.extend({ seen: z.boolean().optional() }).refine(highlighted));
export const homeBriefingFeedbackSchema = z.strictObject({
  expectedRevision: token, action: z.enum(['up', 'down', 'dismiss']),
});
export const homeBriefingSeenSchema = z.strictObject({ expectedRevision: token });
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
const dkk = z.number().finite().min(0).max(1000);
export const homeBriefingStatusSchema = z.strictObject({
  assessment: z.enum(['never', 'ready', 'empty', 'expired', 'dismissed']),
  run: z.enum(['idle', 'queued', 'running', 'failed', 'paused', 'budget', 'unavailable']),
  generatedAt: instant.nullable(),
  retryAfterSeconds: z.number().int().nonnegative().nullable(),
  revision: token,
  monthlyCeilingDkk: dkk.nullable(),
  spentDkk: z.number().finite().min(0).nullable(),
  reservedDkk: z.number().finite().min(0).nullable(),
});
export const homeBriefingSettingsPatchSchema = z.strictObject({
  expectedRevision: token,
  monthlyCeilingDkk: dkk.refine(value => Math.round(value * 1e4) / 1e4 === value).nullable(),
});
export const homeBriefingSettingsConflictSchema = z.strictObject({
  error: z.literal('stale_settings'), current: homeBriefingStatusSchema,
});
