import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { TestVerdictRecord } from '../factory/test-verdict-store.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { createTestVerdictStore } from './test-verdict-store.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_ci_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database });
let projectId = '';

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${database}];`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
  const inserted = await pool.request().query<{ id: string }>(`INSERT dbo.projects
      (name, repo, default_branch, default_agent, policy, sandbox_size, tech)
    OUTPUT CONVERT(varchar(20), inserted.id) AS id
    VALUES (N'Jarvis', N'example/jarvis', N'main', N'copilot', N'deliver_pr', N'1x2', N'node');`);
  projectId = inserted.recordset[0]!.id;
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
  note: 'Æøå note — private', build: '412', fingerprint: 'f'.repeat(64), ...change,
});

it('keeps one verdict per revision and hands it to one worker at a time', async () => {
  const store = createTestVerdictStore(pool);
  const first = record(1);
  expect(await store.claim(first)).toBe('claimed');
  expect(await store.claim(first)).toBe('duplicate');
  expect(await store.claim(record(1, { verdict: 'approved', reasons: [] }))).toBe('conflict');
  const [left, right] = await Promise.all([store.claim(record(2)), store.claim(record(2))]);
  expect([left, right].sort()).toEqual(['claimed', 'conflict']);
  expect(await store.get(first.requestId)).toMatchObject({ ...first, status: 'pending', attempts: 0 });

  expect(await store.lease(first.requestId, 60)).toBe(true);
  expect(await store.lease(first.requestId, 60)).toBe(false);
  await store.release(first.requestId);
  expect(await store.get(first.requestId)).toMatchObject({ attempts: 1 });
  expect(await store.lease(first.requestId, 60)).toBe(true);
  expect((await store.pending(10)).map((row) => row.requestId)).not.toContain(first.requestId);
  expect(await store.current(projectId)).toEqual(new Map());

  await store.complete(first.requestId);
  await store.discard(first.requestId);
  expect(await store.get(first.requestId)).toMatchObject({ status: 'done' });
});

it('tells the standing verdict and keeps the note out of everything but the feedback', async () => {
  const store = createTestVerdictStore(pool);
  const failed = record(3);
  await store.claim(failed);
  await store.complete(failed.requestId);
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: 'failed', rounds: 1, revision: failed.revision });
  expect(await store.feedback(projectId, [3, 4])).toEqual(new Map([[3, { reasons: ['crashes'], note: failed.note }]]));

  await store.supersede(projectId, 3);
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: null, rounds: 1 });
  expect(await store.feedback(projectId, [3])).toEqual(new Map());

  const approved = record(3, { revision: 's'.repeat(32), verdict: 'approved', reasons: [], note: null });
  await store.claim(approved);
  await store.complete(approved.requestId);
  expect((await store.current(projectId)).get(3)).toMatchObject({ verdict: 'approved', rounds: 2 });
  expect(await store.feedback(projectId, [3])).toEqual(new Map());

  const refused = record(4);
  await store.claim(refused);
  await store.reject(refused.requestId);
  expect((await store.current(projectId)).has(4)).toBe(false);
  expect(await store.claim(record(4))).toBe('claimed');
});
