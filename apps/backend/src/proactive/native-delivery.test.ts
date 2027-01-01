import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type {
  ApprovalNotificationStore,
  StoredApprovalNotificationRegistration,
} from '../database/approval-notification-store.js';
import type { WebPushResult } from '../push/webpush.js';
import type { ApprovalNotificationSender } from '../push/approval-notifications.js';
import { ownerReminderApnsFixtures } from './owner-reminder-apns.testkit.js';
import { createMemoryOwnerReminderStore, summarizeOwnerReminderDeliveries } from './owner-reminder-store.js';
import type { ReminderActions } from './reminder-actions.js';
import { createNativeProactiveDelivery } from './native-delivery.js';
import {
  createSystemPushDelivery, type AutomaticReminderOccurrence, type SystemPushOutcome, type SystemPushRequest,
} from './push-delivery.js';

const owner = randomUUID();
const registration: StoredApprovalNotificationRegistration = {
  registrationId: randomUUID(),
  deviceToken: 'ab'.repeat(32),
  showActions: true,
  timeZone: 'Europe/Copenhagen',
};
const now = new Date('2026-11-20T10:00:00.000Z');

async function setup(
  sender: ApprovalNotificationSender,
  extraRecipients: readonly { registrationId: string; deviceToken: string }[] = [],
  actions?: Pick<ReminderActions, 'prepare'>,
) {
  let clock = new Date(now);
  const store = createMemoryOwnerReminderStore({
    nativeRecipients: () => [{
      registrationId: registration.registrationId,
      deviceToken: registration.deviceToken,
    }, ...extraRecipients],
  });
  const { schedule } = await store.create({
    idempotencyKey: 'a'.repeat(64),
    taskIdentity: 'b'.repeat(64),
    taskTitle: 'Send the final draft',
    fireAt: now,
    localTime: '11:00',
    anchorDate: null,
    cadence: null,
    untilTaskDone: false,
  }, new Date(now.getTime() - 300_000));
  const [claimed] = await store.claimDue(now, 1, 120_000);
  if (!claimed?.claimToken) throw new Error('Missing owner reminder claim');
  const invalidated = vi.fn(async () => {});
  const registrations: ApprovalNotificationStore = {
    async upsert() { return 'saved'; },
    async list() { return [registration]; },
    async remove() {},
    invalidate: invalidated,
  };
  const delivery = createNativeProactiveDelivery(
    owner,
    { store: registrations, sender },
    () => new Date(clock),
    store, undefined, actions,
  );
  const request: SystemPushRequest = {
    kind: 'owner_reminder',
    ownerRequested: true,
    count: 1,
    itemId: randomUUID(),
    origin: 'proactive_reminder',
    details: [{ title: 'Send the final draft', dueAt: null }],
    ownerReminderDelivery: {
      scheduleId: schedule.id,
      claimToken: claimed.claimToken,
      occurrenceAt: schedule.fireAt,
      notificationId: `reminder-${'c'.repeat(48)}`,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
    },
  };
  return {
    store,
    schedule,
    delivery,
    request,
    invalidated,
    advance: (value: Date) => { clock = new Date(value); },
  };
}

function browserFallback() {
  const store = {
    listSubscriptions: vi.fn(async () => [{ id: 'browser', endpoint: 'https://push.example.test', p256dh: 'x', auth: 'y' }]),
    readVapidKey: vi.fn(async () => ({ publicKey: 'fixture', privateKey: 'fixture' })),
    insertVapidKey: vi.fn(async () => {}),
    removeSubscription: vi.fn(async () => {}),
    recordSubscriptionResult: vi.fn(async () => {}),
  };
  const send = vi.fn<(subscription: unknown, payload: Buffer) => Promise<WebPushResult>>(
    async () => ({ attempted: 1, accepted: true, statusCode: 201, removed: false }),
  );
  return { store, send, publicOrigin: 'https://jarvis.example.test', ownerObjectId: owner };
}

describe('native-first reminder delivery', () => {
  it.each([false, true])('keeps the occurrence and exact finding without consulting browser storage (site configured: %s)', async configured => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({ accepted: true, invalidToken: false, statusCode: 200 }));
    const { delivery: native, request } = await setup({ send });
    const web = browserFallback();
    web.store.listSubscriptions.mockRejectedValue(new Error('browser storage unavailable'));
    const system = createSystemPushDelivery({ native, ...(configured ? { web } : {}) });
    expect(await system.hasRecipients()).toBe(true);
    expect(await system.send(request, AbortSignal.timeout(1000))).toMatchObject({
      status: 'sent', provider: 'apns', deliveryEvidence: { acceptedRecipientCount: 1 },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0]![1].toString())).toMatchObject({
      proactiveItemID: request.itemId, ownerReminderID: request.ownerReminderDelivery!.scheduleId,
    });
    expect(web.store.listSubscriptions).not.toHaveBeenCalled();
    expect(web.store.readVapidKey).not.toHaveBeenCalled();
    expect(web.send).not.toHaveBeenCalled();
  });

  it('keeps uncertain APNs delivery in the outbox without a browser replay', async () => {
    const { delivery: native, request } = await setup({ send: async () => { throw new Error('lost receipt'); } });
    const web = browserFallback();
    const system = createSystemPushDelivery({ native, web });
    expect(await system.send(request, AbortSignal.timeout(1000))).toMatchObject({
      provider: 'apns', status: 'failed', deliveryEvidence: { pendingRecipientCount: 1 },
    });
    expect(web.store.listSubscriptions).not.toHaveBeenCalled();
  });

  it('uses the browser only when configured and no native recipient exists', async () => {
    const request: SystemPushRequest = { kind: 'alert', origin: 'proactive_alert', itemId: randomUUID(), count: 1 };
    const native = { hasRecipients: async () => false, send: async () => undefined };
    const web = browserFallback();
    const offline = createSystemPushDelivery({ native });
    expect(await offline.hasRecipients()).toBe(false);
    expect(await offline.send(request, AbortSignal.timeout(1000))).toMatchObject({ status: 'skipped', reason: 'no_subscription' });
    const system = createSystemPushDelivery({ native, web });
    expect(await system.hasRecipients()).toBe(true);
    expect(await system.send(request, AbortSignal.timeout(1000))).toMatchObject({ status: 'sent', provider: 'web_push' });
    expect(web.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(web.send.mock.calls[0]![1].toString()).itemId).toBe(request.itemId);
  });

  it('suppresses disabled kinds instead of redirecting a registered owner to Web Push', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>();
    const { request, store } = await setup({ send });
    store.queueNativeDeliveries = async () => summarizeOwnerReminderDeliveries([]);
    const registrations: ApprovalNotificationStore = {
      async upsert() { return 'saved'; },
      async list() { return [{ ...registration, notificationKinds: 0 }]; },
      async remove() {},
      invalidate: vi.fn(),
    };
    const receipts = { claim: vi.fn(), finish: vi.fn(), regroup: vi.fn() };
    const native = createNativeProactiveDelivery(owner, { store: registrations, sender: { send } }, () => now, store, receipts);
    const web = browserFallback();
    const system = createSystemPushDelivery({ native, web, now: () => now });
    const occurrence = { id: randomUUID(), itemId: randomUUID(), title: 'Review', dueAt: now, leaseUntil: now };
    const requests: SystemPushRequest[] = [
      request,
      { kind: 'overdue', origin: 'proactive_reminder', itemId: occurrence.itemId, count: 1, automaticOccurrences: [occurrence] },
      { kind: 'alert', origin: 'proactive_alert', itemId: randomUUID(), count: 1 },
    ];
    for (const disabled of requests) {
      expect(await system.send(disabled, AbortSignal.timeout(1000))).toMatchObject({
        status: 'skipped', reason: 'no_subscription', attempted: 0, accepted: 0,
      });
    }
    expect(send).not.toHaveBeenCalled();
    expect(web.store.listSubscriptions).not.toHaveBeenCalled();
    expect(web.send).not.toHaveBeenCalled();
  });

  it('sends only an unregistered occurrence from a mixed batch to the browser', async () => {
    const occurrence = (title: string): AutomaticReminderOccurrence => ({
      title, id: randomUUID(), itemId: randomUUID(), dueAt: now, leaseUntil: new Date(now.getTime() + 60_000),
    });
    const old = occurrence('Old'), fresh = occurrence('Fresh');
    const web = browserFallback();
    const native = {
      hasRecipients: async () => true,
      send: async (): Promise<SystemPushOutcome> => ({
        status: 'failed', reason: 'provider_unavailable', attempted: 1, accepted: 0, statusCode: null,
        perOccurrence: {
          [old.id]: { status: 'failed', reason: 'provider_unavailable', statusCode: null },
          [fresh.id]: { status: 'skipped', reason: 'no_subscription', statusCode: null },
        },
      }),
    };
    const result = await createSystemPushDelivery({ native, web, now: () => now }).send({
      kind: 'overdue', count: 2, itemId: old.itemId, origin: 'proactive_reminder', automaticOccurrences: [old, fresh],
    }, AbortSignal.timeout(1000));
    expect(result.perOccurrence?.[old.id]?.status).toBe('failed');
    expect(result.perOccurrence?.[fresh.id]?.status).toBe('sent');
    expect(web.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(web.send.mock.calls[0]![1].toString())).toMatchObject({ itemId: fresh.itemId, count: 1, body: 'Fresh' });
  });
});

describe('durable native owner reminder delivery', () => {
  it.each(ownerReminderApnsFixtures)('$name', async (fixture) => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => {
      if (fixture.throws) throw new Error('fixture transport reset');
      return fixture.result!;
    });
    const { store, delivery, request, invalidated } = await setup({ send });
    const outcome = await delivery.send(request, new AbortController().signal);

    expect(outcome).toMatchObject({
      status: fixture.retry ? 'failed' : fixture.expectedState === 'accepted' ? 'sent' : 'failed',
      attempted: 1,
      accepted: fixture.expectedState === 'accepted' ? 1 : 0,
    });
    expect(outcome?.deliveryEvidence).toMatchObject({
      recipientCount: 1,
      attemptCount: 1,
      providerOutcome: fixture.retry ? 'provider_unavailable'
        : fixture.expectedState === 'accepted' ? 'provider_accepted' : fixture.expectedReason,
    });
    expect(store.deliverySnapshot()[0]).toMatchObject({
      state: fixture.expectedState,
      lastResult: fixture.expectedReason,
      attemptCount: 1,
    });
    expect(send.mock.calls[0]?.[4]).toBe(request.ownerReminderDelivery!.notificationId);
    expect(invalidated).toHaveBeenCalledTimes(fixture.expectedState === 'invalid_token' ? 1 : 0);
    const payload = JSON.parse(send.mock.calls[0]![1].toString('utf8')) as {
      proactiveItemID: string;
      ownerReminderID: string;
    };
    expect(payload).not.toHaveProperty('reminderActionID');
    expect(payload).not.toHaveProperty('aps.interruption-level');
    expect(payload).toMatchObject({
      aps: { category: 'jarvis.proactive', 'thread-id': 'jarvis.reminder', sound: 'default' },
      proactiveItemID: request.itemId,
      ownerReminderID: request.ownerReminderDelivery!.scheduleId,
    });
  });

  it('only offers the delivered task occurrence to capable registrations with previews', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({ accepted: true, invalidToken: false }));
    const id = randomUUID();
    const prepare = vi.fn(async () => id);
    const { store, delivery, request } = await setup({ send }, [
      { registrationId: randomUUID(), deviceToken: 'cd'.repeat(32) },
    ], { prepare });
    const claim = store.claimNativeDeliveries;
    store.claimNativeDeliveries = async input => (await claim(input)).map((row, i) =>
      ({ ...row, reminderActions: true, showActions: i === 0 }));
    const claimed = request.ownerReminderDelivery!;
    const targetHash = 'f'.repeat(64);
    await delivery.send({ ...request, ownerReminderDelivery: { ...claimed, targetHash } }, AbortSignal.timeout(1000));
    expect(prepare).toHaveBeenCalledWith(claimed.scheduleId, request.itemId, targetHash, now);
    const hidden = JSON.parse(send.mock.calls[1]![1].toString());
    expect(hidden.aps.category).toBe('jarvis.proactive');
    expect(hidden).not.toHaveProperty('reminderActionID');
    expect(JSON.parse(send.mock.calls[0]![1].toString())).toMatchObject({
      reminderActionID: id, proactiveItemID: request.itemId,
      aps: { category: 'jarvis.reminder', 'thread-id': 'jarvis.reminder', 'interruption-level': 'time-sensitive' },
    });
  });

  it('sends an event alert with its own title and body and the event a tap opens', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({ accepted: true, invalidToken: false, statusCode: 200 }));
    const { delivery, request } = await setup({ send });
    const outcome = await delivery.send({
      ...request,
      eventAlert: { title: 'Planning review', body: 'Starts at 11:00 · Room 4', calendarId: 'main', eventId: 'a1' },
    }, new AbortController().signal);
    expect(outcome).toMatchObject({ status: 'sent', accepted: 1 });
    expect(JSON.parse(send.mock.calls[0]![1].toString('utf8'))).toMatchObject({
      aps: { alert: { title: 'Planning review', body: 'Starts at 11:00 · Room 4' }, category: 'jarvis.proactive' },
      proactiveItemID: request.itemId,
      calendarEventID: 'a1',
      calendarID: 'main',
    });
  });

  it('reports a retry with its time when one device accepted and another failed transiently', async () => {
    const second = { registrationId: randomUUID(), deviceToken: 'cd'.repeat(32) };
    const send = vi.fn<ApprovalNotificationSender['send']>(async (token) => token === second.deviceToken
      ? { accepted: false, invalidToken: false, retryable: true, statusCode: 503 }
      : { accepted: true, invalidToken: false, statusCode: 200 });
    const { store, delivery, request } = await setup({ send }, [second]);
    const outcome = await delivery.send(request, new AbortController().signal);

    expect(outcome).toMatchObject({
      status: 'failed',
      reason: 'provider_unavailable',
      accepted: 1,
      statusCode: 503,
    });
    expect(outcome?.deliveryEvidence).toMatchObject({
      recipientCount: 2,
      acceptedRecipientCount: 1,
      pendingRecipientCount: 1,
      providerOutcome: 'provider_unavailable',
    });
    expect(outcome?.deliveryEvidence?.nextAttemptAt?.toISOString()).toBe('2026-11-20T10:05:00.000Z');
    expect(store.deliverySnapshot().map(({ state }) => state).sort()).toEqual(['accepted', 'retrying']);
  });

  it('caps transient APNs retries and preserves the same collapse identity', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({
      accepted: false,
      invalidToken: false,
      retryable: true,
      statusCode: 503,
    }));
    const { store, schedule, delivery, request, advance } = await setup({ send });
    const first = await delivery.send(request, new AbortController().signal);
    const retryAt = first?.deliveryEvidence?.nextAttemptAt;
    expect(retryAt?.toISOString()).toBe('2026-11-20T10:05:00.000Z');
    const current = (await store.get(schedule.id))!;
    await store.finishClaim(schedule.id, current.claimToken!, {
      state: 'retrying',
      nextAttemptAt: retryAt!,
      sendAttempts: 1,
      lastDelivery: 'retrying',
    });

    const [retryClaim] = await store.claimDue(retryAt!, 1, 120_000);
    advance(retryAt!);
    const second = await delivery.send({
      ...request,
      ownerReminderDelivery: {
        ...request.ownerReminderDelivery!,
        claimToken: retryClaim!.claimToken!,
      },
    }, new AbortController().signal);

    expect(second).toMatchObject({
      status: 'failed',
      reason: 'retry_exhausted',
      attempted: 1,
      accepted: 0,
    });
    expect(store.deliverySnapshot()[0]).toMatchObject({
      state: 'failed',
      attemptCount: 2,
      lastResult: 'retry_exhausted',
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map((call) => call[4]))
      .toEqual([request.ownerReminderDelivery!.notificationId, request.ownerReminderDelivery!.notificationId]);
  });

  it('recovers an accepted-but-unpersisted APNs result without choosing a new identity', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({
      accepted: true,
      invalidToken: false,
      statusCode: 200,
    }));
    const { store, delivery, request, advance } = await setup({ send });
    vi.spyOn(store, 'acceptedNativeDelivery').mockRejectedValueOnce(new Error('fixture SQL write failed'));

    const first = await delivery.send(request, new AbortController().signal);
    expect(first).toMatchObject({
      status: 'skipped',
      reason: 'delivery_evidence_unavailable',
    });
    expect(store.deliverySnapshot()[0]?.state).toBe('sending');

    const recoveredAt = new Date(now.getTime() + 120_001);
    const [recovered] = await store.claimDue(
      recoveredAt,
      1,
      120_000,
    );
    advance(recoveredAt);
    const second = await delivery.send({
      ...request,
      ownerReminderDelivery: {
        ...request.ownerReminderDelivery!,
        claimToken: recovered!.claimToken!,
      },
    }, new AbortController().signal);
    expect(second).toMatchObject({ status: 'sent', accepted: 1 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[4]).toBe(send.mock.calls[1]?.[4]);
    expect(store.deliverySnapshot()[0]).toMatchObject({
      state: 'accepted',
      lastResult: 'provider_accepted',
    });
  });

  it('does not resend an APNs row already accepted when the schedule claim is restarted', async () => {
    const send = vi.fn<ApprovalNotificationSender['send']>(async () => ({
      accepted: true,
      invalidToken: false,
      statusCode: 200,
    }));
    const { store, delivery, request, advance } = await setup({ send });
    expect(await delivery.send(
      request,
      new AbortController().signal,
    )).toMatchObject({ status: 'sent' });
    const restartedAt = new Date(now.getTime() + 120_001);
    const [restarted] = await store.claimDue(restartedAt, 1, 120_000);
    advance(restartedAt);
    expect(await delivery.send({
      ...request,
      ownerReminderDelivery: {
        ...request.ownerReminderDelivery!,
        claimToken: restarted!.claimToken!,
      },
    }, new AbortController().signal)).toMatchObject({
      status: 'sent',
      accepted: 1,
      attempted: 0,
    });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
