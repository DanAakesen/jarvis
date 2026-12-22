import { createHash } from 'node:crypto';
import type { OutreachRecord } from './events/types.js';
import type { FeedbackAction } from './store.js';
import { tomorrowMorningInstant } from './time.js';

/**
 * The version of an outreach vote (its rating and note) that a client read. The ordering time is left out on purpose:
 * a retry that finds the vote already in the state it asked for is not a conflict.
 */
export function outreachRevision(record: Pick<OutreachRecord, 'rating' | 'ratingNote'>): string {
  return createHash('sha256').update(JSON.stringify([record.rating, record.ratingNote])).digest('hex');
}

export function outreachView(record: OutreachRecord): OutreachRecord & { revision: string } {
  return { ...record, revision: outreachRevision(record) };
}

export const itemIdPattern = /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/u;

export const revisionPattern = /^[0-9a-f]{64}$/u;

/**
 * 503 for a linked vote that was rolled back: nothing was saved on either side, so the client keeps the draft and sends it
 * again. Not the retired `linked_feedback_unavailable`, which old clients read as a partial success.
 */
export const feedbackWriteUnavailable = 'feedback_write_unavailable';

export function itemFeedback(value: unknown, now: Date):
  { action: FeedbackAction; snoozeUntil?: string; expectedRevision?: string | null } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !['action', 'snoozeUntil', 'preset', 'expectedRevision'].includes(key)) ||
      typeof body.action !== 'string' ||
      !['seen', 'dismiss', 'snooze', 'useful', 'wrong', 'fewer', 'undo_fewer'].includes(body.action)) return undefined;
  // The revision of the linked outreach vote the client read, or null when it confirmed that none is linked; only a thumb is a vote.
  if (Object.hasOwn(body, 'expectedRevision')) {
    if ((body.action !== 'useful' && body.action !== 'wrong') ||
        (body.expectedRevision !== null &&
          (typeof body.expectedRevision !== 'string' || !revisionPattern.test(body.expectedRevision)))) return undefined;
    return { action: body.action, expectedRevision: body.expectedRevision as string | null };
  }
  if (body.action !== 'snooze') {
    if (Object.hasOwn(body, 'snoozeUntil') || Object.hasOwn(body, 'preset')) return undefined;
    return { action: body.action as Exclude<FeedbackAction, 'snooze'> };
  }
  if (Object.hasOwn(body, 'preset')) {
    if (Object.hasOwn(body, 'snoozeUntil') || body.preset !== 'tomorrow') return undefined;
    return { action: 'snooze', snoozeUntil: tomorrowMorningInstant(now).toISOString() };
  }
  if (typeof body.snoozeUntil !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/u.test(body.snoozeUntil)) return undefined;
  const until = new Date(body.snoozeUntil);
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/u.exec(body.snoozeUntil);
  if (!parts || !Number.isFinite(until.getTime()) ||
      until.getUTCFullYear() !== Number(parts[1]) || until.getUTCMonth() + 1 !== Number(parts[2]) ||
      until.getUTCDate() !== Number(parts[3]) || until.getUTCHours() !== Number(parts[4]) ||
      until.getUTCMinutes() !== Number(parts[5]) || until.getUTCSeconds() !== Number(parts[6]) ||
      until.getTime() <= now.getTime() ||
      until.getTime() > now.getTime() + 7 * 24 * 60 * 60_000) return undefined;
  return { action: 'snooze', snoozeUntil: until.toISOString() };
}

export function outreachFeedback(value: unknown):
  { rating: 'up' | 'down'; note: string | null; expectedRevision?: string } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !['rating', 'note', 'expectedRevision'].includes(key)) ||
      (body.rating !== 'up' && body.rating !== 'down')) return undefined;
  if (body.expectedRevision !== undefined &&
      (typeof body.expectedRevision !== 'string' || !revisionPattern.test(body.expectedRevision))) return undefined;
  const expected = body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as string };
  if (body.note === undefined) return { rating: body.rating, note: null, ...expected };
  if (typeof body.note !== 'string' || Array.from(body.note).length > 400 || /[\p{Cc}\p{Cf}]/u.test(body.note)) return undefined;
  return { rating: body.rating, note: body.note.trim() || null, ...expected };
}
