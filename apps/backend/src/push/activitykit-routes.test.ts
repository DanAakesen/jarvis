import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { createEventHub } from '../core/event-hub.js';
import { registerNowRoutes } from '../core/now.js';
import { createOwnerInteractionService } from '../core/owner-interactions.js';
import type { ActivityRegistration } from '../database/activitykit-store.js';
import type { ConfirmationStatus, ConfirmationStore } from '../database/confirmation-store.js';
import { activityPayload, type ActivityContentState } from './activitykit.js';
import { registerActivityKitRoutes } from './activitykit-routes.js';

const owner = '00000000-0000-4000-8000-000000000001';
const token = 'ab'.repeat(32);
const running = {
  id: '42', state: 'Running', latestSessionEndReason: null, startedAt: '2026-01-01T00:00:00Z', pullRequest: null,
};

afterEach(() => { vi.useRealTimers(); });

function confirmationStore(): ConfirmationStore {
  const rows = new Map<string, ConfirmationStatus | 'pending'>();
  return {
    createConfirmation: async (id) => { rows.set(id, 'pending'); },
    resolveConfirmation: async (id, _owner, _conversation, decision) => {
      if (rows.get(id) !== 'pending') return null;
      const status = decision === 'approve' ? 'approved' : 'rejected';
      rows.set(id, status);
      return status;
    },
    expireConfirmation: async (id) => rows.get(id) === 'pending' && !!rows.set(id, 'expired'),
    expirePendingConfirmations: async () => {},
    cancelConfirmation: async (id) => { if (rows.get(id) === 'pending') rows.set(id, 'cancelled'); },
    consumeApproval: async (id) => rows.get(id) === 'approved' && !!rows.set(id, 'executing'),
  };
}

async function setup() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const registrations: ActivityRegistration[] = [];
  const pushes: ActivityContentState[] = [];
  const interactions = createOwnerInteractionService({ ownerObjectId: owner, store: confirmationStore() });
  const app = Fastify();
  Object.assign(app, {
    ownerObjectId: owner,
    ownerInteractions: interactions,
    eventHub: createEventHub(),
    jarvisActivityHub: createEventHub(),
    nowEventHub: createEventHub(),
    taskStore: { get: vi.fn(async (id: string) => id === '42' ? running : null) },
  });
  app.addHook('onRequest', async (request) => {
    request.principal = { objectId: owner, tenantId: 'tenant', displayName: 'Owner' };
  });
  registerActivityKitRoutes(app, {
    store: {
      upsert: async (_owner, registration) => { registrations.push(registration); return true; },
      list: async () => [...registrations],
      remove: async () => {},
    },
    sender: { send: async (_token, content) => { pushes.push(content); return { accepted: true, invalidToken: false }; } },
  });
  registerNowRoutes(app);
  await app.ready();
  const registered = await app.inject({
    method: 'POST', url: '/ios/task-activities', payload: { taskID: '42', activityID: 'activity-1', pushToken: token },
  });
  expect(registered.statusCode).toBe(204);
  const nextPush = async () => {
    const count = pushes.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(pushes).toHaveLength(count + 1);
    return pushes.at(-1)!;
  };
  return { app, interactions, nextPush };
}

it('offers only this task’s pending approval, on fixed copy, and keeps the shape the installed app decodes', async () => {
  const { app, interactions, nextPush } = await setup();
  const before = await nextPush();
  // The installed app decodes these keys only; without an approval the content is unchanged.
  expect(Object.keys(before).sort()).toEqual(['activity', 'flowStep', 'phase', 'state']);
  expect(before).toMatchObject({ state: 'Working', activity: null, phase: 'running' });

  const answers = [
    interactions.requestConfirmation('send_mail', 'Send the mail to a named person', undefined, { channel: 'browser' }),
    interactions.requestConfirmation('delete', 'Delete branch for task 43', undefined, { channel: 'browser', factoryTaskId: '43' }),
    interactions.requestConfirmation('merge', 'Merge pull request 7 into main', undefined, { channel: 'browser', factoryTaskId: '42' }),
  ].map((answer) => answer.catch((error: unknown) => error));
  await vi.advanceTimersByTimeAsync(0);
  const linked = interactions.pendingBrowserConfirmations().find(({ actionKind }) => actionKind === 'merge')!;
  const waiting = await nextPush();
  expect(waiting).toEqual({
    ...before,
    state: 'Needs you',
    phase: 'waiting',
    approval: { confirmationId: linked.id, actionKind: 'merge', summary: 'Approve a merge', expiresAt: linked.expiresAt },
  });
  const payload = activityPayload(waiting, Date.now()).toString();
  expect(payload).not.toContain('pull request 7');
  // The approval expires within five minutes, so the activity goes stale with it.
  expect((JSON.parse(payload) as { aps: { 'stale-date': number } }).aps['stale-date'])
    .toBe(Math.floor(Date.parse(linked.expiresAt) / 1000));

  // Answered from another surface through the shared route: the activity drops the approval.
  const answered = await app.inject({
    method: 'POST', url: `/now/confirmations/${linked.id}`, payload: { decision: 'approve' },
  });
  expect(answered.statusCode).toBe(204);
  expect(await nextPush()).toEqual(before);
  await interactions.expirePendingConfirmations();
  await Promise.all(answers);
  await app.close();
});

it('drops an approval when it expires', async () => {
  const { app, interactions, nextPush } = await setup();
  const before = await nextPush();
  const answer = interactions.requestConfirmation('merge', 'Merge pull request 7 into main', undefined, {
    channel: 'browser', factoryTaskId: '42', lifetimeSeconds: 60,
  }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect((await nextPush()).approval?.actionKind).toBe('merge');
  await vi.advanceTimersByTimeAsync(59_000);
  expect(interactions.pendingFactoryTaskConfirmation?.('42')).toBeUndefined();
  expect(await nextPush()).toEqual(before);
  expect(await answer).toBeInstanceOf(Error);
  await app.close();
});
