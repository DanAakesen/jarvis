import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';
import { sqlMailStore } from '../google/mail-store.js';
import { createMailSync } from '../google/mail-sync-engine.js';
import { sqlMailSyncStore } from '../google/mail-sync-store.js';
import { describeMailSyncStoreContract } from '../google/mail-sync-store.testkit.js';
import { fakeGmail } from '../google/mail-sync-testkit.js';
import { digest } from '../google/mail-session.js';
import { createCooldown, createQuota } from '../google/mail-throttle.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const database = `jarvis_mailsync_${randomUUID().replaceAll('-', '')}`;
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

describeMailSyncStoreContract('SQL', async () => ({ store: sqlMailSyncStore(pool), account: () => randomUUID().replaceAll('-', '').padEnd(64, '0') }));

describe('SQL mirror with the sync engine', () => {
  it('syncs, survives a restart, serves reads without Gmail and keeps owners apart', async () => {
    const owner = randomUUID();
    const gmail = fakeGmail('owner@example.org');
    const account = digest('mail', owner, 'owner@example.org');
    const accounts = sqlMailStore(pool);
    await accounts.bindAccount(owner, account);
    const store = sqlMailSyncStore(pool);
    const build = () => createMailSync({ owner, google: gmail.google, store: sqlMailSyncStore(pool), quota: createQuota(1e9, 1e9, 1e9), cooldown: createCooldown(owner),
      autoDrive: false, gapMs: 0, recent: 30 });
    gmail.fill(150);
    gmail.send('t0000', { file: { name: 'a.pdf', data: 'BYTES' } });
    const first = build();
    await first.ensure(account);
    for (let i = 0; i < 100 && (await first.run(account)) === 'more'; i++);
    first.stop();
    gmail.fail(() => new Error('offline'));
    gmail.reset();
    const second = build();
    expect(await second.describe(account)).toMatchObject({ phase: 'idle', historyComplete: true, counts: { threads: 150 } });
    expect(await store.accounts(owner)).toEqual([account]);
    expect(await store.accounts(randomUUID())).toEqual([]);
    const opened = await Promise.all(Array.from({ length: 100 }, (_, i) => store.thread(account, `t${String(i + 1).padStart(4, '0')}`)));
    expect(opened.every(t => t?.messages[0]?.state === 'ready')).toBe(true);
    const hits = await store.threads(account, { labels: ['INBOX'], notLabels: ['TRASH'], terms: [{ kind: 'x', token: 'invoice3', exact: false, not: false }], limit: 50 });
    expect(hits.items.length).toBe(15);
    expect(gmail.count()).toBe(0);
    gmail.fail(undefined);
    gmail.relabel('t0002', ['STARRED']);
    const state = (await store.state(account))!;
    await second.run(account, { force: true });
    expect((await store.changes(account, state.generation, state.seq, 10)).changed).toEqual(['t0002']);
    expect((await store.thread(account, 't0002'))!.summary.labelIds).toContain('STARRED');
    second.stop();
  });
});
