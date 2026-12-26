import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryProactiveStore } from './store.js';
import { createMemoryProactiveReminderStore } from './reminder-store.js';
import { createMemoryOwnerReminderStore, type OwnerReminderDeliverySummary } from './owner-reminder-store.js';
import { createReminderTicker, type ReminderTickerLogger } from './reminder-ticker.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { createVaultModule } from '../vault/index.js';
import { answerReminder, type ReminderAction, type ReminderActions } from './reminder-actions.js';
import { reminderTarget, taskReminderKey } from './reminders.js';
import { readVaultTasks } from './todo-discovery.js';
import type { SystemPushOutcome, SystemPushRequest } from './push-delivery.js';
import { createMemoryEventQueueStore } from './events/event-queue.js';
import type { ProactiveEventInput, ProactiveEventSink } from './events/types.js';
import { checkEventAlert, createCalendarEventAlertPlanner } from './calendar-event-alerts.js';
import { GoogleApiError, type GoogleApiClient } from '../google/api-client.js';

const owner = randomUUID();
const title = 'Send the final draft';

function taskVault(done = false, stableId = 'owner-ticker-task') {
  const path = 'Personal/Tasks.md';
  const content = `- [${done ? 'x' : ' '}] ${title} 🆔 ${stableId}`;
  return {
    tree: async () => [{ path, sha: 'task-sha', size: Buffer.byteLength(content) }],
    read: async () => ({ path, sha: 'task-sha', content }),
  };
}

const acceptedEvidence: OwnerReminderDeliverySummary = {
  evidenceAvailable: true,
  recipientCount: 1,
  acceptedRecipientCount: 1,
  pendingRecipientCount: 0,
  attemptCount: 1,
  providerOutcome: 'provider_accepted',
  providerStatusCode: 200,
  nextAttemptAt: null,
};

async function setup(options: {
  now: Date;
  recipients?: boolean;
  outcome?: SystemPushOutcome;
  done?: boolean;
  stableId?: string;
  taskIdentity?: string;
  events?: ProactiveEventSink;
  logger?: ReminderTickerLogger;
}) {
  const clock = { at: new Date(options.now) };
  const current = () => new Date(clock.at);
  const proactive = createMemoryProactiveStore(owner, current);
  const reminders = createMemoryProactiveReminderStore(owner);
  const ownerReminders = createMemoryOwnerReminderStore();
  const vault = taskVault(options.done, options.stableId);
  const [task] = await readVaultTasks(vault as never, AbortSignal.timeout(1_000));
  const { schedule } = await ownerReminders.create({
    idempotencyKey: 'a'.repeat(64),
    taskIdentity: options.taskIdentity ?? task!.taskIdentity,
    taskTitle: title,
    fireAt: options.now,
    localTime: '11:00',
    anchorDate: null,
    cadence: null,
    untilTaskDone: false,
  }, new Date(options.now.getTime() - 300_000));
  const pushes: SystemPushRequest[] = [];
  const send = vi.fn(async (request: SystemPushRequest) => {
    pushes.push(request);
    return options.outcome ?? {
      status: 'sent',
      reason: null,
      attempted: 1,
      accepted: 1,
      statusCode: 200,
      deliveryEvidence: acceptedEvidence,
      providerOutcome: 'provider_accepted',
    };
  });
  const updateItemDelivery = vi.fn(async () => {});
  const hasRecipients = vi.fn(async () => options.recipients !== false);
  const ticker = createReminderTicker({
    store: proactive,
    reminders,
    ownerReminders,
    vault: vault as never,
    updateItemDelivery,
    hasRecipients,
    send,
    ...(options.events ? { events: options.events } : {}),
    ...(options.logger ? { logger: options.logger } : {}),
    now: current,
  });
  await ticker.start();
  return {
    ticker,
    proactive,
    ownerReminders,
    schedule,
    pushes,
    hasRecipients,
    send,
    updateItemDelivery,
    advance: (milliseconds: number) => { clock.at = new Date(clock.at.getTime() + milliseconds); },
  };
}

describe('reminder answers', () => {
  async function fixture(automatic = false, duplicate = false) {
    const path = 'Personal/Tasks.md';
    const line = '- [ ] Review draft ⏫ 📅 2026-03-28 🕒 15:00';
    const content = duplicate ? line + '\n' + line : line;
    const vault = createMemoryVault();
    vault.seed(path, content);
    const tasks = await readVaultTasks(vault, AbortSignal.timeout(1000));
    const task = tasks[0]!;
    const row: ReminderAction = {
      targetHash: reminderTarget(tasks), outcome: null, fireAt: null,
      taskIdentity: automatic ? null : task.taskIdentity,
      reminderKey: automatic ? taskReminderKey(task)! : null,
      dueAt: automatic ? new Date(task.dueAt!) : null,
    };
    const actions: ReminderActions = {
      prepare: async () => undefined,
      read: async () => ({ ...row }),
      claim: async (_id, outcome, fireAt) => {
        if (row.outcome) return undefined;
        Object.assign(row, { outcome, fireAt });
        return { fireAt };
      },
      finish: async (_id, outcome) => { row.outcome = outcome; },
    };
    const complete = vi.fn(createVaultModule({
      client: vault, indexStore: createVaultIndexFake(), memoryStore: { getSourceMessage: vi.fn() },
    }).completeReminderTask);
    const wake = vi.fn();
    const id = randomUUID();
    const options = { actions, vault, complete, wake, now: () => new Date('2026-03-28T20:30:00Z') };
    return { task, complete, wake, options, id, line };
  }

  it('completes one exact line once across devices and refuses later snoozes', async () => {
    const { options, task, complete, id, wake, line } = await fixture();
    options.vault.seed(task.path, '- [ ] Another task\n' + line);
    await Promise.all([answerReminder(options, id, 'done'), answerReminder(options, id, 'done')]);
    expect(complete).toHaveBeenCalledExactlyOnceWith({
      path: task.path, line: task.line + 1, version: task.version, text: task.text, done: true,
    }, expect.any(AbortSignal));
    expect(options.vault.files.get(task.path)).toContain('- [x] Review draft');
    expect(await answerReminder(options, id, 'tomorrow')).toEqual({ status: 'already_done' });
    expect(wake).not.toHaveBeenCalled();
  });

  it('keeps the first snooze across retries, including overnight one-hour snoozes and the spring clock change', async () => {
    for (const [decision, at] of [['in_one_hour', '2026-03-28T21:30:00.000Z'], ['tomorrow', '2026-03-29T05:00:00.000Z']] as const) {
      const { options, complete, id, wake } = await fixture(true);
      const result = await answerReminder(options, id, decision);
      expect(result).toEqual({ status: 'moved', fireAt: at });
      expect(await answerReminder(options, id, 'done')).toEqual(result);
      expect(wake).toHaveBeenCalledExactlyOnceWith(new Date(at));
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it('delivers a snooze on the same finding after an unrelated task is inserted above it', async () => {
    const { options, id, line, task } = await fixture(true);
    const originalKey = taskReminderKey(task)!;
    const target = reminderTarget([task]);
    let at = new Date('2026-03-28T13:00:00Z');
    const now = () => at;
    const store = createMemoryProactiveStore(owner, now);
    const reminders = createMemoryProactiveReminderStore(owner);
    const original = { reminderKey: originalKey, fireAt: at, title: task.text, dueAt: new Date(task.dueAt!),
      deadlineAlertKey: 'b'.repeat(32), plannedRunId: null };
    await reminders.plan([original], at);
    const send = vi.fn<(request: SystemPushRequest) => Promise<SystemPushOutcome>>(async () =>
      ({ status: 'sent' as const, reason: null, attempted: 1, accepted: 1, statusCode: 200 }));
    const ticker = createReminderTicker({
      now, store, reminders, vault: options.vault, send,
      updateItemDelivery: async () => {},
      hasRecipients: async () => true, ledger: { get: async () => undefined },
    });
    try {
      await ticker.start();
      await ticker.tick();
      const answer = await answerReminder({ ...options, now: () => new Date('2026-03-28T23:30:00Z') }, id, 'tomorrow');
      expect(answer.fireAt).toBe('2026-03-29T05:00:00.000Z');
      at = new Date(answer.fireAt!);
      const snooze = { ...original, reminderKey: 'a'.repeat(32), originalKey, snoozeTarget: target, fireAt: at };
      await reminders.plan([snooze], at);
      options.vault.seed(task.path, '- [ ] Another task\n' + line);
      reminders.countSent = async () => 8;
      ticker.considerFireAt(at);
      await ticker.tick();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]![0].itemId).toBe(send.mock.calls[0]![0].itemId);
      expect(reminders.snapshot().map(row => row.state)).toEqual(['sent', 'sent']);
    } finally { await ticker.stop(); }
  });

  it('never promotes an ambiguous, changed or missing task to a completion', async () => {
    const ambiguous = await fixture(true, true);
    expect(await answerReminder(ambiguous.options, ambiguous.id, 'done')).toEqual({ status: 'stopped' });
    expect(ambiguous.complete).not.toHaveBeenCalled();
    const { options, complete, task, id, line } = await fixture(true);
    options.vault.seed(task.path, line.replace('⏫', '🔼'));
    expect(await answerReminder(options, id, 'in_one_hour')).toEqual({ status: 'changed' });
    options.vault.seed(task.path, line.replace('[ ]', '[x]'));
    expect(await answerReminder(options, id, 'done')).toEqual({ status: 'already_done' });
    options.vault.seed(task.path, '');
    expect(await answerReminder(options, id, 'done')).toEqual({ status: 'gone' });
    expect(complete).not.toHaveBeenCalled();
    expect(options.wake).not.toHaveBeenCalled();
  });
});

describe('owner reminder ticker delivery boundary', () => {
  it('fires an explicit reminder during quiet hours and records provider acceptance separately', async () => {
    const fixture = await setup({ now: new Date('2026-11-20T21:00:00.000Z') });
    try {
      await fixture.ticker.tick();
      expect(fixture.send).toHaveBeenCalledTimes(1);
      const findings = await fixture.proactive.items.list('all', 10, fixture.schedule.fireAt);
      expect(findings[0]?.evidence[0]?.task).toMatchObject({path:'Personal/Tasks.md',version:expect.any(String)});
      expect(fixture.pushes[0]).toMatchObject({
        kind: 'owner_reminder',
        ownerRequested: true,
        ownerReminderDelivery: {
          scheduleId: fixture.schedule.id,
          occurrenceAt: fixture.schedule.fireAt,
        },
      });
      expect(fixture.pushes[0]?.ownerReminderDelivery?.notificationId)
        .toMatch(/^reminder-[a-f0-9]{48}$/u);
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({
        state: 'completed',
        reason: null,
        sendAttempts: 1,
        lastDelivery: 'provider_accepted',
        lastProviderOutcome: 'provider_accepted',
        lastProviderStatusCode: 200,
        recipientCount: 1,
        acceptedRecipientCount: 1,
        nextAttemptAt: null,
      });
      expect(fixture.updateItemDelivery).toHaveBeenCalledWith(
        expect.any(String),
        'accepted',
        200,
      );
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('keeps the original fire time while persisting a bounded next retry', async () => {
    const fireAt = new Date('2026-11-20T10:00:00.000Z');
    const retryAt = new Date('2026-11-20T10:05:00.000Z');
    const fixture = await setup({
      now: fireAt,
      outcome: {
        status: 'failed',
        reason: 'provider_unavailable',
        attempted: 1,
        accepted: 0,
        statusCode: 503,
        providerOutcome: 'provider_unavailable',
        deliveryEvidence: {
          evidenceAvailable: true,
          recipientCount: 1,
          acceptedRecipientCount: 0,
          pendingRecipientCount: 1,
          attemptCount: 1,
          providerOutcome: 'provider_unavailable',
          providerStatusCode: 503,
          nextAttemptAt: retryAt,
        },
      },
    });
    try {
      await fixture.ticker.tick();
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({
        state: 'retrying',
        fireAt,
        nextAttemptAt: retryAt,
        sendAttempts: 1,
        reason: 'provider_unavailable',
        lastDelivery: 'retrying',
        lastProviderOutcome: 'provider_unavailable',
        lastProviderStatusCode: 503,
      });
      expect(fixture.ticker.nextWakeAt).toEqual(retryAt);
      fixture.hasRecipients.mockRejectedValue(new Error('browser unavailable after phone unregistered'));
      fixture.send.mockResolvedValueOnce({
        status: 'sent', reason: null, attempted: 0, accepted: 1, statusCode: 200, deliveryEvidence: acceptedEvidence,
      });
      fixture.advance(retryAt.getTime() - fireAt.getTime());
      await fixture.ticker.tick();
      expect(fixture.hasRecipients).toHaveBeenCalledTimes(1);
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({
        state: 'completed', lastDelivery: 'provider_accepted', itemId: fixture.pushes[0]!.itemId,
      });
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('records task disappearance and no-recipient outcomes without invoking APNs', async () => {
    const missing = await setup({
      now: new Date('2026-11-20T10:00:00.000Z'),
      stableId: 'owner-ticker-task',
      taskIdentity: 'f'.repeat(64),
    });
    try {
      await missing.ticker.tick();
      expect(await missing.ownerReminders.get(missing.schedule.id)).toMatchObject({
        state: 'cancelled',
        reason: 'task_missing',
      });
      expect(missing.send).not.toHaveBeenCalled();
    } finally {
      await missing.ticker.stop();
    }

    const noRecipient = await setup({
      now: new Date('2026-11-20T10:30:00.000Z'),
      recipients: false,
    });
    try {
      await noRecipient.ticker.tick();
      expect(await noRecipient.ownerReminders.get(noRecipient.schedule.id)).toMatchObject({
        state: 'suppressed',
        reason: 'no_subscription',
        lastDelivery: 'suppressed',
        lastProviderOutcome: 'no_subscription',
        recipientCount: 0,
        sendAttempts: 0,
      });
      expect(noRecipient.send).not.toHaveBeenCalled();
      expect(await noRecipient.ownerReminders.hasTaskReminderNear(
        noRecipient.schedule.taskIdentity, noRecipient.schedule.fireAt, 5 * 60_000,
      )).toBe(true);
    } finally {
      await noRecipient.ticker.stop();
    }
  });
});

describe('owner reminder delivery failure signal', () => {
  const fireAt = new Date('2026-11-20T10:00:00.000Z');
  const retryAt = new Date(fireAt.getTime() + 300_000);
  const evidence = (overrides: Partial<OwnerReminderDeliverySummary>): OwnerReminderDeliverySummary => ({
    evidenceAvailable: true,
    recipientCount: 1,
    acceptedRecipientCount: 0,
    pendingRecipientCount: 0,
    attemptCount: 1,
    providerOutcome: 'provider_rejected',
    providerStatusCode: 400,
    nextAttemptAt: null,
    ...overrides,
  });
  const rejected: SystemPushOutcome = {
    status: 'failed',
    reason: 'provider_rejected',
    attempted: 1,
    accepted: 0,
    statusCode: 400,
    providerOutcome: 'provider_rejected',
    deliveryEvidence: evidence({}),
  };
  const unavailable: SystemPushOutcome = {
    status: 'failed',
    reason: 'provider_unavailable',
    attempted: 1,
    accepted: 0,
    statusCode: 503,
    providerOutcome: 'provider_unavailable',
    deliveryEvidence: evidence({
      pendingRecipientCount: 1, providerOutcome: 'provider_unavailable', providerStatusCode: 503, nextAttemptAt: retryAt,
    }),
  };
  const queueSink = () => {
    const queue = createMemoryEventQueueStore();
    const inserted: boolean[] = [];
    const sink = {
      enqueue: vi.fn(async (event: ProactiveEventInput) => { inserted.push((await queue.enqueue(event, fireAt)).inserted); }),
    };
    return { queue, inserted, sink };
  };

  it('tells the queue once when delivery ended without a device, with the reminder as identity', async () => {
    const { queue, sink } = queueSink();
    const fixture = await setup({ now: fireAt, outcome: rejected, events: sink });
    try {
      await fixture.ticker.tick();
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({ state: 'failed', reason: 'provider_rejected' });
      expect(sink.enqueue).toHaveBeenCalledTimes(1);
      const [event] = await queue.claim(fireAt, 10, 60_000);
      expect(event).toMatchObject({
        source: 'reminder',
        kind: 'reminder.delivery_failed',
        identity: `reminder:${fixture.schedule.id}`,
        detail: {
          evidenceSources: ['todos'],
          reminderId: fixture.schedule.id,
          occurrenceAt: fireAt.toISOString(),
          reason: 'provider_rejected',
          providerOutcome: 'provider_rejected',
          attempts: 1,
          recipients: 1,
          accepted: 0,
        },
      });
      expect(event!.summary).toContain(title);
      expect(event!.summary.length).toBeLessThanOrEqual(400);

      // Nothing claims the failed reminder again, and the same failure offered twice is one event.
      await fixture.ticker.tick();
      expect(sink.enqueue).toHaveBeenCalledTimes(1);
      expect((await queue.enqueue(sink.enqueue.mock.calls[0]![0], fireAt)).inserted).toBe(false);
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('waits for the retry to fail as well before it says so', async () => {
    const { sink } = queueSink();
    const fixture = await setup({ now: fireAt, outcome: unavailable, events: sink });
    try {
      await fixture.ticker.tick();
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({ state: 'retrying' });
      expect(sink.enqueue).not.toHaveBeenCalled();

      fixture.advance(300_000);
      fixture.send.mockResolvedValueOnce({
        ...unavailable,
        reason: 'retry_exhausted',
        providerOutcome: 'retry_exhausted',
        deliveryEvidence: evidence({
          attemptCount: 2, providerOutcome: 'retry_exhausted', providerStatusCode: 503,
        }),
      });
      await fixture.ticker.tick();
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({
        state: 'failed', reason: 'retries_exhausted', sendAttempts: 2,
      });
      expect(sink.enqueue).toHaveBeenCalledTimes(1);
      expect(sink.enqueue.mock.calls[0]![0].detail).toMatchObject({ reason: 'retries_exhausted', attempts: 2 });
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('stays quiet when the push was accepted or there was no device to try', async () => {
    const accepted = queueSink();
    const sent = await setup({ now: fireAt, events: accepted.sink });
    const none = queueSink();
    const noDevice = await setup({ now: fireAt, recipients: false, events: none.sink });
    try {
      await sent.ticker.tick();
      await noDevice.ticker.tick();
      expect(await sent.ownerReminders.get(sent.schedule.id)).toMatchObject({ state: 'completed' });
      expect(await noDevice.ownerReminders.get(noDevice.schedule.id)).toMatchObject({ state: 'suppressed', reason: 'no_subscription' });
      expect(accepted.sink.enqueue).not.toHaveBeenCalled();
      expect(none.sink.enqueue).not.toHaveBeenCalled();
    } finally {
      await sent.ticker.stop();
      await noDevice.ticker.stop();
    }
  });

  it('logs a signal it could not queue and leaves the delivery result as it was', async () => {
    const warn = vi.fn();
    const fixture = await setup({
      now: fireAt,
      outcome: rejected,
      events: { enqueue: vi.fn(async () => { throw new Error('queue down'); }) },
      logger: { warn },
    });
    try {
      await fixture.ticker.tick();
      expect(await fixture.ownerReminders.get(fixture.schedule.id)).toMatchObject({ state: 'failed', reason: 'provider_rejected' });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'delivery_failed_event_unavailable' }),
        'proactive.reminder_tick',
      );
    } finally {
      await fixture.ticker.stop();
    }
  });
});

describe('calendar event alerts (#2413)', () => {
  type FakeEvent = Record<string, unknown> & { id: string };
  const timed = (id: string, start: string, overrides: number[] | 'default', extra: Record<string, unknown> = {}): FakeEvent => ({
    id, status: 'confirmed', summary: `**Planning** ${id}`, location: 'Room 4',
    start: { dateTime: start }, end: { dateTime: new Date(Date.parse(start) + 30 * 60_000).toISOString() },
    reminders: overrides === 'default' ? { useDefault: true }
      : { useDefault: false, overrides: overrides.map((minutes) => ({ method: 'popup', minutes })) },
    ...extra,
  });

  function eventAlertSetup(now: string) {
    const clock = { at: new Date(now) };
    const current = () => new Date(clock.at);
    const settings = { eventAlerts: true };
    const calendar = new Map<string, FakeEvent>();
    const team = new Map<string, FakeEvent>();
    const unreadable = new Set<string>();
    const request = vi.fn(async (_api: string, path: string) => {
      if (path.startsWith('/users/me/calendarList?')) {
        return { items: [
          { id: 'team', selected: true, accessRole: 'reader' },
          // The main calendar's real id is the owner's address; it is read and stored as `primary`.
          { id: 'owner@example.com', primary: true, selected: true, accessRole: 'owner',
            defaultReminders: [{ method: 'popup', minutes: 30 }, { method: 'email', minutes: 60 }] },
        ] };
      }
      const list = /^\/calendars\/(primary|team)\/events(?:\/([^?]+))?\?/u.exec(path);
      if (!list || unreadable.has(list[2] ? 'single' : list[1]!)) throw new GoogleApiError('unavailable', 503);
      const events = list[1] === 'team' ? team : calendar;
      if (!list[2]) return { timeZone: 'Europe/Copenhagen', items: [...events.values()] };
      const event = events.get(decodeURIComponent(list[2]));
      if (!event) throw new GoogleApiError('not-found', 404);
      return event;
    });
    const google = { request } as unknown as GoogleApiClient;
    const proactive = createMemoryProactiveStore(owner, current);
    const upsertFinding = vi.spyOn(proactive.items, 'upsertFinding');
    const store = createMemoryOwnerReminderStore();
    const pushes: SystemPushRequest[] = [];
    const ticker = createReminderTicker({
      store: proactive,
      reminders: createMemoryProactiveReminderStore(owner),
      ownerReminders: store,
      vault: taskVault() as never,
      updateItemDelivery: vi.fn(async () => {}),
      hasRecipients: async () => true,
      send: vi.fn(async (pushed: SystemPushRequest) => {
        pushes.push(pushed);
        return { status: 'sent' as const, reason: null, attempted: 1, accepted: 1, statusCode: 200,
          deliveryEvidence: acceptedEvidence, providerOutcome: 'provider_accepted' as const };
      }),
      eventAlerts: {
        store,
        enabled: async () => settings.eventAlerts,
        check: (details, signal) => checkEventAlert(google, details, signal),
      },
      now: current,
    });
    const planner = () => createCalendarEventAlertPlanner({
      google, store, enabled: async () => settings.eventAlerts, now: current, onPlanned: ticker.considerFireAt,
    });
    const alerts = () => store.snapshot().filter(({ kind }) => kind === 'calendar_event');
    return {
      ticker, planner, store, calendar, team, unreadable, request, settings, pushes, alerts, upsertFinding,
      at: async (instant: string) => { clock.at = new Date(instant); await ticker.tick(); },
    };
  }

  it('alerts once per occurrence at its own reminder time, follows a move and never alerts for a deleted, declined or cancelled event', async () => {
    const fixture = eventAlertSetup('2026-12-11T08:00:00.000Z');
    const { calendar } = fixture;
    calendar.set('a1', timed('a1', '2026-12-11T09:00:00.000Z', [10]));
    calendar.set('gone', timed('gone', '2026-12-11T09:30:00.000Z', [10]));
    calendar.set('declined', timed('declined', '2026-12-11T09:40:00.000Z', [10], { attendees: [{ self: true, responseStatus: 'declined' }] }));
    calendar.set('cancelled', timed('cancelled', '2026-12-11T09:45:00.000Z', [10], { status: 'cancelled' }));
    calendar.set('allday', { id: 'allday', status: 'confirmed', summary: 'Holiday', start: { date: '2026-12-12' }, end: { date: '2026-12-13' }, reminders: { useDefault: true } });
    // Two occurrences of a repeating event, as Google expands them; they use the calendar's default popup reminder.
    calendar.set('series_20261211T120000Z', timed('series_20261211T120000Z', '2026-12-11T12:00:00.000Z', 'default'));
    calendar.set('series_20261212T070000Z', timed('series_20261212T070000Z', '2026-12-12T07:00:00.000Z', 'default'));
    await fixture.ticker.start();
    try {
      // Overlapping runs and a restart plan each alert once.
      const first = fixture.planner();
      await Promise.all([first.run(), first.run()]);
      expect(await fixture.planner().run()).toMatchObject({ state: 'planned', planned: 0, googleReads: 3 });
      expect(fixture.alerts().map(({ fireAt }) => fireAt.toISOString()).sort()).toEqual([
        '2026-12-11T08:50:00.000Z', '2026-12-11T09:20:00.000Z', '2026-12-11T11:30:00.000Z', '2026-12-12T06:30:00.000Z',
      ]);

      calendar.set('a1', timed('a1', '2026-12-11T10:00:00.000Z', [10]));
      calendar.delete('gone');
      expect(await fixture.planner().run()).toMatchObject({ planned: 1, cancelled: 2 });

      await fixture.at('2026-12-11T08:50:00.000Z');
      await fixture.at('2026-12-11T09:20:00.000Z');
      expect(fixture.pushes).toHaveLength(0);
      await fixture.at('2026-12-11T09:50:00.000Z');
      await fixture.at('2026-12-11T09:51:00.000Z');
      expect(fixture.pushes).toHaveLength(1);
      expect(fixture.pushes[0]).toMatchObject({
        kind: 'owner_reminder', ownerRequested: true,
        eventAlert: { title: 'Planning a1', body: 'Starts at 11:00 · Room 4', calendarId: 'primary', eventId: 'a1' },
      });
      expect(fixture.pushes[0]?.ownerReminderDelivery?.notificationId).toMatch(/^event-alert-[a-f0-9]{48}$/u);

      await fixture.at('2026-12-11T11:30:00.000Z');
      await fixture.at('2026-12-12T06:30:00.000Z');
      expect(fixture.pushes.map((pushed) => pushed.eventAlert?.eventId)).toEqual(['a1', 'series_20261211T120000Z', 'series_20261212T070000Z']);
      // A delivered alert writes nothing to Chat.
      expect(fixture.upsertFinding.mock.calls.some(([finding]) => finding.shareReminderInChat)).toBe(false);
      expect(fixture.alerts().map(({ state, reason }) => `${state}:${reason}`).sort()).toEqual([
        'cancelled:event_changed', 'cancelled:event_changed', 'completed:null', 'completed:null', 'completed:null',
      ]);
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('does no planning while the setting is off and drops an alert whose event changed after planning', async () => {
    const fixture = eventAlertSetup('2026-12-11T08:00:00.000Z');
    fixture.settings.eventAlerts = false;
    fixture.calendar.set('a1', timed('a1', '2026-12-11T09:00:00.000Z', [10]));
    fixture.calendar.set('b1', timed('b1', '2026-12-11T09:30:00.000Z', [10]));
    await fixture.ticker.start();
    try {
      expect(await fixture.planner().run()).toEqual({ state: 'off' });
      expect(fixture.request).not.toHaveBeenCalled();
      expect(fixture.alerts()).toHaveLength(0);

      fixture.settings.eventAlerts = true;
      await fixture.planner().run();
      // Moved in another app between plans: the read just before sending sees it, so nothing alerts at the old time.
      fixture.calendar.set('a1', timed('a1', '2026-12-11T09:05:00.000Z', [10]));
      await fixture.at('2026-12-11T08:50:00.000Z');
      fixture.settings.eventAlerts = false;
      await fixture.at('2026-12-11T09:20:00.000Z');
      expect(fixture.pushes).toHaveLength(0);
      expect(fixture.alerts().map(({ reason }) => reason).sort()).toEqual(['alerts_off', 'event_changed']);
    } finally {
      await fixture.ticker.stop();
    }
  });
  it('waits for an unreadable event, then suppresses the alert and says so once in Chat', async () => {
    const fixture = eventAlertSetup('2026-12-11T08:00:00.000Z');
    fixture.calendar.set('a1', timed('a1', '2026-12-11T09:00:00.000Z', [10]));
    await fixture.ticker.start();
    try {
      await fixture.planner().run();
      fixture.unreadable.add('single');
      for (const minute of ['50', '51', '52']) await fixture.at(`2026-12-11T08:${minute}:00.000Z`);
      expect(fixture.pushes).toHaveLength(0);
      expect(fixture.alerts()).toMatchObject([{ state: 'suppressed', reason: 'verification_exhausted', verifyAttempts: 3 }]);
      const told = fixture.upsertFinding.mock.calls.map(([finding]) => finding).filter((finding) => finding.shareReminderInChat);
      expect(told.map((finding) => finding.reminderChatText)).toEqual([
        'Event alert not delivered: Planning a1 (Starts at 10:00 · Room 4). Reason: Google Calendar could not be read to check that the event was unchanged.',
      ]);
    } finally {
      await fixture.ticker.stop();
    }
  });

  it('plans nothing from another calendar while the main one cannot be read, so a shared event never alerts twice', async () => {
    const fixture = eventAlertSetup('2026-12-11T08:00:00.000Z');
    const shared = { iCalUID: 'shared-uid' };
    fixture.calendar.set('a1', timed('a1', '2026-12-11T09:00:00.000Z', [10], shared));
    fixture.team.set('t1', timed('t1', '2026-12-11T09:00:00.000Z', [10], shared));
    fixture.team.set('t2', timed('t2', '2026-12-11T09:30:00.000Z', [10]));
    await fixture.ticker.start();
    try {
      fixture.unreadable.add('primary');
      expect(await fixture.planner().run()).toMatchObject({ state: 'planned', planned: 0, failedCalendars: 2 });
      fixture.unreadable.delete('primary');
      expect(await fixture.planner().run()).toMatchObject({ planned: 2, cancelled: 0 });
      expect(fixture.alerts().map((alert) => alert.fireAt.toISOString()).sort())
        .toEqual(['2026-12-11T08:50:00.000Z', '2026-12-11T09:20:00.000Z']);
      expect(await Promise.all(fixture.alerts().map(({ id }) => fixture.store.calendarEventAlert(id))))
        .toEqual(expect.arrayContaining([expect.objectContaining({ calendarId: 'primary', eventId: 'a1' }),
          expect.objectContaining({ calendarId: 'team', eventId: 't2' })]));
    } finally {
      await fixture.ticker.stop();
    }
  });
});
