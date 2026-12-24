import type sql from 'mssql';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { InMemoryOwnerSessionStore } from '../../auth/session/memory-store.js';
import { OwnerSessionService } from '../../auth/session/service.js';
import { loadConfig } from '../../config.js';
import { createDatabaseWakeRetry } from '../../database/wake-retry.js';
import { createLogger } from '../../logging.js';
import { workoutRoutes } from '../routes/workouts.js';
import { WorkoutEntriesStore } from './workouts-store.js';

const ownerId = 'f00abaaa-1111-4111-8111-111111111111';
const monday = 'aaaaaaaa-0000-4000-8000-000000000001';
const tuesday = 'aaaaaaaa-0000-4000-8000-000000000002';
const watchA = 'D1E2F3A4-0000-4000-8000-00000000000A';
const watchB = 'D1E2F3A4-0000-4000-8000-00000000000B';

// Only the driver is faked, so the real store runs its statements and transaction handling.
const db = vi.hoisted(() => ({
  entries: new Map<string, { gym_day: string; deleted_at: Date | null }>(),
  watch: new Map<string, string>(),
  links: new Map<string, string>(),
  locks: new Map<string, Promise<void>>(),
  deletes: 0,
  beforeDelete: undefined as (() => Promise<void>) | undefined,
  blocked: undefined as (() => void) | undefined,
  execute(statement: string, inputs: Record<string, unknown>): Record<string, unknown>[] {
    const id = String(inputs.id ?? '').toLowerCase();
    const apple = inputs.appleWorkoutId as string;
    const row = (key: string) => {
      const entry = this.entries.get(key)!;
      return {
        id: key, session_type: 'chest_triceps_core', title: null, started_at: `${entry.gym_day}T17:00:00Z`,
        gym_day: entry.gym_day, duration_minutes: null, note: null, deleted_at: entry.deleted_at,
        updated_at: `${entry.gym_day}T18:00:00Z`, revision: 1, vault_synced_revision: 1,
        muscle_groups_csv: 'Chest,Triceps', apple_workout_id: this.links.get(key) ?? null,
      };
    };
    const live = () => [...this.entries].filter(([, entry]) => !entry.deleted_at).map(([key]) => key);
    const holder = (value: string) => [...this.links].find(([, linked]) => linked === value)?.[0];
    if (statement.startsWith('SELECT TOP (@take)')) return live().map(row);
    if (statement.startsWith('UPDATE daily.workout_entries')) {
      this.entries.get(id)!.deleted_at = new Date();
      return [row(id)];
    }
    if (statement.startsWith('SELECT muscle_group')) return [{ muscle_group: 'Chest' }];
    if (statement.startsWith('DELETE FROM daily.workout_links')) { this.links.delete(id); return []; }
    if (statement.startsWith('SELECT apple_workout_id FROM daily.workout_links')) {
      return this.links.has(id) ? [{ apple_workout_id: this.links.get(id) }] : [];
    }
    if (statement.startsWith('INSERT INTO daily.workout_links')) {
      if (this.links.has(id) || holder(apple)) throw new Error('Violation of UNIQUE KEY constraint');
      this.links.set(id, apple);
      return [];
    }
    if (statement.startsWith('SELECT l.workout_id')) {
      const key = holder(apple);
      return key ? [{ workout_id: key, deleted_at: this.entries.get(key)!.deleted_at }] : [];
    }
    if (statement.includes('FROM daily.health_workouts h')) {
      return [...this.watch].filter(([watch, day]) => {
        const key = holder(watch);
        return day >= (inputs.from as string) && day <= (inputs.to as string) &&
          (!key || key === id || this.entries.get(key)!.deleted_at !== null);
      }).map(([watch, day]) => ({
        id: watch, day, workout_type: 'traditional_strength_training', activity_identifier: null,
        start_at: `${day}T17:05:00Z`, duration_seconds: 3600, active_energy_value: 300,
        active_energy_unit: 'kcal', avg_heart_rate: 120,
      }));
    }
    if (statement.includes('FROM daily.health_workouts')) {
      const day = this.watch.get(apple);
      return day ? [{ id: apple, day }] : [];
    }
    if (statement.includes('FROM daily.workout_entries w')) return live().includes(id) ? [row(id)] : [];
    throw new Error(`Unexpected statement: ${statement}`);
  },
}));

vi.mock('mssql', async importOriginal => {
  const actual = await importOriginal<typeof import('mssql')>();
  class Request {
    private readonly inputs: Record<string, unknown> = {};
    constructor(private readonly transaction?: Transaction) {}
    input(name: string, _type: unknown, value: unknown) { this.inputs[name] = value; return this; }
    cancel() {}
    async query(statement: string) {
      if (statement.startsWith('DELETE FROM daily.workout_links')) {
        db.deletes++;
        const hook = db.beforeDelete;
        db.beforeDelete = undefined;
        await hook?.();
      }
      // Read before any lock wait, as Azure SQL's snapshot reads leave the unhinted link column.
      const recordset = db.execute(statement, this.inputs);
      if (statement.includes('WITH (UPDLOCK, HOLDLOCK)') && statement.includes('w.id = @id')) {
        await this.transaction?.lock(String(this.inputs.id));
      }
      return { recordset };
    }
  }
  class Transaction {
    private saved: Map<string, string> | undefined;
    private release: (() => void) | undefined;
    async begin() {}
    async lock(id: string) {
      while (db.locks.has(id)) { db.blocked?.(); await db.locks.get(id); }
      let done!: () => void;
      db.locks.set(id, new Promise<void>(resolve => { done = resolve; }));
      this.release = () => { db.locks.delete(id); done(); };
      this.saved = new Map(db.links);
    }
    async commit() { this.release?.(); }
    async rollback() { if (this.saved) db.links = this.saved; this.release?.(); }
    request() { return new Request(this); }
  }
  return { ...actual, default: { ...actual.default, Request, Transaction } };
});

describe('linking a logged gym session with its Watch workout', () => {
  const config = loadConfig({ JARVIS_OWNER_SESSION_ENABLED: 'true', ENTRA_OWNER_OBJECT_ID: ownerId });
  const ownerSessions = new OwnerSessionService({
    store: new InMemoryOwnerSessionStore(), ownerObjectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId,
  });
  const publish = vi.fn();
  let pool: sql.ConnectionPool;
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    ownerSessions,
    modules: [{
      id: 'health', tools: [],
      async registerRoutes(server) {
        await server.register(workoutRoutes(() => WorkoutEntriesStore.forOwner(pool, ownerId, { publish })));
      },
    }],
  });
  let headers: Record<string, string>;

  beforeAll(async () => {
    const { default: mssql } = await import('mssql');
    pool = { request: () => new mssql.Request(), acquire: async () => ({}) } as unknown as sql.ConnectionPool;
    // As in production, pool reads are replayed after a database resume error.
    createDatabaseWakeRetry(pool, new AbortController().signal);
    const session = await ownerSessions.create({ ownerObjectId: ownerId, displayName: 'Owner', deviceLabel: 'Test Device' });
    headers = { authorization: `Bearer ${session.token}`, accept: 'application/json' };
  });
  afterAll(() => app.close());
  beforeEach(() => {
    db.entries = new Map([
      [monday, { gym_day: '2026-06-01', deleted_at: null }],
      [tuesday, { gym_day: '2026-06-02', deleted_at: null }],
    ]);
    db.watch = new Map([[watchA, '2026-06-01'], [watchB, '2026-06-02']]);
    db.links = new Map();
    db.locks = new Map();
    db.deletes = 0;
    db.beforeDelete = undefined;
    db.blocked = undefined;
    publish.mockClear();
  });

  const link = (id: string, appleWorkoutId: unknown) =>
    app.inject({ method: 'PUT', url: `/health/workouts/${id}/link`, headers, payload: { appleWorkoutId } });
  const unlink = (id: string) => app.inject({ method: 'DELETE', url: `/health/workouts/${id}/link`, headers });
  const candidates = async (id: string) =>
    (await app.inject({ method: 'GET', url: `/health/workouts/${id}/link-candidates`, headers })).json().items as
      { appleWorkoutId: string; linked: boolean }[];
  const links = async () => Object.fromEntries(
    ((await app.inject({ method: 'GET', url: '/health/workouts', headers })).json().items as { id: string; appleWorkoutId: string | null }[])
      .map(entry => [entry.id, entry.appleWorkoutId]));

  it('never links by itself, then links, relinks and unlinks only the chosen session', async () => {
    expect(await links()).toEqual({ [monday]: null, [tuesday]: null });
    expect((await candidates(monday)).map(item => [item.appleWorkoutId, item.linked])).toEqual([[watchA, false], [watchB, false]]);

    const first = await link(monday, watchA);
    expect(first.statusCode).toBe(200);
    expect(first.json().entry).toMatchObject({ id: monday, appleWorkoutId: watchA, muscleGroups: ['Chest', 'Triceps'] });
    expect((await link(monday, watchA)).statusCode).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await candidates(tuesday)).map(item => item.appleWorkoutId)).toEqual([watchB]);

    expect((await link(tuesday, watchB)).statusCode).toBe(200);
    expect((await link(monday, watchB)).statusCode).toBe(409);
    expect(await links()).toEqual({ [monday]: watchA, [tuesday]: watchB });

    expect((await unlink(tuesday)).json().entry.appleWorkoutId).toBeNull();
    expect((await link(monday, watchB)).statusCode).toBe(200);
    expect(await links()).toEqual({ [monday]: watchB, [tuesday]: null });
    expect((await candidates(tuesday)).map(item => item.appleWorkoutId)).toEqual([watchA]);

    publish.mockClear();
    expect((await unlink(tuesday)).statusCode).toBe(200);
    expect(publish).not.toHaveBeenCalled();
  });

  /** Holds `first` at its delete while the other device sends `second`, until that waits for the lock or finishes. */
  async function interleave(first: () => ReturnType<typeof unlink>, second: () => ReturnType<typeof unlink>) {
    let reached!: () => void, release!: () => void, blocked!: () => void;
    const atDelete = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { blocked = resolve; });
    db.beforeDelete = () => { reached(); return held; };
    db.blocked = blocked;
    const a = Promise.resolve(first());
    await atDelete;
    const b = Promise.resolve(second());
    await Promise.race([b, waiting]);
    release();
    return Promise.all([a, b]);
  }

  it('keeps a relink that another device sends while an unlink is in flight', async () => {
    await link(monday, watchA);
    const [, relinked] = await interleave(() => unlink(monday), () => link(monday, watchB));
    expect(relinked.json().entry.appleWorkoutId).toBe(watchB);
    expect((await links())[monday]).toBe(watchB);
  });

  it('unlinks and relinks against the link committed while it waited for the other device', async () => {
    const [, unlinked] = await interleave(() => link(monday, watchA), () => unlink(monday));
    expect(unlinked.json().entry.appleWorkoutId).toBeNull();
    expect((await links())[monday]).toBeNull();

    await link(monday, watchA);
    const [, restored] = await interleave(() => link(monday, watchB), () => link(monday, watchA));
    expect(restored.json().entry.appleWorkoutId).toBe(watchA);
    expect((await links())[monday]).toBe(watchA);
  });

  it('never replays an unlink delete after a database resume error', async () => {
    await link(monday, watchA);
    publish.mockClear();
    db.deletes = 0;
    db.beforeDelete = async () => { throw Object.assign(new Error('Database is resuming'), { number: 40613 }); };
    expect((await unlink(monday)).statusCode).toBeGreaterThanOrEqual(500);
    expect(db.deletes).toBe(1);
    expect((await links())[monday]).toBe(watchA);
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses an unsynced or distant Watch workout and keeps the current link', async () => {
    await link(monday, watchA);
    expect((await link(monday, 'never-synced')).statusCode).toBe(400);
    db.watch.set('next-week', '2026-06-08');
    expect((await link(monday, 'next-week')).statusCode).toBe(400);
    expect((await link(monday, { id: watchB })).statusCode).toBe(400);
    expect((await link('aaaaaaaa-0000-4000-8000-000000000009', watchB)).statusCode).toBe(404);
    expect(await links()).toEqual({ [monday]: watchA, [tuesday]: null });
  });

  it('keeps the link through another Health sync and frees the Watch workout when its session is deleted', async () => {
    await link(monday, watchA);
    db.watch.delete(watchA);
    db.watch.set(watchA, '2026-06-01');
    expect((await links())[monday]).toBe(watchA);

    expect((await app.inject({ method: 'DELETE', url: `/health/workouts/${monday}`, headers })).statusCode).toBe(200);
    expect((await link(tuesday, watchA)).statusCode).toBe(200);
    expect(await links()).toEqual({ [tuesday]: watchA });
  });
});
