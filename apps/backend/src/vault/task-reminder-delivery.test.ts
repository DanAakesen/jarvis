import { expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createMemoryVault, createVaultIndexFake } from '../pi/conformance/groups/notes-vault.testkit.js';
import { createMemoryAlertLedgerStore } from '../proactive/alert-ledger.js';
import { createMemoryProactiveReminderStore } from '../proactive/reminder-store.js';
import { readVaultTasks } from '../proactive/todo-discovery.js';
import { reminderKey } from '../proactive/reminders.js';
import { createReminderTicker } from '../proactive/reminder-ticker.js';
import { createTodosSource } from '../proactive/sources/todos.js';
import { createMemoryProactiveStore } from '../proactive/store.js';
import { createVaultPushReminderPass } from '../proactive/vault-push-reminders.js';
import { createVaultModule } from './index.js';

it.each([true, false])('delivers the exact desktop task and counts it once with push available=%s', async (pushAvailable) => {
  const config = { ...loadConfig({}), logLevel: 'silent' as const };
  const owner = config.auth.ownerObjectId;
  let current = new Date('2026-12-03T13:16:00Z');
  const now = () => current;
  const vault = createMemoryVault();
  const reminders = createMemoryProactiveReminderStore(owner);
  const store = createMemoryProactiveStore(owner, now);
  const ticker = createReminderTicker({
    store, reminders, vault, ownerObjectId: owner, now, ledger: createMemoryAlertLedgerStore(now),
    pushStore: { listSubscriptions: async () => [], updateItemDelivery: async () => {} },
    hasNativeRecipients: async () => pushAvailable,
    send: async () => ({ status: 'sent', reason: null, attempted: 1, accepted: 1, statusCode: 200 }),
  });
  const planner = createVaultPushReminderPass({
    store, reminders, now, todos: createTodosSource(vault), onPlanned: ticker.considerFireAt,
  });
  const app = buildApp(config, undefined, {
    modules: [createVaultModule({
      client: vault, indexStore: createVaultIndexFake(), memoryStore: { getSourceMessage: vi.fn() },
      onTaskWrite: planner.trigger,
    })],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Fixture owner' }),
  });
  try {
    const saved = await app.inject({
      method: 'POST', url: '/vault/tasks', headers: { authorization: 'Bearer fixture.owner.signature' },
      payload: { text: 'Windows verification reminder', scope: 'personal', due: '2026-12-03',
        time: '14:18', timeZone: 'Europe/Copenhagen', priority: 'high', remindAtDue: true },
    });
    expect(saved.statusCode).toBe(200);
    const due = new Date('2026-12-03T13:18:00Z');
    await vi.waitFor(() => expect(ticker.nextWakeAt).toEqual(due));
    current = due;
    await ticker.tick();
    const items = await store.items.list('open', 100, now());
    expect(items).toHaveLength(1);
    expect(await reminders.countSent('2026-12-03')).toBe(1);
    await ticker.tick();
    expect(await reminders.countSent('2026-12-03')).toBe(1);
    expect(items[0]?.evidence).toContainEqual(expect.objectContaining({
      source: 'todos', task: { path: saved.json().path, version: saved.json().version },
    }));
  } finally {
    await planner.stop();
    await ticker.stop();
    await app.close();
  }
});

it('completes each accepted task independently when a grouped reminder retry fails for another task', async () => {
  const owner = loadConfig({}).auth.ownerObjectId, now = () => new Date('2026-12-03T12:00:00Z');
  const vault = createMemoryVault();
  vault.seed('Personal/Tasks.md', '- [ ] Old alert ⏫ 📅 2026-12-03 13:00\n- [ ] Fresh alert ⏫ 📅 2026-12-03 13:00');
  const tasks = await readVaultTasks(vault, AbortSignal.timeout(5000));
  expect(tasks).toHaveLength(2);
  const reminders = createMemoryProactiveReminderStore(owner);
  await reminders.plan(tasks.map(task => ({ reminderKey: reminderKey(task.text, new Date(task.dueAt!).toISOString()),
    title: task.text, dueAt: new Date(task.dueAt!), fireAt: now(), deadlineAlertKey: null, plannedRunId: null })), now());
  const items = createMemoryProactiveStore(owner, now);
  const ticker = createReminderTicker({
    store: items, reminders, vault, ownerObjectId: owner, now, ledger: createMemoryAlertLedgerStore(now),
    pushStore: { listSubscriptions: async () => [], updateItemDelivery: async () => {} },
    hasNativeRecipients: async () => true,
    send: async request => ({
      status: 'failed', reason: 'provider_unavailable', attempted: 1, accepted: 1, statusCode: null,
      perOccurrence: Object.fromEntries(request.automaticOccurrences!.map(o => [
        o.id, o.title.startsWith('Fresh') ? { status: 'sent', reason: null, statusCode: 200 } :
          { status: 'failed', reason: 'provider_unavailable', statusCode: null },
      ])),
    }),
  });
  try {
    await ticker.start();
    await ticker.tick();
    expect(reminders.snapshot().find(r => r.title.startsWith('Fresh'))).toMatchObject({ state: 'sent', sendAttempts: 0 });
    expect(reminders.snapshot().find(r => r.title.startsWith('Old'))).toMatchObject({ state: 'pending', sendAttempts: 1 });
  } finally { await ticker.stop(); }
});

it('keeps the daily count on the insertion day when a reminder retry succeeds after Copenhagen midnight', async () => {
  const config = { ...loadConfig({}), logLevel: 'silent' as const };
  const owner = config.auth.ownerObjectId;
  let current = new Date('2026-12-03T21:50:00Z');
  const now = () => current;
  const vault = createMemoryVault();
  const reminders = createMemoryProactiveReminderStore(owner);
  const store = createMemoryProactiveStore(owner, now);
  let sends = 0;
  const ticker = createReminderTicker({
    store, reminders, vault, ownerObjectId: owner, now, ledger: createMemoryAlertLedgerStore(now),
    pushStore: { listSubscriptions: async () => [], updateItemDelivery: async () => {} },
    hasNativeRecipients: async () => true,
    send: async () => {
      sends++;
      const result = sends === 1
        ? { status: 'failed' as const, reason: 'provider_unavailable', statusCode: null }
        : { status: 'sent' as const, reason: null, statusCode: 200 };
      return { ...result, attempted: 1, accepted: sends === 1 ? 0 : 1 };
    },
  });
  const planner = createVaultPushReminderPass({
    store, reminders, now, todos: createTodosSource(vault), onPlanned: ticker.considerFireAt,
  });
  const app = buildApp(config, undefined, {
    modules: [createVaultModule({
      client: vault, indexStore: createVaultIndexFake(), memoryStore: { getSourceMessage: vi.fn() },
      onTaskWrite: planner.trigger,
    })],
    auth: async () => ({ objectId: owner, tenantId: config.auth.tenantId, displayName: 'Fixture owner' }),
  });
  try {
    const saved = await app.inject({
      method: 'POST', url: '/vault/tasks', headers: { authorization: 'Bearer fixture.owner.signature' },
      payload: { text: 'Late reminder', scope: 'personal', due: '2026-12-03',
        time: '23:58', timeZone: 'Europe/Copenhagen', priority: 'high', remindAtDue: true },
    });
    expect(saved.statusCode).toBe(200);
    const dueAt = new Date('2026-12-03T22:58:00Z');
    await vi.waitFor(() => expect(ticker.nextWakeAt).toEqual(dueAt));
    await ticker.start();
    current = dueAt;
    await ticker.tick();
    expect(reminders.snapshot()[0]).toMatchObject({
      state: 'pending', sendAttempts: 1, sentDayKey: '2026-12-03',
    });

    current = new Date(dueAt.getTime() + 5 * 60_000);
    await ticker.tick();
    expect(reminders.snapshot()[0]).toMatchObject({
      state: 'sent', sendAttempts: 1, sentDayKey: '2026-12-03',
    });
    expect(await reminders.countSent('2026-12-03')).toBe(1);
    expect(await reminders.countSent('2026-12-04')).toBe(0);
    expect(sends).toBe(2);
  } finally {
    await planner.stop();
    await ticker.stop();
    await app.close();
  }
});
