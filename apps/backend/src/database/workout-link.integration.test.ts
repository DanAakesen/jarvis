import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WorkoutEntriesStore, WorkoutLinkConflict } from '../health/gym/workouts-store.js';
import { HealthReadModel } from '../health/health/read-model.js';
import { readProgressRows } from '../health/progress/store.js';
import { loadDatabaseConfig } from './config.js';
import { applyMigrations, readDownMigration, readMigrations, revertMigration } from './migrations.js';

const configuration = loadDatabaseConfig();
if (!configuration || process.env.NODE_ENV !== 'test' || configuration.server !== '127.0.0.1') {
  throw new Error('Database integration tests require an isolated loopback SQL Server test configuration');
}
const name = `jarvis_link_${randomUUID().replaceAll('-', '')}`;
const administrator = new sql.ConnectionPool({ ...configuration, database: 'master' });
const pool = new sql.ConnectionPool({ ...configuration, database: name });
const signal = new AbortController().signal;

beforeAll(async () => {
  await administrator.connect();
  await administrator.request().batch(`CREATE DATABASE [${name}];`);
  await administrator.request().batch(`ALTER DATABASE [${name}] SET AUTO_CLOSE OFF;`);
  await pool.connect();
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

it('links one session to one Watch workout across the real queries and counts it once', async () => {
  const migrations = await readMigrations();
  const linkMigration = migrations.findIndex(migration => migration.name.endsWith('_workout_links.sql'));
  await applyMigrations(pool, migrations.slice(0, linkMigration + 1));

  const owner = randomUUID();
  const watch = (id: string, day: string) => pool.request()
    .input('owner', sql.UniqueIdentifier, owner).input('id', sql.NVarChar(256), id)
    .input('day', sql.Char(10), day).input('start', sql.NVarChar(64), `${day}T17:05:00Z`)
    .query(`INSERT daily.health_workouts
      (owner_object_id,id,workout_type,workout_date,start_at,end_at,duration_seconds,active_energy_value,active_energy_unit,ingestion_id,updated_at)
      VALUES (@owner,@id,N'traditional_strength_training',@day,@start,@start,3600,300,N'kcal',N'synthetic',@start);`);
  await watch('watch-a', '2026-06-01');
  await watch('watch-b', '2026-06-02');

  const store = WorkoutEntriesStore.forOwner(pool, owner, { publish: () => {} });
  const log = async (day: string, time: string) => (await store.create({
    idempotencyKey: randomUUID(), sessionType: 'other', muscleGroups: ['Chest'], title: 'Push',
    startedAt: `${day}T${time}:00.000Z`, durationMinutes: null, note: null,
  }, signal)).entry.id;
  const monday = await log('2026-06-01', '17:00');
  const tuesday = await log('2026-06-02', '07:00');
  const training = async () => (await HealthReadModel.forOwner(pool, owner).dashboardHistory('training', signal)) as
    { months: { total: number; activeKcal: number }[] };
  // Untouched history: monday matches by time, tuesday is ten hours from its Watch workout.
  expect((await training()).months).toMatchObject([{ total: 3, activeKcal: 600 }]);

  expect((await store.linkCandidates(monday, signal))!.map(item => item.appleWorkoutId)).toEqual(['watch-a', 'watch-b']);
  expect((await store.link(monday, 'watch-a', signal))!.appleWorkoutId).toBe('watch-a');
  await expect(store.link(tuesday, 'watch-a', signal)).rejects.toBeInstanceOf(WorkoutLinkConflict);
  expect((await store.linkCandidates(tuesday, signal))!.map(item => item.appleWorkoutId)).toEqual(['watch-b']);
  expect((await store.history({ limit: 10 }, signal)).items.map(item => item.appleWorkoutId)).toEqual([null, 'watch-a']);

  expect((await training()).months).toMatchObject([{ total: 3, activeKcal: 600 }]);
  await store.link(tuesday, 'watch-b', signal);
  expect((await training()).months).toMatchObject([{ total: 2, activeKcal: 600 }]);
  await store.unlink(tuesday, signal);
  expect((await training()).months).toMatchObject([{ total: 3, activeKcal: 600 }]);

  const entries = async (from: string, to: string) =>
    (await readProgressRows(pool, owner, { from, to, today: to }, signal)).entries;
  expect((await entries('2026-06-01', '2026-06-07')).map(entry => entry.apple_workout_id).sort()).toEqual(['watch-a', null].sort());
  // The window reaches back to 06-02 only, but monday's link still claims the Watch workout there.
  await store.link(monday, 'watch-b', signal);
  expect((await entries('2026-06-03', '2026-06-03')).map(entry => entry.apple_workout_id).sort()).toEqual(['watch-b', null].sort());
  await store.link(monday, 'watch-a', signal);

  const down = await readDownMigration(migrations[linkMigration]!.name);
  await expect(revertMigration(pool, migrations, down)).rejects.toThrow('unlinking every workout first');

  await store.delete(monday, signal);
  expect((await store.link(tuesday, 'watch-a', signal))!.appleWorkoutId).toBe('watch-a');
  expect((await store.unlink(tuesday, signal))!.appleWorkoutId).toBeNull();
  await revertMigration(pool, migrations, down);
  await applyMigrations(pool, migrations);
});
