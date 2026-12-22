import { createHash } from 'node:crypto';
import { isReminderCancelRequest, type ReminderCancelScope } from '@jarvis/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { OwnerReminderSchedule, OwnerReminderStore } from './owner-reminder-store.js';
import { nextOwnerOccurrence } from './reminder-ticker.js';

export const OWNER_REMINDER_TIME_ZONE = 'Europe/Copenhagen';

const activeStates = new Set<OwnerReminderSchedule['state']>(['scheduled', 'sending', 'retrying']);
const cancellableStates = new Set<OwnerReminderSchedule['state']>(['scheduled', 'retrying']);

export interface OwnerReminderView {
  readonly id: string;
  readonly entityType: 'reminder';
  readonly kind: 'task';
  readonly revision: string;
  readonly title: string;
  readonly taskReference: {
    readonly identity: string;
    readonly title: string;
  };
  readonly state: OwnerReminderSchedule['state'];
  readonly schedule: {
    readonly fireAt: string;
    readonly localTime: string;
    readonly timeZone: typeof OWNER_REMINDER_TIME_ZONE;
    readonly anchorDate: string | null;
    readonly cadence: OwnerReminderSchedule['cadence'];
    readonly recurring: boolean;
    readonly untilTaskDone: boolean;
    readonly nextOccurrenceAt: string | null;
  };
  readonly delivery: {
    readonly status: OwnerReminderSchedule['lastDelivery'];
    readonly provider: OwnerReminderSchedule['lastProvider'];
    readonly providerOutcome: OwnerReminderSchedule['lastProviderOutcome'];
    readonly providerStatusCode: number | null;
    readonly recipientCount: number;
    readonly acceptedRecipientCount: number;
    readonly sendAttempts: number;
    readonly lastFireAt: string | null;
    readonly nextAttemptAt: string | null;
  };
  readonly cancelGuard: {
    readonly canCancel: boolean;
    readonly requiresSeriesConfirmation: boolean;
    readonly supportedScopes: readonly ReminderCancelScope[];
  };
  readonly reason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OwnerReminderListResponse {
  readonly available: boolean;
  readonly timeZone: typeof OWNER_REMINDER_TIME_ZONE;
  readonly reminders: readonly OwnerReminderView[];
  readonly upcomingCount: number;
  readonly recentCount: number;
}

export interface OwnerReminderCancelResponse {
  readonly cancelled: true;
  readonly alreadyCancelled: boolean;
  readonly cancelledScope: ReminderCancelScope;
  readonly skippedOccurrenceAt?: string;
  readonly reminder: OwnerReminderView;
}

export function ownerReminderRevision(schedule: OwnerReminderSchedule): string {
  return createHash('sha256')
    .update(JSON.stringify({
      id: schedule.id,
      kind: schedule.kind ?? 'task',
      state: schedule.state,
      fireAt: schedule.fireAt.toISOString(),
      localTime: schedule.localTime,
      anchorDate: schedule.anchorDate,
      cadence: schedule.cadence,
      untilTaskDone: schedule.untilTaskDone,
      snoozeTarget: schedule.snoozeTarget ?? null,
      updatedAt: schedule.updatedAt.toISOString(),
    }))
    .digest('hex');
}

export function toOwnerReminderView(schedule: OwnerReminderSchedule, now: Date): OwnerReminderView {
  const recurring = schedule.cadence !== null;
  let nextOccurrenceAt: string | null = null;
  if (activeStates.has(schedule.state)) {
    if (schedule.fireAt.getTime() > now.getTime()) {
      nextOccurrenceAt = schedule.fireAt.toISOString();
    } else if (recurring) {
      nextOccurrenceAt = nextOwnerOccurrence(schedule, now)?.toISOString() ?? null;
    } else {
      nextOccurrenceAt = schedule.fireAt.toISOString();
    }
  }
  const canCancel = cancellableStates.has(schedule.state);
  return {
    id: schedule.id,
    entityType: 'reminder',
    kind: 'task',
    revision: ownerReminderRevision(schedule),
    title: schedule.taskTitle,
    taskReference: {
      identity: schedule.taskIdentity,
      title: schedule.taskTitle,
    },
    state: schedule.state,
    schedule: {
      fireAt: schedule.fireAt.toISOString(),
      localTime: schedule.localTime,
      timeZone: OWNER_REMINDER_TIME_ZONE,
      anchorDate: schedule.anchorDate,
      cadence: schedule.cadence,
      recurring,
      untilTaskDone: schedule.untilTaskDone,
      nextOccurrenceAt,
    },
    delivery: {
      status: schedule.lastDelivery,
      provider: schedule.lastProvider,
      providerOutcome: schedule.lastProviderOutcome,
      providerStatusCode: schedule.lastProviderStatusCode,
      recipientCount: schedule.recipientCount,
      acceptedRecipientCount: schedule.acceptedRecipientCount,
      sendAttempts: schedule.sendAttempts,
      lastFireAt: schedule.lastFireAt?.toISOString() ?? null,
      nextAttemptAt: schedule.nextAttemptAt?.toISOString() ?? null,
    },
    cancelGuard: {
      canCancel,
      requiresSeriesConfirmation: recurring,
      supportedScopes: recurring ? ['single', 'series'] : ['single'],
    },
    reason: schedule.reason,
    createdAt: schedule.createdAt.toISOString(),
    updatedAt: schedule.updatedAt.toISOString(),
  };
}

interface CancelReceipt {
  readonly cancelledScope: ReminderCancelScope;
  readonly skippedOccurrenceAt?: string;
  readonly recordedAtMs: number;
}

const MAX_CANCEL_RECEIPTS = 250;
const CANCEL_RECEIPT_TTL_MS = 10 * 60_000;

export function createOwnerReminderHandlers(options: {
  readonly store?: OwnerReminderStore;
  readonly now: () => Date;
  readonly uuidPattern: RegExp;
  readonly checkOwner: (request: FastifyRequest, reply: FastifyReply) => boolean;
}) {
  const recentCancels = new Map<string, CancelReceipt>();

  function pruneReceipts(nowMs: number): void {
    for (const [key, entry] of recentCancels) {
      if (nowMs - entry.recordedAtMs > CANCEL_RECEIPT_TTL_MS) {
        recentCancels.delete(key);
      }
    }
    while (recentCancels.size > MAX_CANCEL_RECEIPTS) {
      const oldestKey = recentCancels.keys().next().value;
      if (!oldestKey) break;
      recentCancels.delete(oldestKey);
    }
  }

  return {
    async list(request: FastifyRequest, reply: FastifyReply): Promise<OwnerReminderListResponse | void> {
      reply.header('Cache-Control', 'private, no-store');
      if (!options.checkOwner(request, reply)) return;
      const query = (request.query ?? {}) as Record<string, unknown>;
      if (Object.keys(query).some((key) => key !== 'state' && key !== 'limit')) {
        reply.code(400).send({ error: 'invalid_request' });
        return;
      }
      const stateFilter = query.state ?? 'all';
      if (stateFilter !== 'all' && stateFilter !== 'upcoming' && stateFilter !== 'recent') {
        reply.code(400).send({ error: 'invalid_request' });
        return;
      }
      const limitValue = query.limit ?? '20';
      const limit = typeof limitValue === 'number'
        ? limitValue
        : typeof limitValue === 'string' && /^\d+$/u.test(limitValue)
          ? Number(limitValue)
          : Number.NaN;
      if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
        reply.code(400).send({ error: 'invalid_request' });
        return;
      }
      if (!options.store) {
        return {
          available: false,
          timeZone: OWNER_REMINDER_TIME_ZONE,
          reminders: [],
          upcomingCount: 0,
          recentCount: 0,
        };
      }
      const now = options.now();
      const rows = (await options.store.list(limit)).filter((row) => (row.kind ?? 'task') === 'task');
      const allViews = rows.map((row) => toOwnerReminderView(row, now));
      const upcoming = allViews.filter((item) => activeStates.has(item.state));
      const recent = allViews.filter((item) => !activeStates.has(item.state));
      const filtered = stateFilter === 'upcoming'
        ? upcoming
        : stateFilter === 'recent'
          ? recent
          : allViews;
      return {
        available: true,
        timeZone: OWNER_REMINDER_TIME_ZONE,
        reminders: filtered,
        upcomingCount: upcoming.length,
        recentCount: recent.length,
      };
    },

    async cancel(
      request: FastifyRequest<{ Params: { id: string } }>,
      reply: FastifyReply,
    ): Promise<OwnerReminderCancelResponse | void> {
      reply.header('Cache-Control', 'private, no-store');
      if (!options.checkOwner(request, reply)) return;
      if (!options.store) {
        reply.code(503).send({ error: 'reminders_unavailable' });
        return;
      }
      const id = request.params.id;
      if (!options.uuidPattern.test(id)) {
        reply.code(404).send({ error: 'not_found' });
        return;
      }
      if (!isReminderCancelRequest(request.body)) {
        reply.code(400).send({ error: 'invalid_request' });
        return;
      }
      const body = request.body;
      const now = options.now();
      const schedule = await options.store.get(id);
      if (!schedule || (schedule.kind ?? 'task') !== 'task') {
        reply.code(404).send({ error: 'not_found' });
        return;
      }
      const currentRevision = ownerReminderRevision(schedule);
      const currentView = toOwnerReminderView(schedule, now);
      const requestedScope: ReminderCancelScope = body.scope ?? (body.confirmSeries === true ? 'series' : 'single');
      const receiptKey = `${id}:${body.expectedRevision}:${requestedScope}`;
      pruneReceipts(now.getTime());
      const priorReceipt = recentCancels.get(receiptKey);

      if (priorReceipt) {
        return {
          cancelled: true,
          alreadyCancelled: true,
          cancelledScope: priorReceipt.cancelledScope,
          ...(priorReceipt.skippedOccurrenceAt ? { skippedOccurrenceAt: priorReceipt.skippedOccurrenceAt } : {}),
          reminder: currentView,
        };
      }

      if (schedule.state === 'cancelled') {
        if (body.expectedRevision === currentRevision) {
          return {
            cancelled: true,
            alreadyCancelled: true,
            cancelledScope: schedule.cadence ? 'series' : 'single',
            reminder: currentView,
          };
        }
        reply.code(409).send({ error: 'reminder_changed', reminder: currentView });
        return;
      }

      if (body.expectedRevision !== currentRevision) {
        reply.code(409).send({ error: 'reminder_changed', reminder: currentView });
        return;
      }

      if (!cancellableStates.has(schedule.state)) {
        reply.code(409).send({ error: 'reminder_not_cancellable', reminder: currentView });
        return;
      }

      const recurring = schedule.cadence !== null;
      const guard = {
        updatedAt: schedule.updatedAt,
        fireAt: schedule.fireAt,
        ...(schedule.revision ? { revision: schedule.revision } : {}),
      };
      if (!recurring) {
        if (body.scope === 'series') {
          reply.code(400).send({ error: 'not_recurring' });
          return;
        }
        const cancelled = await options.store.cancel(id, guard);
        const updated = await options.store.get(id);
        const updatedView = updated ? toOwnerReminderView(updated, now) : currentView;
        if (!cancelled) {
          reply.code(409).send({ error: 'reminder_changed', reminder: updatedView });
          return;
        }
        recentCancels.set(receiptKey, { cancelledScope: 'single', recordedAtMs: now.getTime() });
        return {
          cancelled: true,
          alreadyCancelled: false,
          cancelledScope: 'single',
          reminder: updatedView,
        };
      }

      // Recurring reminder guard: never accidentally cancel an entire recurring series.
      if (body.scope === 'single') {
        const nextOccurrence = nextOwnerOccurrence(schedule, schedule.fireAt);
        if (!nextOccurrence) {
          reply.code(409).send({ error: 'no_next_occurrence', reminder: currentView });
          return;
        }
        const skippedOccurrenceAt = schedule.fireAt.toISOString();
        const advanced = await options.store.updateScheduled(id, { fireAt: nextOccurrence }, guard);
        const updated = await options.store.get(id);
        const updatedView = updated ? toOwnerReminderView(updated, now) : currentView;
        if (!advanced) {
          reply.code(409).send({ error: 'reminder_changed', reminder: updatedView });
          return;
        }
        recentCancels.set(receiptKey, {
          cancelledScope: 'single',
          skippedOccurrenceAt,
          recordedAtMs: now.getTime(),
        });
        return {
          cancelled: true,
          alreadyCancelled: false,
          cancelledScope: 'single',
          skippedOccurrenceAt,
          reminder: updatedView,
        };
      }

      if (body.scope !== 'series' || body.confirmSeries !== true) {
        reply.code(409).send({
          error: 'recurring_series_confirmation_required',
          message: 'This reminder recurs. Pass scope "series" with confirmSeries: true to cancel the whole series, or scope "single" to skip only the next occurrence.',
          reminder: currentView,
        });
        return;
      }

      const cancelled = await options.store.cancel(id, guard);
      const updated = await options.store.get(id);
      const updatedView = updated ? toOwnerReminderView(updated, now) : currentView;
      if (!cancelled) {
        reply.code(409).send({ error: 'reminder_changed', reminder: updatedView });
        return;
      }
      recentCancels.set(receiptKey, { cancelledScope: 'series', recordedAtMs: now.getTime() });
      return {
        cancelled: true,
        alreadyCancelled: false,
        cancelledScope: 'series',
        reminder: updatedView,
      };
    },
  };
}
