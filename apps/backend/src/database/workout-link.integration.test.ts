import { randomUUID } from 'node:crypto';
import sql from 'mssql';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WorkoutEntriesStore } from '../health/gym/workouts-store.js';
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

it('counts synced gym workouts once each and ignores retained manual links without touching them', async () => {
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
  // Same day far apart, and a day without any Watch workout: neither log adds a session.
  const monday = await log('2026-06-01', '06:00');
  await log('2026-06-03', '07:00');
  const training = async () => (await HealthReadModel.forOwner(pool, owner).dashboardHistory('training', signal)) as
    { months: { total: number; activeKcal: number }[] };
  expect((await training()).months).toMatchObject([{ total: 2, activeKcal: 600 }]);

  // A link left behind by the retired manual flow changes nothing and survives.
  await pool.request().input('workout', sql.UniqueIdentifier, monday).input('owner', sql.UniqueIdentifier, owner)
    .query(`INSERT daily.workout_links (workout_id, owner_object_id, apple_workout_id) VALUES (@workout, @owner, N'watch-b');`);
  expect((await training()).months).toMatchObject([{ total: 2, activeKcal: 600 }]);
  expect((await readProgressRows(pool, owner, { from: '2026-06-01', to: '2026-06-07', today: '2026-06-07' }, signal)).entries)
    .toHaveLength(2);
  await store.delete(monday, signal);

  const down = await readDownMigration(migrations[linkMigration]!.name);
  await expect(revertMigration(pool, migrations, down)).rejects.toThrow('unlinking every workout first');
  await pool.request().batch('DELETE FROM daily.workout_links;');
  await revertMigration(pool, migrations, down);
  await applyMigrations(pool, migrations);
});
