import { randomUUID } from 'node:crypto';
import { applyMigrations, readMigrations } from './migrations.js';
import { createApprovalNotificationStore } from './approval-notification-store.js';
import { createTaskStatusNotificationStore } from './task-status-notification-store.js';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createChecksLoopStore } from './checks-loop-store.js';
import { loadDatabaseConfig } from './config.js';
import { createWebhookDeliveryStore } from './webhook-delivery-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
const repository = 'example/jarvis';
const branch = 'jarvis/task-1';
const headSha = 'a'.repeat(40);
const runId = 47205065179;
const owner = randomUUID();

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  await createApprovalNotificationStore(pool).upsert(owner, {
    deviceToken: 'cb'.repeat(32), showActions: true, timeZone: 'Europe/Copenhagen',
  });
  await pool.request().batch(`
    INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
    VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');
    INSERT dbo.jarvis_sessions (channel, language) VALUES (N'chat', N'en');
    INSERT dbo.messages (jarvis_session_id, role, text) VALUES (1, N'dan', N'Start a task');
    INSERT dbo.tasks (project_id, origin_message_id, title, request, source, agent, branch)
    VALUES (1, 1, N'Fix health check', N'Fix health check', N'chat', N'copilot', N'jarvis/task-1');`);
  await createWebhookDeliveryStore(pool).recordPullRequest({
    kind: 'pull_request', repository, number: 7, branch, headSha,
    state: 'open', openedAt: '2026-12-03T19:00:00Z', mergedAt: null,
  });
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}];`);
  }
  await administrator.close();
});

it('links by the current task branch and head and notifies the original chat once per workflow attempt', async () => {
  const deliveries = createWebhookDeliveryStore(pool);
  const announce = vi.fn();
  const checks = createChecksLoopStore(pool, announce, owner);
  const receive = (runAttempt: number, status: 'queued' | 'completed') => deliveries.record({
    deliveryId: randomUUID(), event: 'workflow_run', outcome: 'ok',
    mapping: {
      kind: 'workflow_run', repository, id: runId, name: 'Apple Watch build', event: 'pull_request',
      branch, headSha, runNumber: 70, runAttempt, pullRequestNumbers: [],
      status, conclusion: status === 'completed' ? 'failure' : null,
      startedAt: null, completedAt: status === 'completed' ? '2026-12-03T19:01:00Z' : null,
    },
  });
  await receive(1, 'completed');
  const first = await checks.getFailedRun(repository, runId);
  expect(first).toMatchObject({ taskId: '1', pullRequestNumber: 7, attempt: 1, notified: false });
  await Promise.all([
    checks.notify(first!, 'First cancellation', 'First cancellation'),
    checks.notify(first!, 'First cancellation', 'First cancellation'),
  ]);
  expect(await checks.getFailedRun(repository, runId)).toMatchObject({ notified: true });
  await receive(2, 'queued');
  await receive(1, 'completed');
  expect(await checks.getFailedRun(repository, runId)).toBeNull();

  await receive(2, 'completed');
  const second = await checks.getFailedRun(repository, runId);
  expect(second).toMatchObject({ attempt: 2, notified: false });
  await checks.notify(second!, 'Second cancellation', 'Second cancellation');
  const { recordset } = await pool.request().query("SELECT text FROM dbo.messages WHERE role = N'jarvis' ORDER BY id;");
  expect(recordset).toEqual([{ text: 'First cancellation' }, { text: 'Second cancellation' }]);
  expect(announce).toHaveBeenCalledTimes(2);
  const outbox = await pool.request().input('owner', sql.UniqueIdentifier, owner).query(
    'SELECT preview FROM dbo.reply_notification_deliveries WHERE owner_object_id = @owner ORDER BY message_id;');
  expect(outbox.recordset.map(row => row.preview)).toEqual(['First cancellation', 'Second cancellation']);
});

it('deduplicates concurrent phase messages and per-device pushes, ignores older phases, and only links the current head', async () => {
  const store = createTaskStatusNotificationStore(pool, owner);
  const mapping = { kind: 'check_run' as const, repository, headSha, pullRequestNumbers: [7],
    status: 'completed' as const, conclusion: 'success' as const, id: 2, name: 'CI', branch, defaultBranch: 'main', completedAt: null };
  expect(await store.linkedTasks!(mapping)).toEqual(['1']);
  expect(await store.linkedTasks!({ ...mapping, headSha: 'b'.repeat(40) })).toEqual([]);
  expect(await store.linkedTasks!({ ...mapping, pullRequestNumbers: [8] })).toEqual([]);
  const message = { sessionId: '1', text: 'Ready for review.', language: 'en' as const };
  expect((await Promise.all([store.deliver('1', 'review', message), store.deliver('1', 'review', message)])).sort()).toEqual([false, true]);
  expect(await store.deliver('1', 'checks', message)).toBe(false);
  const { recordset } = await pool.request().input('owner', sql.UniqueIdentifier, owner).query(
    `SELECT m.text, d.preview, d.state FROM dbo.messages m LEFT JOIN dbo.reply_notification_deliveries d
      ON d.message_id = m.id AND d.owner_object_id = @owner WHERE m.jarvis_session_id = 1 AND m.text = N'Ready for review.';`);
  expect(recordset).toEqual([{ text: message.text, preview: message.text, state: 'pending' }]);
});
