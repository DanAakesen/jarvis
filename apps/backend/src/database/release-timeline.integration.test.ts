import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Project } from '../factory/projects.js';
import { createReleaseCapture, type ReleaseCapture } from '../factory/release-capture.js';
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

async function deliver(event: string, payload: Record<string, unknown>, from = repository): Promise<void> {
  const mapping = mapGithubWebhook(event, { repository: { full_name: from, default_branch: 'main' }, ...payload });
  expect(mapping).toBeDefined();
  expect(await deliveries.record({ deliveryId: randomUUID(), event, outcome: 'ok', mapping: mapping! })).toBe(true);
}

function run(id: number, finished: number, extra: Record<string, unknown> = {}, from = repository) {
  return deliver('workflow_run', { workflow_run: {
    id, name: 'Deploy', event: 'push', head_branch: 'main', head_sha: sha('a'), run_number: id % 1000, run_attempt: 1,
    status: 'completed', conclusion: 'success', path: '.github/workflows/deploy.yml', run_started_at: iso(finished - 60_000),
    updated_at: iso(finished), pull_requests: [], html_url: `https://github.com/${from}/actions/runs/${id}`, ...extra,
  }, workflow: { name: 'Deploy' } }, from);
}

const scope = () => ({ projectId: project.id, repository });
const releases = async () => (await store.points(scope(), { limit: 50 }))!
  .map((point) => [point.runId, point.attempt, point.outcome, point.observation]);

async function addProject(name: string): Promise<Project> {
  const { recordset } = await pool.request().query<{ id: string }>(
    `INSERT dbo.projects (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
      VALUES (N'${name}', N'${name}', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');
    SELECT CONVERT(varchar(19), SCOPE_IDENTITY()) AS id;`);
  return { ...project, id: recordset[0]!.id, repo: name };
}

/** The routes over the real store, with the Overview answering for `read`. */
function routes(
  project: () => Project, members: TimelineMember[], read: () => string, keep: ReleaseCapture['keep'] = capture.keep,
  readAt = Date.now(),
) {
  const app = Fastify();
  app.decorate('releaseTimelineStore', store as never);
  app.decorate('projectStore', { list: async () => [project()] } as never);
  registerReleaseTimelineRoutes(app, () => ({
    classification: async () => ({ repository: read(), members, observedAt: readAt, complete: true, stale: false }),
  }) as never, keep);
  return app;
}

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
  // First, on an otherwise empty history: other rows change the query plans and with them the locks taken.
  it('commits every receipt, run and release of several projects delivering together', async () => {
    const repositories: string[] = [];
    for (const name of ['one', 'two', 'three']) {
      const added = await addProject(`example/${name}`);
      repositories.push(added.repo);
      // History already there, so the rows of the projects lie side by side in the indexes.
      await pool.request().batch(`WITH n AS (SELECT TOP (120) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS i FROM sys.all_objects)
        INSERT dbo.factory_release_points (project_id, repository, source, source_id, attempt, run_id, kind, target, outcome,
          delivery, delivery_detail, delivery_checked, head_sha, event_at, recorded_at)
        SELECT ${added.id}, N'${added.repo}', 'run', ${added.id} * 100000 + i, 1, ${added.id} * 100000 + i, 'server', N'Deploy',
          'success', 'live', N'Deployed', 1, REPLICATE('b', 40), DATEADD(MINUTE, -i, SYSUTCDATETIME()), SYSUTCDATETIME() FROM n;`);
    }
    const counts = async () => (await pool.request().query<{ receipts: number; runs: number; releases: number }>(`SELECT
      (SELECT COUNT(*) FROM dbo.webhook_deliveries) AS receipts, (SELECT COUNT(*) FROM dbo.workflow_runs) AS runs,
      (SELECT COUNT(*) FROM dbo.factory_release_points) AS releases;`)).recordset[0]!;
    const before = await counts();
    for (let batch = 0; batch < 60; batch += 1) {
      const finished = await tick();
      await Promise.all(repositories.map((from, index) => run(9_000_001 + batch * 10 + index, finished, {}, from)));
    }
    const after = await counts();
    expect([after.receipts - before.receipts, after.runs - before.runs, after.releases - before.releases]).toEqual([180, 180, 180]);
    // Gone again, so the tests below see only their own history.
    await pool.request().batch(`DELETE p FROM dbo.factory_release_points AS p
      INNER JOIN dbo.projects AS j ON j.id = p.project_id WHERE j.name IN (N'example/one', N'example/two', N'example/three');`);
  });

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
    expect(await store.hasPending(scope())).toBe(true);
    await observe(await tick(), second);
    // The upload came after the retried deployment, so the deployment's own moment was never seen.
    expect(await releases()).toEqual([
      [1002, 1, 'success', 'observed'], [1001, 2, 'success', 'missed'], [1001, 1, 'failure', 'observed'],
    ]);

    // A release that arrives late, having happened before the upload's picture, takes that picture away again, so a Now id
    // that named it expires.
    const before = (await store.points(scope(), { limit: 1 }))![0]!;
    staleNow = nowId(before.observationId!, { id: before.id, observationId: before.observationId! }, before.observedAt!, false);
    await run(1003, uploadedAt + 1, { head_sha: sha('e') });
    expect((await releases())[1]).toEqual([1002, 1, 'success', 'missed']);
    await observe(await tick(), third, false);
    expect((await releases())[0]).toEqual([1003, 1, 'success', 'observed']);
    // The complete reading of the same release replaces the partial one.
    await observe(await tick(), third);
    const newest = (await store.points(scope(), { limit: 1 }))![0]!;
    expect((await store.observations(scope(), [newest.observationId!])).get(newest.observationId!)!.complete).toBe(true);
  });

  it('reads deliveries and contents in the background and serves the same rows, Now and detail', async () => {
    const points = (await store.points(scope(), { limit: 50 }))!;
    expect(points.map((point) => [point.runId, point.delivery, point.build])).toEqual(
      [[1003, 'none', null], [1002, 'uploaded', 2], [1001, 'live', null], [1001, 'unconfirmed', null]]);
    expect(points[0]!.issueCount).toBe(1);
    expect(compared).toContain('b...e');
    expect(await store.points(scope(), { olderThan: '999999', limit: 5 })).toBeNull();
    expect((await store.points(scope(), { olderThan: points[1]!.id, limit: 5 }))!.map((point) => point.id))
      .toEqual([points[2]!.id, points[3]!.id]);

    const app = routes(() => project, third, () => repository);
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
    // Forged times and pairs name no picture that was ever seen.
    const [, observationId, baselineId, baselineObservationId] = body.now.id.split('-');
    const forged = `now-${observationId}-${baselineId}-${baselineObservationId}-1000-0`;
    for (const expired of [staleNow, forged, 'now-999999-0-0-1-0']) {
      expect((await app.inject(`/factory/projects/${project.id}/release-timeline/${expired}`)).statusCode).toBe(410);
    }
    for (const invalid of ['now-x', body.now.id.replace(`-${baselineObservationId}-`, '-0-')]) {
      expect((await app.inject(`/factory/projects/${project.id}/release-timeline/${invalid}`)).statusCode).toBe(400);
    }
    await app.close();

    // Moving the project hides its history from the new repository, and moving it back finds it untouched.
    const moved = { ...project, repo: 'example/moved' };
    await pool.request().batch(`UPDATE dbo.projects SET repo = N'example/moved' WHERE id = ${project.id};`);
    let readFrom = repository;
    const after = routes(() => moved, third, () => readFrom);
    const empty = (await after.inject(`/factory/projects/${project.id}/release-timeline`)).json();
    expect(empty).toMatchObject({ historySince: null, days: [], now: { status: 'pending', counts: null } });
    readFrom = 'example/moved';
    for (const [path, status] of [[points[0]!.id, 404], [body.now.id, 410], [`?before=${points[0]!.id}`, 404]] as const) {
      const url = `/factory/projects/${project.id}/release-timeline${path.startsWith('?') ? path : `/${path}`}`;
      expect((await after.inject(url)).statusCode).toBe(status);
    }
    await run(1009, await tick(), {}, repository);
    await run(2001, await tick(), { head_sha: sha('f') }, 'example/moved');
    expect((await store.points({ projectId: project.id, repository: 'example/moved' }, { limit: 50 }))!.map((point) => point.runId))
      .toEqual([2001]);
    await pool.request().batch(`UPDATE dbo.projects SET repo = N'${repository}' WHERE id = ${project.id};`);
    expect((await store.points(scope(), { limit: 50 }))!.map((point) => point.id)).toEqual(points.map((point) => point.id));
    await after.close();
  });

  it('keeps a partial picture partial when the complete reading comes too late', async () => {
    const released = await tick();
    await run(1010, released, { head_sha: sha('1') });
    const seen = await tick();
    await store.observe(scope(), { startedAt: seen, observedAt: seen, complete: false, members: first }, true);
    const late = released + 21 * 60_000;
    await store.observe(scope(), { startedAt: late, observedAt: late, complete: true, members: first }, true);
    const point = (await store.points(scope(), { limit: 1 }))![0]!;
    expect(point).toMatchObject({ runId: 1010, observedAt: seen });
    expect((await store.observations(scope(), [point.observationId!])).get(point.observationId!)!.complete).toBe(false);
  });

  it('compares only with proven deliveries, waits for one that may be, and recompares on late evidence', async () => {
    const other = await addProject('example/baselines');
    const otherScope = { projectId: other.id, repository: other.repo };
    // Which jobs each run had: an application job, only the plan, something unknown, or not readable yet.
    const jobsOf = new Map<number, 'app' | 'plan' | 'lint' | 'down'>();
    let skew = 0;
    const reader = createReleaseCapture({
      store: () => store,
      projects: async () => [other],
      evidence: () => ({
        jobs: async (_repository, runId) => {
          const kind = jobsOf.get(runId)!;
          if (kind === 'down') throw new Error('GitHub is late');
          return [job('Plan', 'success'), ...kind === 'app' ? [job('Backend (ACR and Container Apps)', 'success')]
            : kind === 'lint' ? [job('Lint', 'success')] : []];
        },
        compare: async (_repository, _base, head) =>
          ({ status: 'ahead', total: 1, commits: [{ sha: head, message: 'Change\n\nRefs #9' }] }),
      }),
      naming: async () => async () => { throw new Error('unused'); },
      now: () => Date.now() + skew,
      log: { warn: () => undefined },
    });
    const release = async (id: number, letter: string, jobs: 'app' | 'plan' | 'lint' | 'down', finished?: number) => {
      jobsOf.set(id, jobs);
      await run(id, finished ?? await tick(), { head_sha: sha(letter) }, other.repo);
    };
    const read = async () => {
      const now = await tick();
      reader.observed(other, { startedAt: now, observedAt: now, complete: true, members: first });
      await reader.idle();
    };
    const of = async (runId: number) => {
      const listed = (await store.points(otherScope, { limit: 50 }))!.find((point) => point.runId === runId)!;
      return (await store.point(otherScope, listed.id))!;
    };
    const comparedWith = async (runId: number) => (await of(runId)).contents?.base?.[0] ?? null;

    await release(3001, '1', 'app');
    await read();
    await release(3002, '2', 'plan');
    await release(3003, '3', 'app');
    await read();
    await read();
    expect(await comparedWith(3003)).toBe('1');

    await release(3004, '4', 'down');
    const between = await tick();
    await release(3005, '5', 'app');
    await read();
    await read();
    expect((await of(3005)).contents).toBeNull();
    jobsOf.set(3004, 'app');
    skew = 16 * 60_000;
    await read();
    await read();
    expect(await comparedWith(3005)).toBe('4');

    // A release that happened between 3004 and 3005 is reported only now.
    await release(3006, '6', 'app', between);
    expect((await of(3005)).contents).toBeNull();
    await read();
    await read();
    expect(await comparedWith(3005)).toBe('6');
    expect((await of(3005)).issueCount).toBe(1);

    await release(3007, '7', 'lint');
    await release(3008, '8', 'app');
    await read();
    await read();
    expect(await of(3008)).toMatchObject({ issueCount: null, contents: { status: 'partial', base: sha('5') } });

    // A successful run the history never recorded, as while an older backend was serving.
    await release(3009, '9', 'app');
    await pool.request().batch('DELETE FROM dbo.factory_release_points WHERE run_id = 3009;');
    await release(3010, 'a', 'app');
    await read();
    await read();
    expect(await of(3010)).toMatchObject({ issueCount: null, contents: { status: 'partial', base: sha('8') } });

    // A successful retry that never became a release leaves what is between unknown, although its first attempt was recorded.
    jobsOf.set(3011, 'plan');
    await run(3011, await tick(), { conclusion: 'failure', head_sha: sha('d') }, other.repo);
    await run(3011, await tick(), { run_attempt: 2, head_sha: sha('d') }, other.repo);
    await pool.request().batch('DELETE FROM dbo.factory_release_points WHERE run_id = 3011 AND attempt = 2;');
    await release(3012, 'e', 'app');
    await read();
    await read();
    expect(await of(3012)).toMatchObject({ issueCount: null, contents: { status: 'partial', base: sha('a') } });

    // A production deployment used as the baseline later reports that it failed.
    const deployed = async (id: number, letter: string, state: 'success' | 'failure') => deliver('deployment_status', {
      deployment: { id, sha: sha(letter), environment: 'production' },
      deployment_status: { state, created_at: iso(await tick()) },
    }, other.repo);
    const ofDeployment = async (letter: string) => {
      const listed = (await store.points(otherScope, { limit: 50 }))!
        .find((point) => point.target === 'production' && point.sha === sha(letter))!;
      return (await store.point(otherScope, listed.id))!;
    };
    await deployed(81, 'b', 'success');
    await deployed(82, 'c', 'success');
    await read();
    expect((await ofDeployment('c')).contents?.base).toBe(sha('b'));
    await deployed(81, 'b', 'failure');
    expect((await ofDeployment('c')).contents).toBeNull();
    await read();
    expect((await ofDeployment('c')).contents).toMatchObject({ status: 'unknown', base: null });
  });

  it('records a reading at once while GitHub is still being read for an earlier release', async () => {
    const slow = await addProject('example/slow');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reader = createReleaseCapture({
      store: () => store,
      projects: async () => [slow],
      evidence: () => ({ jobs: async () => { await gate; return [job('Plan', 'success')]; }, compare: evidence.compare }),
      naming: async () => async () => { throw new Error('unused'); },
      now: () => Date.now(),
      log: { warn: () => undefined },
    });
    const observed = async () => {
      const now = await tick();
      reader.observed(slow, { startedAt: now, observedAt: now, complete: true, members: first });
    };
    await run(7001, await tick(), {}, slow.repo);
    await observed();
    await run(7002, await tick(), {}, slow.repo);
    await observed();
    await run(7003, await tick(), {}, slow.repo);
    const app = routes(() => slow, third, () => slow.repo, reader.keep, await tick());
    const list = (await app.inject(`/factory/projects/${slow.id}/release-timeline`)).json();
    expect(list.days.flatMap((day: { points: { observation: string }[] }) => day.points.map((point) => point.observation)))
      .toEqual(['pending', 'observed', 'observed']);
    release();
    await reader.idle();
    await app.close();
  });

  it('keeps what one reader proved when another of the same release gives up', async () => {
    const shared = await addProject('example/shared');
    const sharedScope = { projectId: shared.id, repository: shared.repo };
    await run(8001, await tick(), { head_sha: sha('1') }, shared.repo);
    await run(8002, await tick(), { head_sha: sha('2') }, shared.repo);
    const [later, earlier] = (await store.points(sharedScope, { limit: 5 }))!;
    const read = async (id: string) => (await store.point(sharedScope, id))!;
    await store.saveDelivery(earlier!.id, 'live', 'Deployed');
    await store.saveDelivery(earlier!.id, 'unconfirmed', 'Gave up');
    expect(await read(earlier!.id)).toMatchObject({ delivery: 'live', deliveryDetail: 'Deployed' });
    await store.saveDelivery(later!.id, 'unconfirmed', 'Gave up');
    await store.saveDelivery(later!.id, 'none', 'Nothing was deployed');
    await store.saveDelivery(later!.id, 'live', 'Too late');
    expect(await read(later!.id)).toMatchObject({ delivery: 'none' });

    const listed = { status: 'partial' as const, reason: 'Some pull requests could not be read', base: sha('1'), head: sha('2'), commits: [] };
    const gaveUp = { status: 'unknown' as const, reason: 'The changes could not be read', base: null, head: sha('2'), commits: [] };
    const both = await read(later!.id);
    const base = { id: earlier!.id, sha: sha('1'), eventAt: earlier!.eventAt };
    await store.saveContents(both, listed, { base, final: false });
    await store.saveContents(both, gaveUp, { base: null, final: true });
    expect(await read(later!.id)).toMatchObject({ contents: listed, contentsFinal: true });
    await store.saveContents(both, { ...listed, status: 'complete', reason: null }, { base, final: true });
    expect((await read(later!.id)).contents).toEqual(listed);
  });

  it('reverses and re-applies the migration', async () => {
    // Runs the two scripts directly, so later migrations do not change what this checks.
    const name = '0178_factory_release_timeline.sql';
    await pool.request().batch((await readDownMigration(name)).sql);
    await pool.request().batch((await readMigrations()).find((migration) => migration.name === name)!.sql);
    expect(await store.points(scope(), { limit: 1 })).toEqual([]);
  });
});
