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

it('shares one sleep goal with Chat and progress without overwriting other profile fields', async () => {
  const owner = randomUUID();
  const request = { server: { ownerObjectId: owner }, principal: { objectId: owner } } as unknown as FastifyRequest;
  const settings = SleepTargetStore.forRequest(pool, request);
  const chat = SqlHealthCoachStore.forRequest(pool, request);
  const profile = async () => (await chat.profile(signal)).profile!;
  const progress = async () => (await createHealthProgress(pool, owner).read({ period: 'day' }, signal)).targets.sleepHours;

  await expect(settings.read(signal)).resolves.toEqual({ sleepHours: null, updatedAt: null });
  await expect(settings.write(7, signal)).rejects.toThrow(/coach profile is configured/);
  await expect(progress()).resolves.toBeNull();

  await pool.request().input('owner', sql.UniqueIdentifier, owner).query(`INSERT daily.coach_profiles
    (owner_object_id,display_name,primary_goal,current_phase,date_of_birth,deficit_rate,protein_minimum_grams,protein_per_kg,
      sleep_target_hours,steps_target,gym_target_weekly,run_target_weekly,coaching_intensity,profanity_preference,created_at,updated_at)
    VALUES(@owner,'Synthetic','Synthetic goal','base','1990-01-01',0.2,150,1.8,7.25,11000,4,2,'steady','none',
      '2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');`);
  const before = await profile();

  await expect(settings.write(6.75, signal)).resolves.toMatchObject({ sleepHours: 6.75 });
  const saved = await profile();
  expect(saved).toEqual({ ...before, sleepTargetHours: 6.75, revision: '2', updatedAt: saved.updatedAt });
  await expect(progress()).resolves.toBe(6.75);
  await settings.write(6.75, signal);
  expect((await profile()).revision).toBe('2');

  // Chat still holds revision 1, so it cannot put an old sleep goal back.
  await expect(chat.updateProfile({ sleepTargetHours: 9 }, 1n, signal)).rejects.toThrow(/changed/);
  await chat.updateProfile({ sleepTargetHours: 0, primaryGoal: 'Changed in Chat' }, 2n, signal);
  await expect(settings.read(signal)).resolves.toMatchObject({ sleepHours: 0 });
  await expect(progress()).resolves.toBe(0);

  const [chatResult] = await Promise.allSettled([
    chat.updateProfile({ displayName: 'Changed while saving' }, 3n, signal),
    settings.write(8.5, signal),
  ]);
  const after = await profile();
  expect(after).toMatchObject({ sleepTargetHours: 8.5, primaryGoal: 'Changed in Chat', stepsTarget: before.stepsTarget });
  expect(after.displayName).toBe(chatResult.status === 'fulfilled' ? 'Changed while saving' : 'Synthetic');

  await Promise.all([settings.write(7.5, signal), settings.write(8, signal)]);
  expect([7.5, 8]).toContain((await settings.read(signal)).sleepHours);
});
