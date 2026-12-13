import { contextOnlyReason, type QueuedEvent } from './types.js';

export interface RuleInput {
  now: Date;
  /** False when the owner switched the matching proactive source off. */
  sourceEnabled: boolean;
  /** Events from this source already sent to the model in the last hour. */
  escalatedLastHour: number;
}

export interface RuleVerdict {
  keep: boolean;
  reason: string;
}

export const MAX_EVENT_ATTEMPTS = 4;
const HOUR_MS = 60 * 60_000;
const DEFAULT_MAX_AGE_MS = 24 * HOUR_MS;

/**
 * What a lost X watch candidate carries while the server's own notice about it waits for another try (#2226). PI cannot read the
 * post any more, so the event never goes back to PI: it counts as exhausted and only the notice is tried again.
 */
export const X_UNREAD_NOTICE_PENDING = 'x unread notice pending';

/**
 * What an X watch candidate carries back from a review wake that was given the post's text and then failed (#2226): the one
 * durable proof that a real look happened and failed. Only an event with it may later earn the owner's unread notice.
 */
export const X_REVIEW_FAILED = 'x review failed';

/** Count actual presentations, including a lost lease. A claim increments attempts before the wake starts. */
export function reviewExhausted(event: QueuedEvent, now: Date, justClaimed = false): boolean {
  const attempts = event.attempts - (justClaimed ? 1 : 0);
  if (event.heldOutreach === 'report pending' || event.heldOutreach === X_UNREAD_NOTICE_PENDING) return true;
  if (event.kind === 'action.resume') return attempts >= 2;
  if (event.kind === 'watch.changed' && event.heldOutreach === 'watch unread') {
    // At most two more presentations on other looks after the four attempts that can force a wake.
    return attempts >= MAX_EVENT_ATTEMPTS + 2 || now.getTime() - event.receivedAt.getTime() >= 48 * HOUR_MS;
  }
  return attempts >= MAX_EVENT_ATTEMPTS;
}
const hourlyCap: Record<string, number> = { mail: 12 };
const DEFAULT_HOURLY_CAP = 10;
const CALENDAR_HORIZON_MS = 14 * 24 * HOUR_MS;

function instant(value: unknown): number | undefined {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : undefined;
}

/** Cheap filter with no model call: exact checks only; judgement stays with the model. */
export function applyRules(event: QueuedEvent, input: RuleInput): RuleVerdict {
  const contextOnly = contextOnlyReason(event);
  if (contextOnly) return { keep: false, reason: contextOnly };
  const now = input.now.getTime();
  if (event.attempts > MAX_EVENT_ATTEMPTS) return { keep: false, reason: 'gave_up_after_retries' };
  if (!input.sourceEnabled) return { keep: false, reason: 'source_disabled' };
  if (now - event.occurredAt.getTime() > DEFAULT_MAX_AGE_MS) {
    return { keep: false, reason: 'stale' };
  }
  if (event.source === 'calendar') {
    const ends = instant(event.detail.endsAt);
    const starts = instant(event.detail.startsAt);
    if (ends !== undefined && ends < now) return { keep: false, reason: 'calendar_event_over' };
    if (starts !== undefined && starts - now > CALENDAR_HORIZON_MS) return { keep: false, reason: 'calendar_too_far_ahead' };
  }
  if (input.escalatedLastHour >= (hourlyCap[event.source] ?? DEFAULT_HOURLY_CAP)) {
    return { keep: false, reason: 'source_rate_limited' };
  }
  return { keep: true, reason: 'passed_rules' };
}
