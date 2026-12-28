import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeReleases } from '../factory/release-delivery.js';
import { mapGithubWebhook } from '../github/webhook-mapping.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createReleaseViewStore } from './release-view-store.js';
import { createWebhookDeliveryStore } from './webhook-delivery-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
const repository = 'example/jarvis';
const deliveries = createWebhookDeliveryStore(pool);
const sha = (letter: string) => letter.repeat(40);
const at = (minute: number) => `2026-12-28T10:${String(minute).padStart(2, '0')}:00Z`;

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  await pool.request().batch(`INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
    VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');`);
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}];`);
  }
  await administrator.close();
});

async function deliver(event: string, payload: Record<string, unknown>): Promise<void> {
  const mapping = mapGithubWebhook(event, { repository: { full_name: repository, default_branch: 'main' }, ...payload });
  expect(mapping).toBeDefined();
  expect(await deliveries.record({ deliveryId: randomUUID(), event, outcome: 'ok', mapping: mapping! })).toBe(true);
}

const push = (letter: string, minute: number) => deliver('push', {
  ref: 'refs/heads/main', after: sha(letter),
  repository: { full_name: repository, default_branch: 'main', pushed_at: at(minute) },
});

/** The fields of a signed `workflow_run` delivery as GitHub names them. */
const workflowRun = (run: {
  id: number; file: string; name: string; title: string; number: number; letter: string; branch: string;
  conclusion: string; event?: string;
}) => deliver('workflow_run', {
  action: 'completed',
  workflow: { name: 'iOS TestFlight' },
  workflow_run: {
    id: run.id, name: run.name, display_title: run.title, path: `.github/workflows/${run.file}`, run_number: run.number,
    run_attempt: 1, event: run.event ?? 'workflow_dispatch', head_branch: run.branch, head_sha: sha(run.letter),
    status: 'completed', conclusion: run.conclusion, run_started_at: at(30), updated_at: at(40), pull_requests: [],
  },
});

it('keeps a TestFlight upload failure on its production release and never invents one for a branch', async () => {
  await push('a', 1);
  await push('b', 2);
  await push('d', 3);
  await workflowRun({
    id: 1, file: 'deploy.yml', name: 'Deploy', title: 'Add a change', number: 12, letter: 'a', branch: 'main',
    conclusion: 'success', event: 'push',
  });
  // The bare workflow name, with the upload only in the title.
  await workflowRun({
    id: 2, file: 'ios-testflight.yml', name: 'iOS TestFlight', title: 'Upload TestFlight build 387', number: 387,
    letter: 'b', branch: 'main', conclusion: 'failure',
  });
  // A preview branch build: its commit is on no release.
  await workflowRun({
    id: 3, file: 'ios-testflight.yml', name: 'Upload TestFlight build 388', title: 'Upload TestFlight build 388',
    number: 388, letter: 'c', branch: 'round/iphone-2858', conclusion: 'failure',
  });
  // A receipt check reads an older build and records the current main commit.
  await workflowRun({
    id: 4, file: 'ios-testflight.yml', name: 'iOS TestFlight', title: 'Check TestFlight build 364', number: 389,
    letter: 'b', branch: 'main', conclusion: 'success',
  });
  // A preview deploy succeeds: stored and shown, but it is not production.
  await workflowRun({
    id: 5, file: 'deploy-preview.yml', name: 'Deploy preview', title: 'Add a change', number: 7, letter: 'd',
    branch: 'main', conclusion: 'success', event: 'push',
  });

  const records = await createReleaseViewStore(pool).read('1');
  const releases = describeReleases(records, null, Date.parse(at(59)));

  expect(releases.map(({ sha: commit, state, detail, status }) => [commit[0], state, detail, status])).toEqual([
    ['d', 'unconfirmed', 'Deploy preview succeeded; no production deployment is recorded', 'building'],
    ['b', 'failed', 'TestFlight upload run for build 387 failed', 'building'],
    ['a', 'current', 'Deploy succeeded', 'released'],
  ]);
  expect(records.workflowRuns.filter((run) => run.releaseId === null).map((run) => [run.workflow, run.conclusion]))
    .toEqual([['Upload TestFlight build 388', 'failure']]);
  expect(records.workflowRuns.map((run) => run.workflow).sort()).toEqual([
    'Deploy', 'Deploy preview', 'Upload TestFlight build 387', 'Upload TestFlight build 388', 'iOS TestFlight',
  ]);
});
