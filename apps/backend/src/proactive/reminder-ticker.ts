import { taskFolderScope } from '../vault/task-metadata.js';
import { createHash } from 'node:crypto';
import type { PushStore } from '../database/push-store.js';
import type { createGitHubVaultClient } from '../vault/github-client.js';
import { readVaultTasks } from './todo-discovery.js';
import { reminderDedupeKey, reminderTarget, taskReminderKey, reminderTitle } from './reminders.js';
import type { AlertLedgerStore } from './alert-ledger.js';
import type { SystemPushOutcome, SystemPushRequest } from './push-delivery.js';
import type { ProactiveReminderStore, ReminderRow } from './reminder-store.js';
import type { ProactiveStore } from './store.js';
import { dayKey, isQuietHour, localDateTimeInstant, localTimeLabel } from './time.js';
import type { FindingInput } from './store.js';
import type { SuggestionScope } from './types.js';
import { findingAllowed, proactiveSourceAllowed } from './policy.js';
import type { CalendarEventAlertDetails, CalendarEventAlertStore, OwnerReminderSchedule, OwnerReminderStore } from './owner-reminder-store.js';
import {
  eventAlertFinding, eventAlertNotificationId, eventAlertText, type EventAlertCheck, type EventAlertMiss,
} from './calendar-event-alerts.js';
import { reminderFailureEvent } from './events/producers.js';
import type { ProactiveEventSink } from './events/types.js';

const tickIntervalMs = 30_000;
const retryDelayMs = 5 * 60_000;
const verifyTimeoutMs = 20_000;
const maxDueRows = 20;
// Planning bounds the queue at 100. Scan it so automatic rows cannot hide explicit ones at night.
const maxPendingRows = 100;
const maxHealthReminders = 8;
const ownerClaimLeaseMs = 2 * 60_000;
const eventCheckRetryMs = 60_000;
// All event re-reads of one tick, well inside the two-minute claim lease.
const eventCheckBudgetMs = 75_000;
type VaultReader = Pick<ReturnType<typeof createGitHubVaultClient>, 'tree' | 'read'>;

export interface ReminderTickerLogger {
  info?: (data: { count?: number; durationMs?: number; reason: string }, message: string) => void;
  warn?: (data: { count?: number; durationMs?: number; reason: string }, message: string) => void;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Operation aborted'));
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort)).catch(() => {});
    if (signal.aborted) abort();
  });
}

async function readTodos(vault: VaultReader, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(verifyTimeoutMs);
  const boundedSignal = AbortSignal.any([signal, timeout]);
  return abortable(readVaultTasks(vault, boundedSignal), boundedSignal);
}

function addCalendarDays(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + days)).toISOString().slice(0, 10);
}

function nextOwnerOccurrence(schedule: OwnerReminderSchedule, now: Date): Date | null {
  if (!schedule.cadence || !schedule.anchorDate) return null;
  const intervalDays = schedule.cadence === 'daily' ? 1 : 7;
  for (let occurrence = 1; occurrence <= 3_660; occurrence += 1) {
    const date = addCalendarDays(schedule.anchorDate, intervalDays * occurrence);
    let next: Date;
    try {
      next = localDateTimeInstant(date, schedule.localTime);
    } catch {
      continue;
    }
    if (next.getTime() > now.getTime()) return next;
  }
  return null;
}

function ownerReminderFinding(
  schedule: OwnerReminderSchedule,
  task: Awaited<ReturnType<typeof readVaultTasks>>[number],
  now: Date,
): FindingInput {
  return {
    dedupeKey: createHash('sha256')
      .update(`owner_reminder|${schedule.id}|${schedule.fireAt.toISOString()}`)
      .digest('hex').slice(0, 32),
    shareReminderInChat: true,
    title: reminderTitle(task.text),
    body: 'Owner-requested reminder for a task.',
    category: 'todo',
    suggestionScope: task.scopeOverride ?? taskFolderScope(task.path) ?? 'unknown',
    ownerRequested: true,
    urgency: 'normal',
    dueAt: schedule.fireAt.toISOString(),
    evidence: [{ source: 'todos', label: 'Todo list', ...(task?.version ? {task:{path:task.path,version:task.version}} : {}), observedAt: now.toISOString() }],
    runId: null,
  };
}

function ownerReminderNotificationId(schedule: OwnerReminderSchedule): string {
  return `reminder-${createHash('sha256')
    .update(`owner-reminder:${schedule.id}:${schedule.fireAt.toISOString()}`)
    .digest('hex').slice(0, 48)}`;
}

function itemBody(row: ReminderRow, now: Date): string {
  const due = row.dueAt;
  const time = localTimeLabel(due);
  if (dayKey(due) !== dayKey(now)) {
    return `Was due yesterday at ${time}`;
  }
  if (due.getTime() > now.getTime()) {
    return `Due at ${time}`;
  }
  return `Was due at ${time}`;
}

function findingFor(row: ReminderRow, now: Date, suggestionScope: SuggestionScope, ownerRequested: boolean, task?: {path:string; version:string}): FindingInput {
  return {
    dedupeKey: reminderDedupeKey(row.originalKey ?? row.reminderKey),
    shareReminderInChat: true,
    title: row.title,
    body: itemBody(row, now),
    category: 'todo',
    suggestionScope,
    ...(ownerRequested ? { ownerRequested: true } : {}),
    urgency: 'time_critical',
    dueAt: row.dueAt.toISOString(),
    evidence: [{ source: 'todos', label: 'Todo list', ...(task?.version ? {task:{path:task.path,version:task.version}} : {}), observedAt: now.toISOString() }],
    runId: null,
  };
}

export function createReminderTicker(options: {
  store: Pick<ProactiveStore, 'settings' | 'items'>;
  reminders: ProactiveReminderStore;
  ownerReminders?: OwnerReminderStore;
  vault: VaultReader;
  pushStore: Pick<PushStore, 'listSubscriptions' | 'updateItemDelivery'>;
  hasNativeRecipients?: () => Promise<boolean>;
  ledger?: Pick<AlertLedgerStore, 'get'>;
  ownerObjectId: string;
  send: (request: SystemPushRequest, signal: AbortSignal) => Promise<SystemPushOutcome>;
  /** Where an explicit reminder whose delivery ended failed is reported, so the brain can tell Dan. */
  events?: ProactiveEventSink;
  /** Calendar event alerts (#2413), which share the owner reminder schedule and outbox. */
  eventAlerts?: {
    store: Pick<CalendarEventAlertStore, 'calendarEventAlert'>;
    enabled: () => Promise<boolean>;
    check: (details: CalendarEventAlertDetails, signal: AbortSignal) => Promise<EventAlertCheck>;
  };
  now: () => Date;
  logger?: ReminderTickerLogger;
}) {
  let stopped = false;
  let startup: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ticking: Promise<void> | undefined;
  let nextWakeAt: Date | null = null;
  const controller = new AbortController();
  let preferenceController = new AbortController();
  const unsubscribePreferences = options.store.settings.subscribePreferencesChanged(() => {
    preferenceController.abort('preferences_changed');
    preferenceController = new AbortController();
  });

  const log = (level: 'info' | 'warn', reason: string, startedAt: number, count?: number) => {
    try {
      options.logger?.[level]?.({
        ...(count === undefined ? {} : { count }),
        durationMs: Math.max(0, options.now().getTime() - startedAt),
        reason,
      }, 'proactive.reminder_tick');
    } catch { /* Logging cannot change the ticker. */ }
  };

  function backoff(reason: string, startedAt: number) {
    let at = Date.now();
    try {
      const current = options.now().getTime();
      if (Number.isFinite(current)) at = current;
    } catch { /* The system clock is the fallback for a broken injected clock. */ }
    nextWakeAt = new Date(at + retryDelayMs);
    log('warn', reason, startedAt);
  }

  function considerFireAt(fireAt: Date) {
    if (!nextWakeAt || fireAt.getTime() < nextWakeAt.getTime()) nextWakeAt = new Date(fireAt);
  }

  async function update(row: ReminderRow, values: Parameters<ProactiveReminderStore['updatePending']>[1]) {
    return options.reminders.updatePending(row.id, values, row.fireAt);
  }

  async function reportDeliveryFailed(failure: Parameters<typeof reminderFailureEvent>[0]): Promise<void> {
    if (!options.events) return;
    try {
      await options.events.enqueue(reminderFailureEvent(failure, options.now()));
    } catch {
      // The schedule row already carries the outcome; only the proactive signal was lost, and the log says so.
      log('warn', 'delivery_failed_event_unavailable', options.now().getTime());
    }
  }

  async function processDue(now: Date, signal: AbortSignal): Promise<void> {
    await processOwnerDue(now, controller.signal);
    if (signal.aborted) return;
    const quiet = isQuietHour(now);
    const due = await options.reminders.listDue(now, quiet ? maxPendingRows : maxDueRows);
    if (due.length === 0) return;

    const remaining: ReminderRow[] = [];
    for (const row of due) {
      if (now.getTime() > row.dueAt.getTime() + 24 * 60 * 60_000) {
        await update(row, { state: 'expired', reason: 'too_late' });
      } else remaining.push(row);
    }
    if (remaining.length === 0) return;

    const settings = await options.store.settings.read();
    if (settings.paused) {
      if (!quiet) await Promise.all(remaining.map((row) => update(row, { state: 'suppressed', reason: 'paused' })));
      return;
    }
    if (!proactiveSourceAllowed(settings, 'todos') || !settings.categories.todo) return;

    const subscriptions = await options.pushStore.listSubscriptions(options.ownerObjectId);
    const hasRecipients = subscriptions.length > 0 || await options.hasNativeRecipients?.() === true;
    if (signal.aborted) return;

    let verifiedKeys: Map<string, { scope: SuggestionScope; taskIdentity: string; targetHash: string; ownerRequested: boolean; task?: {path:string;version:string} }> | undefined;
    try {
      const todos = await readTodos(options.vault, signal);
      const byKey = new Map<string, typeof todos>();
      for (const todo of todos) {
        const key = taskReminderKey(todo);
        if (!key) continue;
        const matches = byKey.get(key) ?? [];
        matches.push(todo);
        byKey.set(key, matches);
      }
      verifiedKeys = new Map();
      for (const row of remaining) {
        const matches = byKey.get(row.originalKey ?? row.reminderKey) ?? [];
        const todo = matches.filter(task => !task.done && task.highPriority && task.dueHasTime).at(-1);
        if (!todo) continue;
        const targetHash = reminderTarget(matches);
        if (row.snoozeTarget && row.snoozeTarget !== targetHash) continue;
        verifiedKeys.set(row.reminderKey, {
          scope: todo.scopeOverride ?? taskFolderScope(todo.path) ?? 'unknown',
          taskIdentity: todo.taskIdentity,
          targetHash,
          ...(matches.length === 1 ? { task: { path: todo.path, version: todo.version } } : {}),
          ownerRequested: todo.remindAtDue === true,
        });
      }
    } catch {
      // Automatic rows remain untouched at night when current provenance cannot be read.
      if (signal.aborted || quiet) return;
      const verifiedAt = options.now();
      for (const row of remaining) {
        const verifyAttempts = Math.min(255, row.verifyAttempts + 1);
        if (verifyAttempts < 3) {
          await update(row, {
            verifyAttempts,
            fireAt: new Date(verifiedAt.getTime() + retryDelayMs),
          });
        } else {
          await update(row, { state: 'suppressed', reason: 'unverified', verifyAttempts });
        }
      }
    }

    const sendable: ReminderRow[] = [];
    const verifiedScopes = new Map<string, SuggestionScope>();
    if (verifiedKeys) {
      for (const row of remaining) {
        const verified = verifiedKeys.get(row.reminderKey);
        if (verified === undefined) {
          await update(row, { state: 'cancelled', reason: 'todo_changed' });
        } else if ((!quiet || verified.ownerRequested) && (settings.suggestionScope === 'all' || verified.scope === settings.suggestionScope)) {
          sendable.push(row);
          verifiedScopes.set(row.reminderKey, verified.scope);
        }
      }
    }
    if (sendable.length === 0 || signal.aborted) return;

    const eligible: ReminderRow[] = [];
    if (!options.ledger) return;
    for (const row of sendable.slice(0, maxDueRows)) {
      // A snooze is an explicit follow-up, even if another alert fired for the same task.
      if (row.snoozeTarget) {
        eligible.push(row);
        continue;
      }
      const taskIdentity = verifiedKeys?.get(row.reminderKey)?.taskIdentity;
      if (taskIdentity && options.ownerReminders &&
          await options.ownerReminders.hasTaskReminderNear(taskIdentity, row.fireAt, 5 * 60_000)) {
        await update(row, { state: 'suppressed', reason: 'already_alerted' });
        continue;
      }
      if (row.deadlineAlertKey) {
        const alert = await options.ledger.get(row.deadlineAlertKey);
        const sentAt = alert?.status === 'sent' ? Date.parse(alert.updatedAt) : Number.NaN;
        if (Number.isFinite(sentAt) && sentAt <= now.getTime() && sentAt >= now.getTime() - 2 * 60 * 60_000) {
          await update(row, { state: 'suppressed', reason: 'already_alerted' });
          continue;
        }
      }
      eligible.push(row);
    }
    if (eligible.length === 0 || signal.aborted) return;

    const today = dayKey(now);
    const alreadySent = await options.reminders.countSent(today);
    const allowance = Math.max(0, maxHealthReminders - alreadySent);
    // Retries and requested snoozes do not compete for the automatic daily allowance.
    const newOccurrences = eligible.filter(row => !row.sentDayKey && !row.snoozeTarget);
    const capped = newOccurrences.slice(allowance);
    await Promise.all(capped.map((row) => update(row, { state: 'suppressed', reason: 'daily_cap' })));
    const allowed = [...eligible.filter(row => row.sentDayKey || row.snoozeTarget), ...newOccurrences.slice(0, allowance)];
    if (allowed.length === 0 || signal.aborted) return;

    const items = [];
    for (const candidate of allowed) {
      if (signal.aborted) return;
      const item = await options.store.items.upsertFinding(findingFor(
          candidate, now, verifiedScopes.get(candidate.reminderKey) ?? 'unknown',
          verifiedKeys?.get(candidate.reminderKey)?.ownerRequested === true,
          verifiedKeys?.get(candidate.reminderKey)?.task,
        ));
      if (!candidate.sentDayKey && !await update(candidate, { itemId: item.id, sentDayKey: today })) continue;
      items.push({ row: candidate, item });
    }
    if (items.length === 0 || signal.aborted) return;
    if (!hasRecipients) {
      await Promise.all(items.map(({ row, item }) =>
        update(row, { itemId: item.id, state: 'suppressed', reason: 'no_subscription' })));
      return;
    }

    const latestSettings = await options.store.settings.read();
    if (signal.aborted || !proactiveSourceAllowed(latestSettings, 'todos') ||
        !items.every(({ item }) => findingAllowed(latestSettings, 'todo', item.suggestionScope))) return;

    // Explicit reminders are individual sends; automatic rows can never inherit their exception.
    const explicit = items.filter(({ row }) => verifiedKeys?.get(row.reminderKey)?.ownerRequested === true);
    const automatic = items.filter(({ row }) => verifiedKeys?.get(row.reminderKey)?.ownerRequested !== true);
    const batches = [...explicit.map((item) => [item]), ...(automatic.length ? [automatic] : [])];
    for (const batch of batches) {
      if (signal.aborted) return;
      const items: typeof batch = [];
      for (const candidate of batch) {
        // Compare-and-set the pending fire time before any provider call. This lease also
        // fences stale workers from completing rows claimed by another ticker.
        const leaseUntil = new Date(options.now().getTime() + ownerClaimLeaseMs);
        if (await update(candidate.row, { fireAt: leaseUntil })) {
          items.push({ ...candidate, row: { ...candidate.row, fireAt: leaseUntil } });
        }
      }
      if (items.length === 0 || signal.aborted) continue;
      const ownerRequested = verifiedKeys?.get(items[0]!.row.reminderKey)?.ownerRequested === true;
      const dueTimes = items.map(({ row }) => row.dueAt.getTime());
      const kind: SystemPushRequest['kind'] = ownerRequested ? 'owner_reminder'
        : dueTimes.every((value) => value > now.getTime()) ? 'due_soon'
          : dueTimes.every((value) => value <= now.getTime()) ? 'overdue' : 'mixed';
      const outcome = await options.send({
        kind,
        ...(ownerRequested ? { ownerRequested: true } : {}),
        count: items.length,
        itemId: items[0]!.item.id,
        origin: 'proactive_reminder',
        automaticOccurrences: items.map(({ row, item }) => ({
          id: row.id, itemId: item.id, title: row.title, dueAt: row.dueAt, leaseUntil: row.fireAt,
          targetHash: verifiedKeys!.get(row.reminderKey)!.targetHash,
        })),
        details: [...items].sort((left, right) => left.row.dueAt.getTime() - right.row.dueAt.getTime())
          .slice(0, 3).map(({ row }) => ({ title: row.title, dueAt: ownerRequested ? null : row.dueAt.toISOString() })),
      }, signal);

      await Promise.all(items.map(async ({ row, item }) => {
        const result = outcome.perOccurrence?.[row.id] ?? outcome;
        if (result.status === 'sent') {
          await Promise.all([
            update(row, { state: 'sent', itemId: item.id }),
            options.pushStore.updateItemDelivery(item.id, 'accepted', result.statusCode),
          ]);
        } else if (result.status === 'failed') {
          const sendAttempts = Math.min(255, row.sendAttempts + 1);
          await Promise.all([
            update(row, sendAttempts < 2 ? { sendAttempts, fireAt: new Date(options.now().getTime() + retryDelayMs) }
              : { state: 'failed', reason: result.reason, sendAttempts }),
            options.pushStore.updateItemDelivery(item.id, 'failed', result.statusCode),
          ]);
        } else if (result.reason === 'no_subscription') {
          await update(row, { state: 'suppressed', reason: 'no_subscription' });
        } else {
          await update(row, { fireAt: now });
        }
      }));
      log(outcome.status === 'failed' ? 'warn' : 'info', outcome.reason ?? outcome.status,
        now.getTime(), items.length);
    }
  }

  /**
   * Sends one claimed owner reminder occurrence (a task reminder or a calendar event alert) through the reminder outbox and
   * stores what happened on its schedule row. Returns false when the tick should stop.
   */
  async function deliverOwnerOccurrence(input: {
    schedule: OwnerReminderSchedule;
    finding: FindingInput;
    title: string;
    next: Date | null;
    now: Date;
    signal: AbortSignal;
    taskTitle?: string;
    targetHash?: string;
    eventAlert?: SystemPushRequest['eventAlert'];
    /** An event alert that ended without a device says so in Chat, instead of the task reminders' brain signal. */
    onUndelivered?: (miss: Extract<EventAlertMiss, 'no_subscription' | 'delivery_failed'>) => Promise<void>;
  }): Promise<boolean> {
    const schedules = options.ownerReminders!;
    const { schedule, next, now, signal } = input;
    const subscriptions = await options.pushStore.listSubscriptions(options.ownerObjectId);
    if (signal.aborted) return false;
    const stillClaimed = await schedules.get(schedule.id);
    if (stillClaimed?.state !== 'sending' || stillClaimed.claimToken !== schedule.claimToken) return true;
    const noCurrentRecipient = subscriptions.length === 0 && !await options.hasNativeRecipients?.();
    const item = await options.store.items.upsertFinding(input.finding);
    if (noCurrentRecipient && schedule.recipientCount === 0 && schedule.sendAttempts === 0) {
      await schedules.finishClaim(schedule.id, schedule.claimToken!, {
        state: next ? 'scheduled' : 'suppressed',
        ...(next ? { fireAt: next } : {}),
        itemId: item.id,
        lastFireAt: schedule.fireAt,
        reason: 'no_subscription',
        lastDelivery: 'suppressed',
        lastProvider: null,
        lastProviderOutcome: 'no_subscription',
        lastProviderStatusCode: null,
        recipientCount: 0,
        acceptedRecipientCount: 0,
        sendAttempts: 0,
      });
      if (!next) await input.onUndelivered?.('no_subscription');
      return true;
    }
    if (signal.aborted) return false;
    const latestClaim = await schedules.get(schedule.id);
    if (latestClaim?.state !== 'sending' || latestClaim.claimToken !== schedule.claimToken) return true;
    const outcome = await options.send({
      kind: 'owner_reminder',
      ownerRequested: true,
      count: 1,
      itemId: item.id,
      origin: 'proactive_reminder',
      details: [{ title: input.title, dueAt: null }],
      ...(input.eventAlert ? { eventAlert: input.eventAlert } : {}),
      ownerReminderDelivery: {
        ...(input.targetHash ? { targetHash: input.targetHash } : {}),
        scheduleId: schedule.id,
        claimToken: schedule.claimToken!,
        occurrenceAt: schedule.fireAt,
        notificationId: input.eventAlert ? eventAlertNotificationId(schedule) : ownerReminderNotificationId(schedule),
        expiresAt: new Date(now.getTime() + 60 * 60_000),
      },
    }, signal);
    if (outcome.status === 'sent') {
      await options.pushStore.updateItemDelivery(item.id, 'accepted', outcome.statusCode);
      const evidence = outcome.deliveryEvidence;
      await schedules.finishClaim(schedule.id, schedule.claimToken!, {
        state: schedule.cadence && next ? 'scheduled' : 'completed',
        reason: null,
        sendAttempts: evidence?.attemptCount ?? Math.max(1, schedule.sendAttempts + 1),
        nextAttemptAt: null,
        itemId: item.id,
        lastDelivery: 'provider_accepted',
        lastFireAt: schedule.fireAt,
        lastProvider: outcome.provider ?? (evidence ? 'apns' : null),
        lastProviderOutcome: outcome.providerOutcome ?? evidence?.providerOutcome ?? 'provider_accepted',
        lastProviderStatusCode: outcome.statusCode,
        recipientCount: evidence?.recipientCount ?? Math.max(outcome.accepted, outcome.attempted),
        acceptedRecipientCount: evidence?.acceptedRecipientCount ?? outcome.accepted,
        ...(next ? { fireAt: next } : {}),
        ...(input.taskTitle !== undefined ? { taskTitle: input.taskTitle } : {}),
      });
    } else if (outcome.status === 'failed') {
      await options.pushStore.updateItemDelivery(item.id, 'failed', outcome.statusCode);
      const evidence = outcome.deliveryEvidence;
      const sendAttempts = evidence?.attemptCount ??
        Math.min(255, schedule.sendAttempts + 1);
      const retryAt = evidence?.nextAttemptAt ??
        (outcome.reason === 'provider_unavailable' && sendAttempts < 2
          ? new Date(options.now().getTime() + retryDelayMs)
          : null);
      const suppressed = outcome.reason === 'apns_invalid_token' ||
        outcome.reason === 'registration_removed' ||
        outcome.reason === 'registration_expired' ||
        outcome.reason === 'delivery_expired';
      const reason = retryAt ? outcome.reason : outcome.reason === 'retry_exhausted' ||
        outcome.reason === 'provider_unavailable' && sendAttempts >= 2
        ? 'retries_exhausted'
        : outcome.reason === 'delivery_expired' ? 'missed_time' : outcome.reason;
      const providerOutcome = outcome.providerOutcome ?? (
        outcome.reason === 'retry_exhausted' ? 'retry_exhausted' :
          outcome.reason === 'delivery_evidence_unavailable' ? 'delivery_evidence_unavailable' :
          outcome.reason === 'delivery_expired' ? 'delivery_expired' :
          outcome.reason === 'apns_invalid_token' ? 'apns_invalid_token' :
            outcome.reason === 'registration_removed' ? 'registration_removed' :
              outcome.reason === 'registration_expired' ? 'registration_expired' :
                outcome.reason === 'provider_rejected' ? 'provider_rejected' :
                  outcome.reason === 'provider_unavailable' ? 'provider_unavailable' :
                    'delivery_failed'
      );
      const recipientCount = evidence?.recipientCount ?? Math.max(outcome.attempted, 0);
      const acceptedRecipientCount = evidence?.acceptedRecipientCount ?? outcome.accepted;
      const finished = await schedules.finishClaim(schedule.id, schedule.claimToken!, {
        state: retryAt ? 'retrying' : suppressed ? 'suppressed' : 'failed',
        reason,
        sendAttempts,
        nextAttemptAt: retryAt,
        itemId: item.id,
        lastDelivery: retryAt ? 'retrying' : suppressed ? 'suppressed' : 'failed',
        lastProvider: outcome.provider ?? (evidence ? 'apns' : null),
        lastProviderOutcome: providerOutcome,
        lastProviderStatusCode: outcome.statusCode,
        recipientCount,
        acceptedRecipientCount,
      });
      // A retry is not the end of delivery. Once the row says it ended without a device, the brain is told, once; an
      // event alert says so in Chat instead.
      if (finished && !retryAt && input.onUndelivered) {
        await input.onUndelivered('delivery_failed');
      } else if (finished && !retryAt) {
        await reportDeliveryFailed({
          scheduleId: schedule.id,
          occurrenceAt: schedule.fireAt,
          title: input.title,
          reason,
          providerOutcome,
          attempts: sendAttempts,
          recipients: recipientCount,
          accepted: acceptedRecipientCount,
        });
      }
    } else if (outcome.reason === 'no_subscription') {
      const finished = await schedules.finishClaim(schedule.id, schedule.claimToken!, {
        state: next ? 'scheduled' : 'suppressed',
        ...(next ? {fireAt: next} : {}),
        lastFireAt: schedule.fireAt,
        reason: 'no_subscription',
        lastDelivery: 'suppressed',
        lastProvider: outcome.provider ?? null,
        lastProviderOutcome: 'no_subscription',
        lastProviderStatusCode: outcome.statusCode,
        recipientCount: 0,
        acceptedRecipientCount: 0,
        sendAttempts: outcome.deliveryEvidence?.attemptCount ?? schedule.sendAttempts,
        itemId: item.id,
      });
      if (finished && !next) await input.onUndelivered?.('no_subscription');
    }
    return !signal.aborted;
  }

  /**
   * Alerts before calendar events (#2413): each one reads its event again and goes out only while it is unchanged. The
   * reads share one budget well inside the claim lease; an alert the budget did not reach is handed back for the next tick.
   * A delivered alert writes nothing to Chat; a missed or undelivered one leaves one short Chat line.
   */
  async function processEventAlerts(claimed: readonly OwnerReminderSchedule[], now: Date, signal: AbortSignal): Promise<void> {
    const schedules = options.ownerReminders!;
    const alerts = options.eventAlerts;
    const deadline = now.getTime() + eventCheckBudgetMs;
    // An unreadable setting is neither on nor off: the alert waits briefly like an unreadable event.
    const enabled = alerts === undefined ? false : await alerts.enabled().catch(() => undefined);
    const tell = async (schedule: OwnerReminderSchedule, event: Parameters<typeof eventAlertText>[0], miss: EventAlertMiss) => {
      try {
        await options.store.items.upsertFinding(eventAlertFinding(schedule, eventAlertText(event, now), event, now, miss));
      } catch {
        log('warn', 'event_alert_chat_unavailable', options.now().getTime());
      }
    };
    const stored = (schedule: OwnerReminderSchedule, details: CalendarEventAlertDetails) => ({
      title: schedule.taskTitle, place: details.place, start: details.eventStart, allDay: details.allDay,
    });
    const waitBriefly = async (schedule: OwnerReminderSchedule, details: CalendarEventAlertDetails | null) => {
      const verifyAttempts = Math.min(255, schedule.verifyAttempts + 1);
      const finished = await schedules.finishClaim(schedule.id, schedule.claimToken!, {
        state: verifyAttempts < 3 ? 'retrying' : 'suppressed',
        reason: verifyAttempts < 3 ? 'event_unavailable' : 'verification_exhausted',
        verifyAttempts,
        ...(verifyAttempts < 3 ? { nextAttemptAt: new Date(now.getTime() + eventCheckRetryMs) } : { lastDelivery: 'suppressed' as const }),
      });
      if (finished && verifyAttempts >= 3 && details) await tell(schedule, stored(schedule, details), 'verification_exhausted');
    };
    for (const schedule of claimed) {
      if (signal.aborted) return;
      const remaining = deadline - options.now().getTime();
      if (remaining <= 1_000) {
        // Out of budget: back to the queue at once, with its counters, before the claim lease runs out.
        await schedules.finishClaim(schedule.id, schedule.claimToken!, { state: 'retrying', nextAttemptAt: options.now() });
        continue;
      }
      const current = await schedules.get(schedule.id);
      if (current?.state !== 'sending' || current.claimToken !== schedule.claimToken) continue;
      if (enabled === undefined) {
        await waitBriefly(schedule, await alerts!.store.calendarEventAlert(schedule.id));
        continue;
      }
      const details = enabled ? await alerts!.store.calendarEventAlert(schedule.id) : null;
      if (!enabled || !details) {
        await schedules.finishClaim(schedule.id, schedule.claimToken!, {
          state: 'cancelled', reason: enabled ? 'event_changed' : 'alerts_off',
        });
        continue;
      }
      if (now.getTime() >= details.eventStart.getTime()) {
        // Late past the start is not an alert any more; the row says it was missed and Chat says so once.
        if (await schedules.finishClaim(schedule.id, schedule.claimToken!, {
          state: 'suppressed', reason: 'missed_time', lastDelivery: 'suppressed',
        })) await tell(schedule, stored(schedule, details), 'missed_time');
        continue;
      }
      const check = await alerts!.check(details, AbortSignal.any([signal, AbortSignal.timeout(Math.min(verifyTimeoutMs, remaining))]));
      if (signal.aborted) return;
      if (check.state === 'changed') {
        await schedules.finishClaim(schedule.id, schedule.claimToken!, { state: 'cancelled', reason: 'event_changed' });
        continue;
      }
      if (check.state === 'unavailable') {
        // Without a fresh read the alert could name an old time, so it waits briefly and is not sent unchecked.
        await waitBriefly(schedule, details);
        continue;
      }
      const text = eventAlertText(check, now);
      if (!await deliverOwnerOccurrence({
        schedule,
        finding: eventAlertFinding(schedule, text, check, now),
        title: text.title,
        next: null,
        now,
        signal,
        eventAlert: { ...text, calendarId: details.calendarId, eventId: details.eventId },
        onUndelivered: (miss) => tell(schedule, check, miss),
      })) return;
    }
  }

  async function processOwnerDue(now: Date, signal: AbortSignal): Promise<void> {
    const schedules = options.ownerReminders;
    if (!schedules) return;
    const claimed = await schedules.claimDue(now, maxDueRows, ownerClaimLeaseMs);
    if (claimed.length === 0) return;
    const active = claimed.filter((schedule) =>
      schedule.cadence !== null || now.getTime() - schedule.fireAt.getTime() <= 7 * 24 * 60 * 60_000);
    const missed = claimed.filter((schedule) => !active.includes(schedule));
    await Promise.all(missed.map((schedule) => schedules.finishClaim(schedule.id, schedule.claimToken!, {
      state: 'suppressed',
      reason: 'missed_time',
      lastDelivery: 'suppressed',
    })));
    if (active.length === 0 || signal.aborted) return;
    // Task reminders go first, so a slow calendar read never delays them.
    const tasks = active.filter(({ kind }) => kind !== 'calendar_event');
    const eventAlerts = active.filter(({ kind }) => kind === 'calendar_event');
    if (tasks.length > 0) await processOwnerTasks(tasks, now, signal);
    if (eventAlerts.length > 0 && !signal.aborted) await processEventAlerts(eventAlerts, now, signal);
  }

  async function processOwnerTasks(tasks: readonly OwnerReminderSchedule[], now: Date, signal: AbortSignal): Promise<void> {
    const schedules = options.ownerReminders!;

    let todos: Awaited<ReturnType<typeof readVaultTasks>>;
    try {
      todos = await readTodos(options.vault, signal);
    } catch {
      if (signal.aborted) return;
      await Promise.all(tasks.map((schedule) => {
        const verifyAttempts = Math.min(255, schedule.verifyAttempts + 1);
        return schedules.finishClaim(schedule.id, schedule.claimToken!, {
          state: verifyAttempts < 3 ? 'retrying' : 'suppressed',
          reason: verifyAttempts < 3 ? 'task_unavailable' : 'verification_exhausted',
          verifyAttempts,
          ...(verifyAttempts < 3
            ? { nextAttemptAt: new Date(now.getTime() + retryDelayMs) }
            : {}),
        });
      }));
      return;
    }

    for (const schedule of tasks) {
      if (signal.aborted) return;
      const current = await schedules.get(schedule.id);
      if (current?.state !== 'sending' || current.claimToken !== schedule.claimToken) continue;
      const matches = todos.filter(({ taskIdentity }) => taskIdentity === schedule.taskIdentity);
      if (matches.length !== 1) {
        await schedules.finishClaim(schedule.id, schedule.claimToken!, {
          state: 'cancelled',
          reason: matches.length === 0 ? 'task_missing' : 'task_ambiguous',
        });
        continue;
      }
      const [task] = matches;
      if (task!.done) {
        await schedules.finishClaim(schedule.id, schedule.claimToken!, {
          state: 'cancelled', reason: 'task_completed',
        });
        continue;
      }
      const targetHash = reminderTarget(matches);
      if (schedule.snoozeTarget && schedule.snoozeTarget !== targetHash) {
        await schedules.finishClaim(schedule.id, schedule.claimToken!, { state: 'cancelled', reason: 'rescheduled' });
        continue;
      }
      if (!await deliverOwnerOccurrence({
        schedule,
        targetHash,
        finding: ownerReminderFinding(schedule, task!, now),
        title: reminderTitle(task!.text),
        next: nextOwnerOccurrence(schedule, now),
        now,
        signal,
        ...(task!.text !== schedule.taskTitle ? { taskTitle: task!.text } : {}),
      })) return;
    }
  }

  async function runTick(): Promise<void> {
    if (stopped || controller.signal.aborted) return;
    const signal = AbortSignal.any([controller.signal, preferenceController.signal]);
    let startedAt = Date.now();
    try {
      const now = options.now();
      startedAt = now.getTime();
      if (nextWakeAt === null || nextWakeAt.getTime() > now.getTime()) return;
      await processDue(now, signal);
      if (!stopped && !controller.signal.aborted) {
        const [automatic, explicit] = await Promise.all([
          options.reminders.earliestPendingFireAt(),
          options.ownerReminders?.earliestFireAt() ?? Promise.resolve(null),
        ]);
        nextWakeAt = automatic === null ? explicit
          : explicit === null ? automatic
            : automatic.getTime() <= explicit.getTime() ? automatic : explicit;
      }
    } catch {
      if (!signal.aborted) backoff('internal_error', startedAt);
    }
  }

  function tick(): Promise<void> {
    if (!ticking) {
      const current = runTick().finally(() => { ticking = undefined; });
      ticking = current;
    }
    return ticking;
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick().finally(schedule);
    }, tickIntervalMs);
    timer.unref();
  }

  return {
    start(): Promise<void> {
      startup ??= (async () => {
        try {
          const [automatic, explicit] = await Promise.all([
            options.reminders.earliestPendingFireAt(),
            options.ownerReminders?.earliestFireAt() ?? Promise.resolve(null),
          ]);
          nextWakeAt = automatic === null ? explicit
            : explicit === null ? automatic
              : automatic.getTime() <= explicit.getTime() ? automatic : explicit;
        } catch {
          backoff('startup_read_failed', Date.now());
        }
        schedule();
      })();
      return startup;
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      controller.abort('shutdown');
      preferenceController.abort('shutdown');
      unsubscribePreferences();
      await startup?.catch(() => {});
      await ticking?.catch(() => {});
    },
    tick,
    considerFireAt,
    get nextWakeAt() { return nextWakeAt ? new Date(nextWakeAt) : null; },
  };
}
