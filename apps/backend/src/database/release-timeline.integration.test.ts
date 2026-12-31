import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project } from '../factory/projects.js';
import { createReleaseCapture } from '../factory/release-capture.js';
import { registerReleaseTimelineRoutes } from '../factory/release-timeline-routes.js';
import { nowId, type TimelineMember } from '../factory/release-timeline.js';
import type { ReleaseEvidenceReader } from '../github/release-evidence.js';
import { mapGithubWebhook } from '../github/webhook-mapping.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readDownMigration, readMigrations } from './migrations.js';
import { createReleaseTimelineStore } from './release-timeline-store.js';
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
const store = createReleaseTimelineStore(pool);
const started = Date.now();
const iso = (at: number) => new Date(at).toISOString();
/** The next instant after everything recorded so far, so a new release follows the earlier pictures. */
const tick = async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return Date.now();
};
const sha = (letter: string) => letter.repeat(40);
let project: Project;
let staleNow = '';

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  const { recordset } = await pool.request().query<{ id: string }>(
    `INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
      VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');
    SELECT CONVERT(varchar(19), SCOPE_IDENTITY()) AS id;`);
  project = { id: recordset[0]!.id, repo: repository, name: 'Jarvis', default_branch: 'main', active: true } as Project;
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

function run(id: number, finished: number, extra: Record<string, unknown> = {}) {
  return deliver('workflow_run', { workflow_run: {
    id, name: 'Deploy', event: 'push', head_branch: 'main', head_sha: sha('a'), run_number: id % 1000, run_attempt: 1,
    status: 'completed', conclusion: 'success', path: '.github/workflows/deploy.yml', run_started_at: iso(finished - 60_000),
    updated_at: iso(finished), pull_requests: [], html_url: `https://github.com/${repository}/actions/runs/${id}`, ...extra,
  }, workflow: { name: 'Deploy' } });
}

const releases = async () => (await store.points(project.id, { limit: 50 }))!
  .map((point) => [point.runId, point.attempt, point.outcome, point.observation]);

const member = (number: number, group: TimelineMember['group']): TimelineMember =>
  ({ number, group, title: `Item ${number}`, headline: 'Sample', ...(group === 'done' ? { closedAt: iso(started) } : {}) });
const first = [member(1, 'queued'), member(2, 'working'), member(5, 'working')];
const second = [member(1, 'queued'), member(2, 'working'), member(5, 'toTest'), member(6, 'queued')];
const third = [member(1, 'working'), member(2, 'working'), member(5, 'done'), member(6, 'queued')];

const job = (name: string, conclusion: string) => ({ name, conclusion, steps: [] });
const compared: string[] = [];
const evidence: ReleaseEvidenceReader = {
  jobs: async (_repository, runId, attempt) => runId === 1001 && attempt === 1 ? [job('Backend (ACR and Container Apps)', 'failure')]
    : runId === 1003 ? [job('Plan', 'success'), job('Infrastructure (Bicep)', 'success')]
      : [job('Plan', 'success'), job('Backend (ACR and Container Apps)', 'success')],
  compare: async (_repository, base, head) => {
    compared.push(`${base[0]}...${head[0]}`);
    return { status: 'ahead', total: 1, commits: [{ sha: head, message: '5: Sample change (#51)' }] };
  },
};
const capture = createReleaseCapture({
  store: () => store,
  projects: async () => [project],
  evidence: () => evidence,
  naming: async () => async (number) => ({ number, linkedIssues: [5], refsIssues: [] }),
  now: () => Date.now(),
  log: { warn: () => undefined },
});
const observe = async (at: number, members: TimelineMember[], complete = true) => {
  capture.observed(project, { startedAt: at, observedAt: at, complete, members });
  await capture.idle();
};

describe('release history from webhooks to the routes', () => {
  it('keeps every attempt once, ignores echoes and non-releases, and gives each picture only to its own release', async () => {
    const failedAt = await tick();
    await run(1001, failedAt, { conclusion: 'failure' });
    await run(1001, failedAt, { conclusion: 'failure' });
    expect(await releases()).toEqual([[1001, 1, 'failure', 'pending']]);
    await observe(await tick(), first);
    expect(await releases()).toEqual([[1001, 1, 'failure', 'observed']]);

    await run(1001, await tick(), { run_attempt: 2, head_sha: sha('b') });
    await run(1005, await tick(), { conclusion: 'skipped', head_sha: sha('c') });
    await run(1006, await tick(), { name: 'iOS TestFlight', event: 'workflow_dispatch', display_title: 'Check TestFlight build 7',
      path: '.github/workflows/ios-testflight.yml' });
    await deliver('deployment_status', {
      deployment: { id: 77, sha: sha('b'), environment: 'production' },
      deployment_status: { state: 'success', created_at: iso(await tick()), log_url: `https://github.com/${repository}/actions/runs/1001` },
    });
    const uploadedAt = await tick();
    await run(1002, uploadedAt, { name: 'iOS TestFlight', event: 'workflow_dispatch', display_title: 'Upload TestFlight build 2',
      run_number: 2, path: '.github/workflows/ios-testflight.yml', head_sha: sha('d') });
    expect(await store.hasPending(project.id)).toBe(true);
    await observe(await tick(), second);
    // The upload came after the retried deployment, so the deployment's own moment was never seen.
    expect(await releases()).toEqual([
      [1002, 1, 'success', 'observed'], [1001, 2, 'success', 'missed'], [1001, 1, 'failure', 'observed'],
    ]);

    // A release that arrives late, having happened before the upload's picture, takes that picture away again, so a Now id
    // that named it expires.
    const before = (await store.points(project.id, { limit: 1 }))![0]!;
    staleNow = nowId(before.observationId!, { id: before.id, observationId: before.observationId! }, before.observedAt!, false);
    await run(1003, uploadedAt + 1, { head_sha: sha('e') });
    expect((await releases())[1]).toEqual([1002, 1, 'success', 'missed']);
    await observe(await tick(), third, false);
    expect((await releases())[0]).toEqual([1003, 1, 'success', 'observed']);
    // The complete reading of the same release replaces the partial one.
    await observe(await tick(), third);
    const newest = (await store.points(project.id, { limit: 1 }))![0]!;
    expect((await store.observations(project.id, [newest.observationId!])).get(newest.observationId!)!.complete).toBe(true);
  });

  it('reads deliveries and contents in the background and serves the same rows, Now and detail', async () => {
    const points = (await store.points(project.id, { limit: 50 }))!;
    expect(points.map((point) => [point.runId, point.delivery, point.build])).toEqual(
      [[1003, 'none', null], [1002, 'uploaded', 2], [1001, 'live', null], [1001, 'none', null]]);
    expect(points[0]!.issueCount).toBe(1);
    expect(compared).toContain('b...e');
    expect(await store.points(project.id, { olderThan: '999999', limit: 5 })).toBeNull();
    expect((await store.points(project.id, { olderThan: points[1]!.id, limit: 5 }))!.map((point) => point.id))
      .toEqual([points[2]!.id, points[3]!.id]);

    const app = Fastify();
    app.decorate('releaseTimelineStore', store as never);
    app.decorate('projectStore', { list: async () => [project] } as never);
    const readAt = Date.now();
    registerReleaseTimelineRoutes(app, () => ({
      classification: async () => ({ members: third, observedAt: readAt, complete: true, stale: false }),
    }) as never);
    const list = await app.inject(`/factory/projects/${project.id}/release-timeline`);
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.now).toMatchObject({ status: 'ready', counts: { queued: 1, working: 2, toTest: 0, done: 1 } });
    expect(body.now.id).toMatch(/^now-/u);
    const rows = body.days.flatMap((day: { points: unknown[] }) => day.points);
    expect(rows.map((row: { observation: string }) => row.observation)).toEqual(['observed', 'missed', 'missed', 'observed']);
    expect(rows[0].changes.since).toMatchObject({ pointId: points[3]!.id, skippedPoints: 2 });
    expect(rows[0].changes.groups.done).toMatchObject({ before: 0, after: 1, added: [5] });

    const nowDetail = await app.inject(`/factory/projects/${project.id}/release-timeline/${body.now.id}`);
    expect(nowDetail.statusCode).toBe(200);
    expect(nowDetail.json().now.counts).toEqual(body.now.counts);
    const detail = await app.inject(`/factory/projects/${project.id}/release-timeline/${points[0]!.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().movements).toContainEqual({ from: 'working', to: 'done', count: 1, issues: [5] });
    // The first upload has no earlier one to compare with, so no build is claimed for the item.
    expect(detail.json().items.find((item: { number: number }) => item.number === 5))
      .toMatchObject({ current: { group: 'done' }, builds: [], servers: [{ pointId: points[0]!.id }] });
    expect((await app.inject(`/factory/projects/${project.id}/release-timeline/999999`)).statusCode).toBe(404);
    for (const expired of [staleNow, 'now-999999-0-0-1-0']) {
      expect((await app.inject(`/factory/projects/${project.id}/release-timeline/${expired}`)).statusCode).toBe(410);
    }
    expect((await app.inject(`/factory/projects/${project.id}/release-timeline/now-x`)).statusCode).toBe(400);
    await app.close();
  });

  it('reverses and re-applies the migration', async () => {
    // Runs the two scripts directly, so later migrations do not change what this checks.
    const name = '0178_factory_release_timeline.sql';
    await pool.request().batch((await readDownMigration(name)).sql);
    await pool.request().batch((await readMigrations()).find((migration) => migration.name === name)!.sql);
    expect(await store.points(project.id, { limit: 1 })).toEqual([]);
  });
});
