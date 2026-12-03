import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  for (const migration of ['0001_core_tables', '0002_sandbox_operations', '0009_github_release_records',
    '0011_alert_deduplication', '0020_chat_message_steering', '0117_factory_workflow_notifications']) {
    await pool.request().batch(await readFile(new URL(`../../../../db/migrations/${migration}.sql`, import.meta.url), 'utf8'));
  }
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
  const checks = createChecksLoopStore(pool, announce);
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
});
