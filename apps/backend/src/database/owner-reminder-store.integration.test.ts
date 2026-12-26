import { readFile } from 'node:fs/promises';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { connect, createServer } from 'node:http2';
import type { AddressInfo } from 'node:net';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createApprovalNotificationStore } from './approval-notification-store.js';
import { createAutomaticReminderReceipts } from './automatic-reminder-receipts.js';
import { createProactiveReminderStore } from './proactive-reminder-store.js';
import { createNativeProactiveDelivery } from '../proactive/native-delivery.js';
import { createApprovalNotificationSender, type ApprovalNotificationSender } from '../push/approval-notifications.js';
import { createSystemPushDelivery, type AutomaticReminderOccurrence } from '../proactive/push-delivery.js';
import { createPushStore } from './push-store.js';
import { createReminderActions } from './reminder-actions.js';
import { createOwnerReminderStore } from './owner-reminder-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_owner_reminder_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`IF DB_ID(N'${database}') IS NOT NULL BEGIN
      ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}]; END;`);
  }
  await administrator.close();
});

async function createClaimedReminder(
  owner: string,
  fireAt: Date,
  idempotencyKey = 'a'.repeat(64),
) {
  const store = createOwnerReminderStore(pool, owner);
  const created = await store.create({
    idempotencyKey,
    taskIdentity: 'b'.repeat(64),
    taskTitle: 'Send the final draft',
    fireAt,
    localTime: '11:00',
    anchorDate: null,
    cadence: null,
    untilTaskDone: false,
  }, new Date(fireAt.getTime() - 300_000));
  const [claimed] = await store.claimDue(fireAt, 1, 120_000);
  return { store, schedule: created.schedule, claimed: claimed! };
}

async function register(owner: string, tokenByte: string) {
  const registrations = createApprovalNotificationStore(pool);
  await expect(registrations.upsert(owner, {
    deviceToken: tokenByte.repeat(32),
    showActions: true,
    timeZone: 'Europe/Copenhagen',
  })).resolves.toBe('saved');
  const [registration] = await registrations.list(owner);
  return { registrations, registration: registration!, token: tokenByte.repeat(32) };
}

describe('durable owner reminder outbox', () => {
  async function repeatingReminder() {
    const owner = randomUUID();
    const store = createOwnerReminderStore(pool, owner);
    const actions = createReminderActions(pool, owner);
    const first = new Date('2026-11-20T08:00:00Z');
    const { schedule } = await store.create({
      idempotencyKey: 'a'.repeat(64), taskIdentity: 'b'.repeat(64), taskTitle: 'Review draft',
      fireAt: first, localTime: '09:00', anchorDate: '2026-11-20', cadence: 'daily', untilTaskDone: false,
    }, first);
    async function deliver(at: Date) {
      const [claim] = await store.claimDue(at, 1, 120_000);
      const itemId = randomUUID();
      const next = new Date(at.getTime() + 86_400_000);
      const id = await actions.prepare(schedule.id, itemId, 'c'.repeat(64), at);
      expect(await store.finishClaim(schedule.id, claim!.claimToken!, {
        state: 'scheduled', itemId, lastFireAt: at, lastDelivery: 'provider_accepted', fireAt: next,
      })).toBe(true);
      return { id: id!, next, itemId };
    }
    return { store, actions, first, deliver, schedule };
  }

  it('reports the earlier repeat instead of inserting a snooze after it', async () => {
    const { store, actions, first, deliver } = await repeatingReminder();
    let at = first;
    for (const delay of [30_000, 86_400_000]) {
      const { id, next } = await deliver(at);
      const requested = new Date(next.getTime() + delay);
      expect(await actions.claim(id, 'moved', requested)).toEqual({ fireAt: next });
      expect(await actions.read(id)).toMatchObject({ outcome: 'moved', fireAt: next });
      expect(await store.list(20)).toHaveLength(1);
      at = next;
    }
  });

  it('fences old occurrences, lets one answer win and reuses an overlapping repeat', async () => {
    const { store, actions, first, deliver, schedule } = await repeatingReminder();
    const previous = await deliver(first);
    const current = await deliver(previous.next);
    expect(await actions.read(previous.id)).toMatchObject({ outcome: 'changed' });
    expect(await actions.claim(previous.id, 'completing', null)).toBeUndefined();
    expect(await actions.read(current.id)).toMatchObject({ outcome: null });
    const results = await Promise.all([actions.claim(current.id, 'moved', current.next),
      actions.claim(current.id, 'moved', current.next)]);
    expect(results.filter(Boolean)).toEqual([{ fireAt: current.next }]);
    expect(await actions.read(current.id)).toMatchObject({ outcome: 'moved', fireAt: current.next });
    expect(await store.list(20)).toHaveLength(1);
    const later = await deliver(current.next);
    const fireAt = new Date(current.next.getTime() + 3_600_000);
    expect(await actions.claim(later.id, 'moved', fireAt)).toEqual({ fireAt });
    expect(await store.list(20)).toHaveLength(2);
    expect(await store.cancel(schedule.id)).toBe(true);
    expect((await store.list(20)).map(row => row.state)).toEqual(['cancelled', 'cancelled']);
  });

  it('looks up every running snooze and the reminder behind a finding without a page limit (#2611)', async () => {
    const { store, actions, first, deliver, schedule } = await repeatingReminder();
    const current = await deliver(first);
    const later = await deliver(current.next);
    const fireAt = new Date(current.next.getTime() + 3_600_000);
    expect(await actions.claim(later.id, 'moved', fireAt)).toEqual({ fireAt });
    const snoozed = (await store.list(20)).find(row => row.snoozeTarget);
    expect(snoozed).toBeDefined();
    expect(await store.listSnoozed(current.next)).toEqual([{ id: snoozed!.id, taskIdentity: 'b'.repeat(64) }]);
    expect(await store.listSnoozed(fireAt)).toEqual([]);
    expect(await store.listForItems([later.itemId, randomUUID()])).toEqual([{ id: schedule.id, taskIdentity: 'b'.repeat(64) }]);
    expect(await store.listForItems([])).toEqual([]);
    expect(await createOwnerReminderStore(pool, randomUUID()).listForItems([later.itemId])).toEqual([]);
    expect(await store.cancel(snoozed!.id)).toBe(true);
    expect(await store.listSnoozed(current.next)).toEqual([]);
  });

  it('restarts automatic reminder batches with durable per-occurrence device receipts and stable APNs collapse IDs', async () => {
    const owner = randomUUID();
    const now = new Date();
    const { registrations, token: first } = await register(owner, 'a1');
    const { token: second } = await register(owner, 'b1');
    const leaseUntil = new Date(now.getTime() + 120_000);
    const reminderStore = createProactiveReminderStore(pool, owner);
    const { inserted } = await reminderStore.plan(['First', 'Second', 'New'].map(title => ({
      reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil,
      dueAt: now, title, plannedRunId: null,
    })), now);
    const occurrences = inserted.map(row => ({ id: row.id, itemId: randomUUID(), title: row.title, dueAt: row.dueAt, leaseUntil }));
    const calls: { token: string; collapse?: string; body: string }[] = [];
    const sender: ApprovalNotificationSender = { send: async (token, payload, _expires, _signal, collapse) => {
      calls.push({ token, ...(collapse ? { collapse } : {}), body: JSON.parse(payload.toString()).aps.alert.body });
      return { accepted: token !== second || calls.filter(c => c.token === second).length > 1, invalidToken: false };
    }};
    const start = () => createNativeProactiveDelivery(owner, { store: registrations, sender }, () => now,
      undefined, createAutomaticReminderReceipts(pool, owner));
    const send = (worker: ReturnType<typeof start>, rows: AutomaticReminderOccurrence[]) => worker.send({
      kind: 'overdue', count: rows.length, itemId: rows[0]!.itemId, origin: 'proactive_reminder', automaticOccurrences: rows,
    }, AbortSignal.timeout(5_000));
    expect((await send(start(), occurrences.slice(0, 2)))?.status).toBe('failed');
    expect(calls).toHaveLength(2);
    const original = calls[0]!.collapse;
    expect(original).toMatch(/^reminder-[a-f0-9]{48}$/u);
    expect(calls[1]!.collapse).toBe(original);
    expect((await send(start(), occurrences))?.status).toBe('sent');
    expect(calls.filter(c => c.token === first && c.collapse === original)).toHaveLength(1);
    expect(calls.filter(c => c.token === second && c.collapse === original)).toHaveLength(2);
    const added = calls.filter(c => c.collapse !== original);
    expect(added).toHaveLength(2);
    expect(added.every(c => c.body === 'New')).toBe(true);
    expect((await send(start(), occurrences))?.status).toBe('sent');
    expect(calls).toHaveLength(5);
  });

  it.each(['rejected', 'ambiguous'] as const)('handles split retries after a %s batch', async previous => {
    const owner = randomUUID(), now = new Date(), leaseUntil = new Date(now.getTime() + 120_000);
    const { registrations } = await register(owner, 'f1');
    const { inserted } = await createProactiveReminderStore(pool, owner).plan(['Alpha', 'Beta'].map(title => ({
      reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil, dueAt: now, title, plannedRunId: null,
    })), now);
    const rows = inserted.map(r => ({ id: r.id, itemId: r.id, title: r.title, dueAt: now, leaseUntil }));
    const identifiers: string[] = [];
    const send = (selected: AutomaticReminderOccurrence[]) => {
      const worker = createNativeProactiveDelivery(owner, { store: registrations, sender: { send: async (_d, _p, _e, _s, id) => {
        identifiers.push(id!);
        if (previous === 'ambiguous' && identifiers.length === 1) throw new Error('Response lost');
        return { accepted: identifiers.length > 1, invalidToken: false, statusCode: identifiers.length > 1 ? 200 : 503 };
      } } }, () => now, undefined, createAutomaticReminderReceipts(pool, owner));
      return worker.send({ kind: 'overdue', count: selected.length, itemId: selected[0]!.id,
        origin: 'proactive_reminder', automaticOccurrences: selected }, AbortSignal.timeout(5000));
    };
    expect((await send(rows))?.status).toBe('failed');
    const results = await Promise.all(rows.map(r => send([r])));
    if (previous === 'rejected') {
      expect(results.map(r => r?.status)).toEqual(['sent', 'sent']);
      expect(new Set(identifiers).size).toBe(3);
    } else {
      expect(results.map(r => r?.status)).toEqual(['failed', 'failed']);
      expect(identifiers).toHaveLength(1);
      expect((await send(rows))?.status).toBe('sent');
      expect(identifiers[1]).toBe(identifiers[0]);
    }
  });

  it.each(['web', 'replacement'] as const)('routes a fresh occurrence to %s independently of an ambiguous older receipt', async route => {
    const owner = randomUUID();
    const now = new Date('2026-12-03T12:00:00Z');
    const { registrations, token: retired } = await register(owner, 'd1');
    const leaseUntil = new Date(now.getTime() + 120_000);
    const { inserted } = await createProactiveReminderStore(pool, owner).plan(['Old', 'Fresh'].map(title => ({
      reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil, dueAt: now, title, plannedRunId: null,
    })), now);
    const [old, fresh] = inserted.map(row => ({ id: row.id, itemId: randomUUID(), title: row.title, dueAt: now, leaseUntil }));
    const phoneBodies: string[] = [];
    const webBodies: string[] = [];
    const sender: ApprovalNotificationSender = { send: async (token, payload) => {
      if (token === retired) throw new Error('APNs reply lost');
      phoneBodies.push(JSON.parse(payload.toString()).aps.alert.body);
      return { accepted: true, invalidToken: false, statusCode: 200 };
    }};
    const store = createPushStore(pool);
    await store.upsertSubscription(owner, { endpoint: 'https://push.example.test/reminder', p256dh: 'x', auth: 'y' });
    const send = (rows: AutomaticReminderOccurrence[]) => {
      const native = createNativeProactiveDelivery(owner, { store: registrations, sender }, () => now, undefined,
        createAutomaticReminderReceipts(pool, owner));
      const system = createSystemPushDelivery({
        native, now: () => now,
        web: {
          store, ownerObjectId: owner, publicOrigin: 'https://jarvis.example.test',
          send: async (_subscription, payload) => {
            webBodies.push(JSON.parse(payload.toString()).body);
            return { accepted: true, attempted: 1, statusCode: 201, removed: false };
          },
        },
      });
      return system.send({ kind: 'overdue', count: rows.length, itemId: rows[0]!.itemId, origin: 'proactive_reminder',
        automaticOccurrences: rows }, AbortSignal.timeout(5000));
    };
    expect((await send([old!])).status).toBe('failed');
    await registrations.remove(owner, retired);
    if (route === 'replacement') await register(owner, 'd2');
    const result = await send([old!, fresh!]);
    expect(result.perOccurrence?.[old!.id]).toMatchObject({ status: 'failed' });
    expect(result.perOccurrence?.[fresh!.id]).toMatchObject({ status: 'sent' });
    expect(webBodies).toEqual(route === 'web' ? ['Fresh'] : []);
    expect(phoneBodies).toEqual(route === 'replacement' ? ['Fresh'] : []);
  });

  it.each(['claim', 'regroup'] as const)('releases an unsent group after cancellation during %s', async phase => {
    const owner = randomUUID();
    const { registrations, registration, token } = await register(owner, 'e1');
    const now = new Date(), leaseUntil = new Date(now.getTime() + 120_000);
    const { inserted } = await createProactiveReminderStore(pool, owner).plan(['After cancel', 'Other'].map(title => ({
      reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil, dueAt: now, title, plannedRunId: null,
    })), now);
    const rows = inserted.map(r => ({ id: r.id, itemId: r.id, title: r.title, dueAt: now, leaseUntil }));
    const receipts = createAutomaticReminderReceipts(pool, owner);
    if (phase === 'regroup') {
      const rejected = await receipts.claim(rows, [registration.registrationId], now);
      await receipts.finish(rejected.token, registration.registrationId, rejected.rows[0]!.notificationId, false, false);
    }
    const controller = new AbortController();
    let submissions = 0;
    const native = createNativeProactiveDelivery(owner, { store: registrations, sender: { send: async () => {
      submissions++;
      throw new Error('No group should reach the retired device');
    } } }, () => now, undefined, { ...receipts,
      claim: async (...args) => {
        const claim = await receipts.claim(...args);
        if (phase === 'claim') controller.abort();
        return claim;
      },
      regroup: async (...args) => {
        await receipts.regroup(...args);
        if (phase === 'regroup') controller.abort();
      },
    });
    const send = (signal: AbortSignal) => native.send({ kind: 'overdue', count: 1, itemId: rows[0]!.id,
      origin: 'proactive_reminder', automaticOccurrences: [rows[0]!] }, signal);
    expect(await send(controller.signal)).toMatchObject({ status: 'skipped', attempted: 0 });
    expect(controller.signal.aborted).toBe(true);
    expect(submissions).toBe(0);
    await registrations.remove(owner, token);
    expect(await send(AbortSignal.timeout(5000))).toBeUndefined();
  });

  it.each(['signing', 'after submit'] as const)('tracks whether a real APNs request was submitted when cancelled during %s', async phase => {
    const owner = randomUUID(), now = new Date();
    const { registrations, token } = await register(owner, 'fc');
    const leaseUntil = new Date(now.getTime() + 120_000);
    const { inserted: [row] } = await createProactiveReminderStore(pool, owner).plan([{
      reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil, dueAt: now, title: 'Due', plannedRunId: null,
    }], now);
    const controller = new AbortController();
    let connections = 0;
    const server = createServer();
    server.on('stream', () => controller.abort());
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const sender = await createApprovalNotificationSender({ teamId: 'TEST', keyId: 'TEST', environment: 'sandbox',
        signingKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() }, () => now.getTime(), () => {
        connections++;
        return connect('http://127.0.0.1:' + (server.address() as AddressInfo).port);
      });
      const worker = createNativeProactiveDelivery(owner, { store: registrations, sender: { send: (...args) => {
        const result = sender.send(...args);
        if (phase === 'signing') controller.abort();
        return result;
      } } }, () => now, undefined, createAutomaticReminderReceipts(pool, owner));
      const request = { kind: 'overdue' as const, count: 1, itemId: row!.id, origin: 'proactive_reminder' as const,
        automaticOccurrences: [{ id: row!.id, itemId: row!.id, title: row!.title, dueAt: now, leaseUntil }] };
      expect(await worker.send(request, controller.signal)).toMatchObject({ status: 'skipped', attempted: phase === 'signing' ? 0 : 1 });
      expect(connections).toBe(phase === 'signing' ? 0 : 1);
      await registrations.remove(owner, token);
      const retry = await worker.send(request, AbortSignal.timeout(5000));
      if (phase === 'signing') expect(retry).toBeUndefined(); // Can fall back to Web Push.
      else expect(retry?.status).toBe('failed'); // APNs may have delivered it.
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each(['rejected', 'invalid', 'accepted', 'ambiguous'] as const)(
    'handles a replaced phone after a %s automatic reminder delivery', async outcome => {
      const owner = randomUUID();
      const now = new Date();
      const { registrations, token } = await register(owner, 'ac');
      const leaseUntil = new Date(now.getTime() + 120_000);
      const { inserted } = await createProactiveReminderStore(pool, owner).plan(
        ['One', 'Two', 'Three', 'Four'].map(title => ({
          reminderKey: randomUUID().replaceAll('-', ''), deadlineAlertKey: null, fireAt: leaseUntil, dueAt: now, title, plannedRunId: null,
        })), now);
      const rows = inserted.map(r => ({ id: r.id, itemId: randomUUID(), title: r.title, dueAt: now, leaseUntil }));
      const calls: { token: string; collapse?: string; body: string }[] = [];
      const sender: ApprovalNotificationSender = { send: async (device, payload, _expires, _signal, collapse) => {
        calls.push({ token: device, ...(collapse ? { collapse } : {}), body: JSON.parse(payload.toString()).aps.alert.body });
        if (device !== token || outcome === 'accepted') return { accepted: true, invalidToken: false, statusCode: 200 };
        if (outcome === 'ambiguous') throw new Error('APNs response lost');
        return { accepted: false, invalidToken: outcome === 'invalid', statusCode: outcome === 'invalid' ? 410 : 503 };
      }};
      const send = () => createNativeProactiveDelivery(owner, { store: registrations, sender }, () => now,
        undefined, createAutomaticReminderReceipts(pool, owner)).send({ kind: 'overdue', count: rows.length,
        itemId: rows[0]!.itemId, origin: 'proactive_reminder', automaticOccurrences: rows }, AbortSignal.timeout(5000));
      await send();
      expect(calls[0]!.body).toContain('+1 more');
      expect(calls[0]!.body.length).toBeLessThanOrEqual(240);
      await registrations.remove(owner, token);
      const noPhone = await send();
      if (outcome === 'rejected' || outcome === 'invalid') expect(noPhone).toBeUndefined();
      else expect(noPhone?.status).toBe(outcome === 'accepted' ? 'sent' : 'failed');
      const replacement = await register(owner, 'bc');
      const result = await send();
      expect(result?.status).toBe(outcome === 'ambiguous' ? 'failed' : 'sent');
      const delivered = calls.filter(c => c.token === replacement.token);
      if (outcome === 'rejected' || outcome === 'invalid') {
        expect(delivered).toHaveLength(1);
        expect(delivered[0]!.collapse).toBe(calls[0]!.collapse);
      } else {
        expect(delivered).toHaveLength(0);
      }
      await send();
      expect(calls.filter(c => c.token === replacement.token)).toHaveLength(delivered.length);
    },
  );

  it('claims one schedule and queues one APNs row per immutable registration occurrence', async () => {
    const owner = randomUUID();
    const now = new Date('2026-11-20T10:00:00.000Z');
    const { registration } = await register(owner, '10');
    const store = createOwnerReminderStore(pool, owner);
    const { schedule } = await store.create({
      idempotencyKey: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
      taskIdentity: 'c'.repeat(64),
      taskTitle: 'Book the train',
      fireAt: now,
      localTime: '11:00',
      anchorDate: null,
      cadence: null,
      untilTaskDone: false,
    }, new Date(now.getTime() - 300_000));
    const firstClaims = await Promise.all([
      store.claimDue(now, 1, 120_000),
      store.claimDue(now, 1, 120_000),
    ]);
    const claimed = firstClaims.flat();
    expect(claimed).toHaveLength(1);
    const input = {
      scheduleId: schedule.id,
      claimToken: claimed[0]!.claimToken!,
      occurrenceAt: schedule.fireAt,
      itemId: randomUUID(),
      notificationId: `reminder-${'d'.repeat(48)}`,
      now,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
    };
    const queued = await Promise.all([
      store.queueNativeDeliveries(input),
      store.queueNativeDeliveries(input),
    ]);
    expect(queued.map(({ recipientCount }) => recipientCount)).toEqual([1, 1]);
    await register(owner, '11');
    expect((await store.queueNativeDeliveries(input)).recipientCount).toBe(1);
    const snapshots = await pool.request()
      .input('scheduleId', sql.UniqueIdentifier, schedule.id)
      .query<{ recipient_count: number }>(
        'SELECT recipient_count FROM dbo.owner_reminder_delivery_snapshots WHERE reminder_id = @scheduleId;',
      );
    expect(snapshots.recordset).toEqual([{ recipient_count: 1 }]);
    const rows = await pool.request()
      .input('scheduleId', sql.UniqueIdentifier, schedule.id)
      .query<{
        device_reference: string;
        notification_id: string;
        state: string;
      }>(`SELECT LOWER(CONVERT(nvarchar(36), device_reference)) AS device_reference,
          notification_id, state FROM dbo.owner_reminder_deliveries
        WHERE reminder_id = @scheduleId;`);
    expect(rows.recordset).toEqual([{
      device_reference: registration.registrationId,
      notification_id: input.notificationId,
      state: 'pending',
    }]);

    const claimedDeliveries = await Promise.all([
      store.claimNativeDeliveries({
        scheduleId: schedule.id,
        occurrenceAt: schedule.fireAt,
        claimToken: randomUUID(),
        now,
        leaseUntil: new Date(now.getTime() + 20_000),
      }),
      store.claimNativeDeliveries({
        scheduleId: schedule.id,
        occurrenceAt: schedule.fireAt,
        claimToken: randomUUID(),
        now,
        leaseUntil: new Date(now.getTime() + 20_000),
      }),
    ]);
    const delivery = claimedDeliveries.flat();
    expect(delivery).toHaveLength(1);
    expect(delivery[0]).toMatchObject({
      registrationId: registration.registrationId,
      notificationId: input.notificationId,
      attemptCount: 1,
    });
    await expect(store.acceptedNativeDelivery(
      delivery[0]!.id,
      delivery[0]!.claimToken,
      200,
    )).resolves.toBe(true);
    await expect(store.nativeDeliverySummary(
      schedule.id,
      schedule.fireAt,
    )).resolves.toMatchObject({
      evidenceAvailable: true,
      recipientCount: 1,
      acceptedRecipientCount: 1,
      pendingRecipientCount: 0,
      attemptCount: 1,
      providerOutcome: 'provider_accepted',
      providerStatusCode: 200,
    });
    expect(await store.claimNativeDeliveries({
      scheduleId: schedule.id,
      occurrenceAt: schedule.fireAt,
      claimToken: randomUUID(),
      now: new Date(now.getTime() + 1_000),
      leaseUntil: new Date(now.getTime() + 21_000),
    })).toEqual([]);
  });

  it('preserves retry leases and stops exactly after the second transient attempt', async () => {
    const owner = randomUUID();
    const now = new Date('2026-11-20T11:00:00.000Z');
    await register(owner, '20');
    const { store, schedule, claimed } = await createClaimedReminder(
      owner,
      now,
      randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
    );
    const input = {
      scheduleId: schedule.id,
      claimToken: claimed.claimToken!,
      occurrenceAt: schedule.fireAt,
      itemId: randomUUID(),
      notificationId: `reminder-${'e'.repeat(48)}`,
      now,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
    };
    await store.queueNativeDeliveries(input);
    const first = (await store.claimNativeDeliveries({
      scheduleId: schedule.id,
      occurrenceAt: schedule.fireAt,
      claimToken: randomUUID(),
      now,
      leaseUntil: new Date(now.getTime() + 20_000),
    }))[0]!;
    const retryAt = new Date(now.getTime() + 300_000);
    await expect(store.retryNativeDelivery(
      first.id,
      first.claimToken,
      retryAt,
      503,
    )).resolves.toBe(true);
    await expect(store.finishClaim(schedule.id, claimed.claimToken!, {
      state: 'retrying',
      nextAttemptAt: retryAt,
      sendAttempts: 1,
      lastDelivery: 'retrying',
      lastProviderOutcome: 'provider_unavailable',
      lastProviderStatusCode: 503,
      recipientCount: 1,
      acceptedRecipientCount: 0,
    })).resolves.toBe(true);
    expect(await store.earliestFireAt()).toEqual(retryAt);

    const [secondScheduleClaim] = await store.claimDue(retryAt, 1, 120_000);
    const second = (await store.claimNativeDeliveries({
      scheduleId: schedule.id,
      occurrenceAt: schedule.fireAt,
      claimToken: randomUUID(),
      now: retryAt,
      leaseUntil: new Date(retryAt.getTime() + 20_000),
    }))[0]!;
    expect(second.attemptCount).toBe(2);
    await expect(store.failedNativeDelivery(
      second.id,
      second.claimToken,
      'retry_exhausted',
      503,
    )).resolves.toBe(true);
    expect(await store.nativeDeliverySummary(schedule.id, schedule.fireAt)).toMatchObject({
      attemptCount: 2,
      pendingRecipientCount: 0,
      providerOutcome: 'retry_exhausted',
      providerStatusCode: 503,
    });
    await expect(store.finishClaim(schedule.id, secondScheduleClaim!.claimToken!, {
      state: 'failed',
      reason: 'retries_exhausted',
      sendAttempts: 2,
      lastDelivery: 'failed',
      lastProviderOutcome: 'retry_exhausted',
      lastProviderStatusCode: 503,
      recipientCount: 1,
      acceptedRecipientCount: 0,
    })).resolves.toBe(true);
  });

  it('terminalizes invalid and removed registrations with exact safe outcomes', async () => {
    const invalidOwner = randomUUID();
    const invalidTime = new Date('2026-11-20T12:00:00.000Z');
    const invalidRegistration = await register(invalidOwner, '30');
    const invalid = await createClaimedReminder(
      invalidOwner,
      invalidTime,
      randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
    );
    await invalid.store.queueNativeDeliveries({
      scheduleId: invalid.schedule.id,
      claimToken: invalid.claimed.claimToken!,
      occurrenceAt: invalid.schedule.fireAt,
      itemId: randomUUID(),
      notificationId: `reminder-${'f'.repeat(48)}`,
      now: invalidTime,
      expiresAt: new Date(invalidTime.getTime() + 60 * 60_000),
    });
    const invalidDelivery = (await invalid.store.claimNativeDeliveries({
      scheduleId: invalid.schedule.id,
      occurrenceAt: invalid.schedule.fireAt,
      claimToken: randomUUID(),
      now: invalidTime,
      leaseUntil: new Date(invalidTime.getTime() + 20_000),
    }))[0]!;
    await invalidRegistration.registrations.invalidate(invalidOwner, invalidRegistration.token, 410);
    await invalid.store.invalidNativeDelivery(
      invalidDelivery.id,
      invalidDelivery.claimToken,
      410,
    );
    expect(await invalid.store.nativeDeliverySummary(
      invalid.schedule.id,
      invalid.schedule.fireAt,
    )).toMatchObject({
      acceptedRecipientCount: 0,
      pendingRecipientCount: 0,
      providerOutcome: 'apns_invalid_token',
      providerStatusCode: 410,
    });
    expect(await invalidRegistration.registrations.list(invalidOwner)).toEqual([]);

    const removedOwner = randomUUID();
    const removedTime = new Date('2026-11-20T13:00:00.000Z');
    const removedRegistration = await register(removedOwner, '40');
    const removed = await createClaimedReminder(
      removedOwner,
      removedTime,
      randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
    );
    await removed.store.queueNativeDeliveries({
      scheduleId: removed.schedule.id,
      claimToken: removed.claimed.claimToken!,
      occurrenceAt: removed.schedule.fireAt,
      itemId: randomUUID(),
      notificationId: `reminder-${'1'.repeat(48)}`,
      now: removedTime,
      expiresAt: new Date(removedTime.getTime() + 60 * 60_000),
    });
    await pool.request()
      .input('registrationId', sql.UniqueIdentifier, removedRegistration.registration.registrationId)
      .query('DELETE FROM dbo.approval_notification_registrations WHERE registration_id = @registrationId;');
    expect(await removed.store.nativeDeliverySummary(
      removed.schedule.id,
      removed.schedule.fireAt,
    )).toMatchObject({
      providerOutcome: 'registration_removed',
      pendingRecipientCount: 0,
      attemptCount: 0,
    });
  });
  it('applies a reviewed change only to the exact stored revision, with no timestamp tolerance (#2611 R6)', async () => {
    const owner = randomUUID();
    const store = createOwnerReminderStore(pool, owner);
    const fireAt = new Date('2026-11-23T10:00:00.000Z');
    const { schedule } = await store.create({
      idempotencyKey: 'a'.repeat(64), taskIdentity: 'b'.repeat(64), taskTitle: 'Call the hotel', fireAt,
      localTime: '11:00', anchorDate: null, cadence: null, untilTaskDone: false,
    }, new Date(fireAt.getTime() - 300_000));
    const reviewed = (await store.get(schedule.id))!;
    expect(reviewed.revision).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{7}\|/u);
    // A guard that carries no exact revision, or one a single tick away, is refused and changes nothing.
    await expect(store.cancel(schedule.id, { updatedAt: reviewed.updatedAt, fireAt: reviewed.fireAt })).resolves.toBe(false);
    const driftedRevision = reviewed.revision!.replace(/(\d)\|/u, (_, digit: string) => `${(Number(digit) + 1) % 10}|`);
    await expect(store.cancel(schedule.id, { updatedAt: reviewed.updatedAt, fireAt: reviewed.fireAt, revision: driftedRevision })).resolves.toBe(false);
    expect((await store.get(schedule.id))!.state).toBe('scheduled');
    await expect(store.cancel(schedule.id, { updatedAt: reviewed.updatedAt, fireAt: reviewed.fireAt, revision: reviewed.revision! })).resolves.toBe(true);
  });

  it('lists active reminders soonest first, then the newest terminal reminders within the limit', async () => {
    const owner = randomUUID();
    const store = createOwnerReminderStore(pool, owner);
    const base = new Date('2026-11-22T10:00:00.000Z');
    for (let index = 0; index < 25; index += 1) {
      const fireAt = new Date(base.getTime() + index * 60_000);
      const { schedule } = await store.create({
        idempotencyKey: (index + 1).toString(16).padStart(64, 'a'),
        taskIdentity: 'b'.repeat(64),
        taskTitle: `Terminal ${index}`,
        fireAt,
        localTime: '11:00',
        anchorDate: null,
        cadence: null,
        untilTaskDone: false,
      }, new Date(base.getTime() - 300_000));
      const [claimed] = await store.claimDue(fireAt, 1, 120_000);
      await store.finishClaim(schedule.id, claimed!.claimToken!, {
        state: 'failed',
        reason: 'provider_rejected',
        lastDelivery: 'failed',
      });
    }
    const active = await store.create({
      idempotencyKey: 'f'.repeat(64),
      taskIdentity: 'c'.repeat(64),
      taskTitle: 'Still scheduled',
      fireAt: new Date(base.getTime() + 24 * 3_600_000),
      localTime: '12:00',
      anchorDate: null,
      cadence: null,
      untilTaskDone: false,
    }, base);

    const listed = await store.list(20);
    expect(listed[0]?.id).toBe(active.schedule.id);
    expect(listed.slice(1).map(({ taskTitle }) => taskTitle)).toEqual(
      Array.from({ length: 19 }, (_, index) => `Terminal ${24 - index}`),
    );
  });

  it('plans one calendar event alert per occurrence and fire time, apart from task reminders, and plans it again after a change is undone', async () => {
    const owner = randomUUID();
    const store = createOwnerReminderStore(pool, owner);
    const now = new Date('2026-12-11T08:00:00.000Z');
    const candidate = {
      idempotencyKey: 'e'.repeat(64), occurrenceIdentity: 'd'.repeat(64), title: 'Planning review',
      fireAt: new Date('2026-12-11T08:50:00.000Z'), localTime: '09:50', calendarId: 'main', eventId: 'a1',
      eventStart: new Date('2026-12-11T09:00:00.000Z'), allDay: false, minutesBefore: 10, usesDefault: false, place: 'Room 4',
    };
    const first = await store.planCalendarEventAlert(candidate, now);
    expect(first).toMatchObject({ created: true, schedule: { kind: 'calendar_event', state: 'scheduled' } });
    expect(await Promise.all([store.planCalendarEventAlert(candidate, now), store.planCalendarEventAlert(candidate, now)]))
      .toMatchObject([{ created: false, schedule: { id: first.schedule.id } }, { created: false, schedule: { id: first.schedule.id } }]);
    expect(await store.list(20)).toEqual([]);
    expect(await store.scheduledCalendarEventAlerts(10)).toMatchObject([{
      schedule: { id: first.schedule.id },
      details: { calendarId: 'main', eventId: 'a1', eventStart: candidate.eventStart, minutesBefore: 10, usesDefault: false, place: 'Room 4' },
    }]);

    expect(await store.cancelCalendarEventAlert(first.schedule.id, 'event_changed')).toBe(true);
    expect(await store.scheduledCalendarEventAlerts(10)).toEqual([]);
    expect(await store.planCalendarEventAlert({ ...candidate, place: 'Room 5' }, now))
      .toMatchObject({ created: true, schedule: { id: first.schedule.id, state: 'scheduled', reason: null } });
    expect(await store.calendarEventAlert(first.schedule.id)).toMatchObject({ place: 'Room 5' });

    const down = await readFile(new URL('../../../../db/migrations/down/0137_calendar_event_alerts.sql', import.meta.url), 'utf8');
    await expect(pool.request().batch(down)).rejects.toThrow(/must be retained before rollback/u);
  });

  it('refuses rollback while delivery evidence exists and reapplies cleanly after it is retired', async () => {
    const up = await readFile(
      new URL('../../../../db/migrations/0102_owner_reminder_delivery_outbox.sql', import.meta.url),
      'utf8',
    );
    const down = await readFile(
      new URL('../../../../db/migrations/down/0102_owner_reminder_delivery_outbox.sql', import.meta.url),
      'utf8',
    );
    await expect(pool.request().batch(down)).rejects.toThrow(/must be retained before rollback/u);

    await pool.request().batch(`DELETE FROM dbo.owner_reminder_deliveries;
      DELETE FROM dbo.owner_reminder_delivery_snapshots;
      DELETE FROM dbo.owner_reminder_calendar_events;
      DELETE FROM dbo.owner_reminder_schedules;`);
    await pool.request().batch(down);
    expect((await pool.request().query<{ table_id: number | null }>(
      `SELECT OBJECT_ID(N'dbo.owner_reminder_deliveries', N'U') AS table_id`,
    )).recordset[0]?.table_id).toBeNull();
    await pool.request().batch(up);
    expect((await pool.request().query<{ table_id: number | null }>(
      `SELECT OBJECT_ID(N'dbo.owner_reminder_deliveries', N'U') AS table_id`,
    )).recordset[0]?.table_id).not.toBeNull();
  });
});
