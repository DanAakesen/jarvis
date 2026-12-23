import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqlHealthCoachStore } from '../health/coach-store.js';
import { createHealthProgress } from '../health/progress/service.js';
import { SleepTargetStore } from '../health/sleep-target.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readMigrations } from './migrations.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const name = `jarvis_sleep_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database: name });
const signal = new AbortController().signal;

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${name}];`);
  await administrator.request().batch(`ALTER DATABASE [${name}] SET AUTO_CLOSE OFF;`);
  await pool.connect();
  await applyMigrations(pool, await readMigrations());
});
afterAll(async () => {
  await pool.close();
  if (administrator.connected) {
    await administrator.request().batch(`IF DB_ID(N'${name}') IS NOT NULL BEGIN
      ALTER DATABASE [${name}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
      DROP DATABASE [${name}]; END;`);
  }
  await administrator.close();
});

const profiled = async (owner: string) => pool.request().input('owner', sql.UniqueIdentifier, owner).query(`INSERT daily.coach_profiles
    (owner_object_id,display_name,primary_goal,current_phase,date_of_birth,deficit_rate,protein_minimum_grams,protein_per_kg,
      sleep_target_hours,steps_target,gym_target_weekly,run_target_weekly,coaching_intensity,profanity_preference,created_at,updated_at)
    VALUES(@owner,'Synthetic','Synthetic goal','base','1990-01-01',0.2,150,1.8,7.25,11000,4,2,'steady','none',
      '2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');`);

const session = () => {
  const owner = randomUUID();
  const request = { server: { ownerObjectId: owner }, principal: { objectId: owner } } as unknown as FastifyRequest;
  return {
    owner,
    settings: SleepTargetStore.forRequest(pool, request),
    chat: SqlHealthCoachStore.forRequest(pool, request),
    progress: async () => (await createHealthProgress(pool, owner).read({ period: 'day' }, signal)).targets.sleepHours,
  };
};
const rows = async (owner: string) => (await pool.request().input('key', sql.NVarChar(128), `daily.sleep.${owner}.target-hours`)
  .query<{ value: string }>('SELECT value FROM dbo.settings WHERE [key]=@key;')).recordset;

it('saves a first sleep goal without a coach profile and once under concurrent saves', async () => {
  const { owner, settings, chat, progress } = session();
  const other = session();

  await expect(settings.read(signal)).resolves.toEqual({ sleepHours: null, updatedAt: null });
  await expect(progress()).resolves.toBeNull();

  const values = [6, 6.5, 7, 7.5, 8, 8.5];
  await Promise.all(values.map(value => settings.write(value, signal)));
  const stored = await rows(owner);
  expect(stored).toHaveLength(1);
  expect(values).toContain(Number(stored[0]!.value));
  await expect(progress()).resolves.toBe(Number(stored[0]!.value));

  await expect(settings.write(0, signal)).resolves.toMatchObject({ sleepHours: 0 });
  await expect(progress()).resolves.toBe(0);
  await expect(SleepTargetStore.forOwner(pool, owner).read(signal)).resolves.toMatchObject({ sleepHours: 0, updatedAt: expect.any(String) });
  await expect(chat.profile(signal)).resolves.toMatchObject({ status: 'not-configured', profile: null });
  await expect(other.settings.read(signal)).resolves.toEqual({ sleepHours: null, updatedAt: null });
  await expect(other.progress()).resolves.toBeNull();
});

it('keeps an older coach value until the first save and never changes the coach profile', async () => {
  const { owner, settings, chat, progress } = session();
  await profiled(owner);
  const profile = async () => (await chat.profile(signal)).profile!;
  const before = await profile();

  await expect(settings.read(signal)).resolves.toEqual({ sleepHours: 7.25, updatedAt: '2026-01-01T00:00:00.000Z' });
  await expect(progress()).resolves.toBe(7.25);

  await Promise.all([
    settings.write(6.75, signal),
    chat.updateProfile({ displayName: 'Changed while saving' }, 1n, signal),
  ]);
  await expect(progress()).resolves.toBe(6.75);
  const after = await profile();
  expect(after).toEqual({ ...before, displayName: 'Changed while saving', revision: '2', updatedAt: after.updatedAt });
});
