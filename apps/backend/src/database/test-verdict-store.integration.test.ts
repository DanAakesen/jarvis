import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { TestVerdictRecord, TestVerdictStore } from '../factory/test-verdict-store.js';
import { checkVerdictOwnership } from '../factory/test-verdict-ownership.testkit.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readDownMigration, readMigrations, revertMigration } from './migrations.js';
import { createTestVerdictStore } from './test-verdict-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
let projectId = '';

async function insertProject(target: sql.ConnectionPool): Promise<string> {
  const inserted = await target.request().query<{ id: string }>(`INSERT dbo.projects
      (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
    OUTPUT CONVERT(varchar(20), inserted.id) AS id
    VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');`);
  return inserted.recordset[0]!.id;
}

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  projectId = await insertProject(pool);
});

afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${database}];`);
  }
  await administrator.close();
});

const record = (issue: number, change: Partial<TestVerdictRecord> = {}): TestVerdictRecord => ({
  requestId: randomUUID(), projectId, issue, revision: 'r'.repeat(32), verdict: 'failed', reasons: ['crashes'],
  note: 'Æøå note — private', build: '412', fingerprint: 'f'.repeat(64), asked: '123456789', ...change,
});

async function own(store: TestVerdictStore, requestId: string): Promise<string> {
  const lease = await store.lease(requestId, 60);
  expect(lease).toHaveProperty('owner');
  return (lease as { owner: string }).owner;
}

it('keeps one verdict per revision and hands it to one worker at a time', async () => {
  const store = createTestVerdictStore(pool);
  const first = record(1);
  expect(await store.claim(first)).toBe('claimed');
  expect(await store.claim(first)).toBe('duplicate');
  expect(await store.claim(record(1, { verdict: 'approved', reasons: [] }))).toBe('conflict');
  const [left, right] = await Promise.all([store.claim(record(2)), store.claim(record(2))]);
  expect([left, right].sort()).toEqual(['claimed', 'conflict']);
  expect(await store.get(first.requestId)).toMatchObject({ ...first, status: 'pending', attempts: 0 });

  const owner = await own(store, first.requestId);
  expect(await store.lease(first.requestId, 60)).toBe('busy');
  await store.release(first.requestId, owner);
  expect(await store.get(first.requestId)).toMatchObject({ attempts: 1 });
  const again = await own(store, first.requestId);
  expect((await store.pending(10)).map((row) => row.requestId)).not.toContain(first.requestId);
  expect(await store.current(projectId)).toEqual(new Map());

  expect(await store.complete(first.requestId, again)).toBe(true);
  expect(await store.discard(first.requestId, again)).toBe(false);
  expect(await store.get(first.requestId)).toMatchObject({ status: 'done' });
});

it('lets only the current owner write or finish a verdict', async () => {
  await checkVerdictOwnership(createTestVerdictStore(pool), record);
});

it('adds the owner and event to verdicts saved without them and rolls back without losing them', async () => {
  const name = '0177_factory_test_verdict_owner.sql';
  const earlier = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
  await administrator.request().batch(`CREATE DATABASE [${earlier}];`);
  const upgraded = new sql.ConnectionPool({ ...configuration, database: earlier });
  try {
    await upgraded.connect();
    const migrations = await readMigrations();
    const added = migrations.findIndex((migration) => migration.name === name);
    const before = migrations.slice(0, added);
    const after = migrations.slice(0, added + 1);
    await applyMigrations(upgraded, before);
    const project = await insertProject(upgraded);
    // As the release without these columns saved them: one waiting, one it is still writing.
    const waiting = record(5, { projectId: project });
    const writing = record(6, { projectId: project });
    for (const [saved, seconds] of [[waiting, null], [writing, 60]] as const) {
      await upgraded.request()
        .input('request', sql.UniqueIdentifier, saved.requestId)
        .input('project', sql.BigInt, saved.projectId)
        .input('issue', sql.Int, saved.issue)
        .input('revision', sql.VarChar(64), saved.revision)
        .input('note', sql.NVarChar(2000), saved.note)
        .input('fingerprint', sql.Char(64), saved.fingerprint)
        .input('seconds', sql.Int, seconds)
        .query(`INSERT dbo.factory_test_verdicts
            (request_id, project_id, issue_number, revision, verdict, reasons, note, fingerprint, lease_until)
          VALUES (@request, @project, @issue, @revision, 'failed', N'["crashes"]', @note, @fingerprint,
            DATEADD(second, @seconds, SYSUTCDATETIME()));`);
    }

    expect(await applyMigrations(upgraded, after)).toEqual([name]);
    const store = createTestVerdictStore(upgraded);
    expect(await store.get(waiting.requestId)).toMatchObject({ status: 'pending', asked: null });
    expect(await store.lease(writing.requestId, 60)).toBe('busy');
    expect(await store.renew(writing.requestId, randomUUID(), 60)).toBe(false);
    expect(await store.complete(writing.requestId, randomUUID())).toBe(false);
    expect(await store.complete(waiting.requestId, await own(store, waiting.requestId))).toBe(true);

    await revertMigration(upgraded, after, await readDownMigration(name));
    const { recordset } = await upgraded.request().query(`SELECT COL_LENGTH(N'dbo.factory_test_verdicts', N'lease_owner') AS owner,
      COL_LENGTH(N'dbo.factory_test_verdicts', N'asked_event') AS asked, status
      FROM dbo.factory_test_verdicts ORDER BY issue_number;`);
    expect(recordset).toEqual([{ owner: null, asked: null, status: 'done' }, { owner: null, asked: null, status: 'pending' }]);

    expect(await applyMigrations(upgraded, after)).toEqual([name]);
    expect(await store.get(writing.requestId)).toMatchObject({ status: 'pending', note: writing.note });
  } finally {
    await upgraded.close();
    await administrator.request().batch(`ALTER DATABASE [${earlier}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${earlier}];`);
  }
});

it('tells the standing verdict and keeps the note out of everything but the feedback', async () => {
  const store = createTestVerdictStore(pool);
  const failed = record(3);
  await store.claim(failed);
  await store.complete(failed.requestId, await own(store, failed.requestId));
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: 'failed', rounds: 1, revision: failed.revision });
  expect(await store.feedback(projectId, [3, 4])).toEqual(new Map([[3, { reasons: ['crashes'], note: failed.note }]]));

  await store.supersede(projectId, 3);
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: null, rounds: 1 });
  expect(await store.feedback(projectId, [3])).toEqual(new Map());

  const approved = record(3, { revision: 's'.repeat(32), verdict: 'approved', reasons: [], note: null });
  await store.claim(approved);
  await store.complete(approved.requestId, await own(store, approved.requestId));
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: 'approved', rounds: 2 });
  expect(await store.feedback(projectId, [3])).toEqual(new Map());

  const refused = record(4);
  await store.claim(refused);
  await store.reject(refused.requestId, await own(store, refused.requestId));
  expect((await store.current(projectId)).has(4)).toBe(false);
  expect(await store.claim(record(4))).toBe('claimed');
});
