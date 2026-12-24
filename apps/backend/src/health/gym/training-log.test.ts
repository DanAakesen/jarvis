import type sql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { buildApp } from '../../app.js';
import { InMemoryOwnerSessionStore } from '../../auth/session/memory-store.js';
import { OwnerSessionService } from '../../auth/session/service.js';
import { loadConfig } from '../../config.js';
import { createLogger } from '../../logging.js';
import { FakeLifts, FakeWorkouts } from '../../pi/conformance/groups/health-data.testkit.js';
import type { ConformanceContext } from '../../pi/conformance/harness.testkit.js';
import { liftRoutes } from '../routes/lifts.js';
import { trainingImportRoutes } from '../routes/training-import.js';
import { workoutRoutes } from '../routes/workouts.js';
import { gymTools } from '../tools/gym.js';
import {
  copenhagenLocalToUtcIso, parseGymLogNote, parseGymNoteImportRequest, runGymNoteImport,
  type ReadOnlyGymVault,
} from './gym-import.js';
import {
  deriveSessionTypeFromMuscleGroups, muscleGroupsFromLegacySessionType, parseMuscleGroups,
  parseWorkoutCreate, parseWorkoutPatch, patchedMuscleGroups,
} from './workouts.js';
import { WorkoutEntriesStore } from './workouts-store.js';

const ownerId = 'f00abaaa-1111-4111-8111-111111111111';
const sampleKey = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`;
const fakeContext = { owner: ownerId } as ConformanceContext;
const fakeChanges = { publish() {} };

describe('workout muscle groups and legacy sessionType mapping', () => {
  it('validates fixed muscle groups, rejects empty/duplicates/unknown, and canonicalises order', () => {
    expect(parseMuscleGroups([])).toEqual({ ok: false, reason: 'Choose at least one muscle group.' });
    expect(parseMuscleGroups(['Chest', 'Chest'])).toEqual({ ok: false, reason: 'Muscle groups must not contain duplicates.' });
    expect(parseMuscleGroups(['Neck'])).toEqual({ ok: false, reason: 'Muscle group is not supported.' });
    expect(parseMuscleGroups(['Triceps', 'Chest', 'Shoulders'])).toEqual({
      ok: true,
      groups: ['Chest', 'Shoulders', 'Triceps'],
    });
  });

  it('maps legacy session_type values keeping every named part and derives session_type for old clients', () => {
    expect(muscleGroupsFromLegacySessionType('chest_triceps_core')).toEqual(['Chest', 'Triceps', 'Core']);
    expect(muscleGroupsFromLegacySessionType('back_biceps_core')).toEqual(['Back', 'Biceps', 'Core']);
    expect(muscleGroupsFromLegacySessionType('arms_shoulders')).toEqual(['Shoulders', 'Biceps', 'Triceps']);
    expect(muscleGroupsFromLegacySessionType('legs_core')).toEqual(['Core', 'Glutes', 'Quads', 'Hamstrings', 'Calves']);
    expect(muscleGroupsFromLegacySessionType('cardio')).toEqual(['Cardio']);
    expect(muscleGroupsFromLegacySessionType('other')).toEqual([]);

    expect(deriveSessionTypeFromMuscleGroups(['Cardio'])).toBe('cardio');
    expect(deriveSessionTypeFromMuscleGroups(['Chest', 'Cardio'])).toBe('chest_triceps_core');
    expect(deriveSessionTypeFromMuscleGroups(['Back', 'Biceps'])).toBe('back_biceps_core');
    expect(deriveSessionTypeFromMuscleGroups(['Quads', 'Glutes'])).toBe('legs_core');
    expect(deriveSessionTypeFromMuscleGroups(['Shoulders', 'Triceps'])).toBe('arms_shoulders');
    expect(deriveSessionTypeFromMuscleGroups(['Core'])).toBe('other');
  });

  it('accepts both new muscleGroups and legacy sessionType on create and patch without breaking double-parse', () => {
    const created = parseWorkoutCreate({ idempotencyKey: sampleKey('1'), muscleGroups: ['Triceps', 'Chest'] });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.muscleGroups).toEqual(['Chest', 'Triceps']);
      expect(created.value.sessionType).toBe('chest_triceps_core');
    }

    const legacy = parseWorkoutCreate({ idempotencyKey: sampleKey('2'), sessionType: 'legs_core' });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.value.muscleGroups).toEqual(['Core', 'Glutes', 'Quads', 'Hamstrings', 'Calves']);
      expect(legacy.value.sessionType).toBe('legs_core');
    }

    const otherPatch = parseWorkoutPatch({ sessionType: 'other', title: 'Mobility' });
    expect(otherPatch.ok).toBe(true);
    if (otherPatch.ok) {
      expect(parseWorkoutPatch(otherPatch.patch)).toEqual(otherPatch);
    }

    expect(patchedMuscleGroups({ sessionType: 'chest_triceps_core', note: 'edited' }, 'chest_triceps_core')).toBeUndefined();
    expect(patchedMuscleGroups({ sessionType: 'back_biceps_core' }, 'chest_triceps_core')).toEqual(['Back', 'Biceps', 'Core']);
    expect(patchedMuscleGroups({ muscleGroups: ['Chest'], sessionType: 'chest_triceps_core' }, 'chest_triceps_core')).toEqual(['Chest']);
  });
});

describe('Gym log note importer', () => {
  it('parses Swift Gym log notes, converts Europe/Copenhagen time, counts odd lines, and skips legacy daily notes', () => {
    expect(copenhagenLocalToUtcIso('2026-01-15', '18', '30')).toBe('2026-01-15T17:30:00.000Z');
    expect(copenhagenLocalToUtcIso('2026-07-15', '18', '30')).toBe('2026-07-15T16:30:00.000Z');

    expect(parseGymLogNote(ownerId, 'Personal/Health/Gym log/2026-07-15.md', '# Old daily note')).toBeNull();

    const noteContent = [
      '---',
      'type: gym-log',
      'session: chest',
      'date: 2026-07-15',
      'time: 18:30',
      '---',
      '',
      '# Gym log: Chest',
      '',
      '- Date: 2026-07-15 18:30',
      '- Session: Chest',
      '- Lift: Bench Press · 82.5 kg × 5 × 3',
      '- Lift: Incline Press · 24,5 kg x 8 x 3',
      '- Lift: broken line without numbers',
      'Random handwritten remark',
      '',
    ].join('\n');

    const parsed = parseGymLogNote(ownerId, 'Personal/Health/Gym log/2026-07-15-1830-chest.md', noteContent);
    expect(parsed).not.toBeNull();
    expect(parsed?.workout.muscleGroups).toEqual(['Chest', 'Triceps', 'Core']);
    expect(parsed?.workout.sessionType).toBe('chest_triceps_core');
    expect(parsed?.workout.startedAt).toBe('2026-07-15T16:30:00.000Z');
    expect(parsed?.lifts.map(l => ({ name: l.exerciseName, kg: l.weightKg, reps: l.reps, sets: l.sets }))).toEqual([
      { name: 'Bench Press', kg: 82.5, reps: 5, sets: 3 },
      { name: 'Incline Press', kg: 24.5, reps: 8, sets: 3 },
    ]);
    expect(parsed?.unparsedLines).toBe(2);
  });

  it('requires confirm: true for apply, reports counts including groupless workouts on dry-run, and prevents gym_lifts double-counting after import', async () => {
    expect(parseGymNoteImportRequest({ mode: 'apply' })).toEqual({
      ok: false,
      reason: 'Applying the Gym log import requires confirm: true.',
    });

    const notes = new Map<string, string>([
      ['Personal/Health/Gym log/2026-05-01-0900-legs.md', [
        '---',
        'type: gym-log',
        'session: legs',
        '---',
        '# Gym log: Legs',
        '- Date: 2026-05-01 09:00',
        '- Session: Legs',
        '- Lift: Back Squat · 110 kg × 5 × 3',
        '- Odd line',
      ].join('\n')],
      ['Personal/Health/Gym log/2026-05-02-1000-strength.md', [
        '---',
        'type: gym-log',
        'session: strength',
        '---',
        '# Gym log: Strength',
        '- Date: 2026-05-02 10:00',
        '- Session: Strength',
      ].join('\n')],
      ['Personal/Health/Gym log/2026-05-01.md', '# Legacy backend note ignored'],
    ]);
    const vault: ReadOnlyGymVault = {
      tree: async () => [...notes.keys()].map(path => ({ path })),
      read: async path => notes.has(path) ? { path, content: notes.get(path)! } : null,
    };
    const workouts = new FakeWorkouts(fakeContext, fakeChanges);
    const lifts = new FakeLifts(fakeContext, fakeChanges, workouts);
    const signal = AbortSignal.timeout(5000);
    const liftsTool = gymTools({ lifts: () => lifts, workouts: () => workouts, phoneNotes: vault })[0]!;
    const toolRequest = {
      principal: { objectId: ownerId },
      server: { ownerObjectId: ownerId },
    } as unknown as FastifyRequest;

    const beforeImport = await liftsTool.execute({ operation: 'list' }, toolRequest, signal) as {
      items: unknown[];
      phoneLogs: { status: string; items: { exerciseName: string; path: string }[]; partial: boolean };
    };
    expect(beforeImport.items).toHaveLength(0);
    expect(beforeImport.phoneLogs.items).toHaveLength(1);
    expect(beforeImport.phoneLogs.items[0]?.exerciseName).toBe('Back Squat');

    const dryRun = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'dry-run', confirm: false }, signal);
    expect(dryRun).toEqual({
      mode: 'dry-run',
      notesRead: 2,
      workoutsToCreate: 2,
      workoutsWithoutMuscleGroups: 1,
      liftsToCreate: 1,
      unparsedLines: 1,
      duplicatesSkipped: 0,
    });
    expect((await workouts.history({ limit: 10 }, signal)).items).toHaveLength(0);
    expect((await lifts.history({ limit: 10 }, signal)).items).toHaveLength(0);

    const applied = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'apply', confirm: true }, signal);
    expect(applied).toEqual({
      mode: 'apply',
      notesRead: 2,
      workoutsCreated: 2,
      liftsCreated: 1,
      unparsedLines: 1,
      duplicatesSkipped: 0,
    });
    const savedWorkouts = (await workouts.history({ limit: 10 }, signal)).items;
    const savedLifts = (await lifts.history({ limit: 10 }, signal)).items;
    expect(savedWorkouts).toHaveLength(2);
    expect(savedWorkouts[0]?.muscleGroups).toEqual([]);
    expect(savedWorkouts[0]?.title).toBe('Strength');
    expect(savedWorkouts[1]?.muscleGroups).toEqual(['Core', 'Glutes', 'Quads', 'Hamstrings', 'Calves']);
    expect(savedLifts).toHaveLength(1);
    expect(savedLifts[0]?.workoutId).toBe(savedWorkouts[1]?.id);
    expect(savedLifts[0]?.isBest).toBe(true);

    // After import, gym_lifts returns the SQL lift once and omits the already-imported vault note.
    const afterImport = await liftsTool.execute({ operation: 'list' }, toolRequest, AbortSignal.timeout(5000)) as {
      items: { exerciseName: string }[];
      phoneLogs: { status: string; items: unknown[]; partial: boolean };
    };
    expect(afterImport.items.map(item => item.exerciseName)).toEqual(['Back Squat']);
    expect(afterImport.phoneLogs).toEqual({ status: 'available', items: [], partial: false });

    const secondDryRun = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'dry-run', confirm: false }, AbortSignal.timeout(5000));
    expect(secondDryRun).toEqual({
      mode: 'dry-run',
      notesRead: 2,
      workoutsToCreate: 0,
      workoutsWithoutMuscleGroups: 0,
      liftsToCreate: 0,
      unparsedLines: 1,
      duplicatesSkipped: 3,
    });

    const secondApply = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'apply', confirm: true }, AbortSignal.timeout(5000));
    expect(secondApply).toEqual({
      mode: 'apply',
      notesRead: 2,
      workoutsCreated: 0,
      liftsCreated: 0,
      unparsedLines: 1,
      duplicatesSkipped: 3,
    });
    expect(notes.size).toBe(3);
  });
});

describe('training routes: max lifts, legacy aliases, exercises, muscle-group filter, and import', () => {
  const config = loadConfig({ JARVIS_OWNER_SESSION_ENABLED: 'true', ENTRA_OWNER_OBJECT_ID: ownerId });
  const ownerSessions = new OwnerSessionService({
    store: new InMemoryOwnerSessionStore(), ownerObjectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId,
  });
  const workouts = new FakeWorkouts(fakeContext, fakeChanges);
  const lifts = new FakeLifts(fakeContext, fakeChanges, workouts);
  const vault: ReadOnlyGymVault = {
    tree: async () => [{ path: 'Personal/Health/Gym log/2026-06-01-0800-back.md' }],
    read: async path => ({
      path,
      content: '# Gym log: Back\n- Date: 2026-06-01 08:00\n- Session: Back\n- Lift: Barbell Row · 70 kg × 8 × 3\n',
    }),
  };

  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    ownerSessions,
    modules: [{
      id: 'health', tools: [],
      async registerRoutes(server) {
        await server.register(liftRoutes(() => lifts));
        await server.register(workoutRoutes(() => workouts));
        await server.register(trainingImportRoutes((_req, input, signal) =>
          runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, input, signal)));
      },
    }],
  });

  let authorization: string;
  beforeAll(async () => {
    const session = await ownerSessions.create({ ownerObjectId: config.auth.ownerObjectId, displayName: 'Owner', deviceLabel: 'Test Device' });
    authorization = 'Bearer ' + session.token;
  });
  afterAll(() => app.close());

  it('serves /health/max-lifts and /health/lifts with isBest on writes and history, tie-breaking by reps and ignoring deleted rows', async () => {
    const headers = { authorization, accept: 'application/json' };
    const createOld = await app.inject({
      method: 'POST', url: '/health/lifts', headers,
      payload: { idempotencyKey: sampleKey('10'), exerciseName: 'Bench Press', weightKg: 80, reps: 5, sets: 3, performedAt: '2026-06-01T10:00:00Z' },
    });
    expect(createOld.statusCode).toBe(201);
    expect(createOld.json().entry).toMatchObject({ vault: 'synced', isBest: true });

    const createHeavierLowerReps = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('11'), exerciseName: 'bench press', weightKg: 90, reps: 3, sets: 1, performedAt: '2026-06-03T10:00:00Z' },
    });
    expect(createHeavierLowerReps.statusCode).toBe(201);
    expect(createHeavierLowerReps.json().entry.isBest).toBe(true);

    const createBestReps = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('12'), exerciseName: 'Bench Press', weightKg: 90, reps: 5, sets: 1, performedAt: '2026-06-04T10:00:00Z' },
    });
    expect(createBestReps.statusCode).toBe(201);
    expect(createBestReps.json().entry.isBest).toBe(true);

    const createTie = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('13'), exerciseName: 'Bench Press', weightKg: 90, reps: 5, sets: 1, performedAt: '2026-06-05T10:00:00Z' },
    });
    expect(createTie.statusCode).toBe(201);
    expect(createTie.json().entry.isBest).toBe(true);

    // Patching the 80 kg lift to 100 kg makes it the sole best; deleting it restores the 90 kg x 5 ties.
    const patched = await app.inject({
      method: 'PATCH', url: `/health/max-lifts/${createOld.json().entry.id}`, headers,
      payload: { weightKg: 100 },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().entry.isBest).toBe(true);

    const deleted = await app.inject({
      method: 'DELETE', url: `/health/max-lifts/${createOld.json().entry.id}`, headers,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().entry.isBest).toBe(false);

    const createOther = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('14'), exerciseName: 'Squat', weightKg: 110, reps: 5, sets: 3, performedAt: '2026-06-02T10:00:00Z' },
    });
    expect(createOther.statusCode).toBe(201);

    const viaMaxLifts = await app.inject({ method: 'GET', url: '/health/max-lifts', headers });
    const viaLegacyAlias = await app.inject({ method: 'GET', url: '/health/lifts', headers });
    expect(viaMaxLifts.statusCode).toBe(200);
    expect(viaLegacyAlias.statusCode).toBe(200);
    expect(viaLegacyAlias.json()).toEqual(viaMaxLifts.json());
    expect(viaMaxLifts.json().items.map((item: { exerciseName: string; weightKg: number; reps: number; isBest: boolean }) => ({
      name: item.exerciseName, kg: item.weightKg, reps: item.reps, isBest: item.isBest,
    }))).toEqual([
      { name: 'Bench Press', kg: 90, reps: 5, isBest: true },
      { name: 'Bench Press', kg: 90, reps: 5, isBest: true },
      { name: 'bench press', kg: 90, reps: 3, isBest: false },
      { name: 'Squat', kg: 110, reps: 5, isBest: true },
    ]);

    const exercises = await app.inject({ method: 'GET', url: '/health/exercises', headers });
    expect(exercises.statusCode).toBe(200);
    expect(exercises.json().items).toEqual([
      { exerciseName: 'Bench Press', exerciseKey: 'bench press', weightKg: 90, reps: 5, sets: 1, performedAt: '2026-06-05T10:00:00.000Z' },
      { exerciseName: 'Squat', exerciseKey: 'squat', weightKg: 110, reps: 5, sets: 3, performedAt: '2026-06-02T10:00:00.000Z' },
    ]);
  });

  it('preserves stored muscle groups when a legacy PATCH resends the unchanged sessionType, and rewrites only when sessionType changes', async () => {
    const headers = { authorization, accept: 'application/json' };
    const created = await app.inject({
      method: 'POST', url: '/health/workouts', headers,
      payload: { idempotencyKey: sampleKey('30'), muscleGroups: ['Chest', 'Shoulders'], startedAt: '2026-06-06T10:00:00Z' },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().entry).toMatchObject({ sessionType: 'chest_triceps_core', muscleGroups: ['Chest', 'Shoulders'] });

    const sameTypePatch = await app.inject({
      method: 'PATCH', url: `/health/workouts/${created.json().entry.id}`, headers,
      payload: { sessionType: 'chest_triceps_core', note: 'Felt strong' },
    });
    expect(sameTypePatch.statusCode).toBe(200);
    expect(sameTypePatch.json().entry).toMatchObject({
      sessionType: 'chest_triceps_core',
      muscleGroups: ['Chest', 'Shoulders'],
      note: 'Felt strong',
    });

    const changedTypePatch = await app.inject({
      method: 'PATCH', url: `/health/workouts/${created.json().entry.id}`, headers,
      payload: { sessionType: 'back_biceps_core' },
    });
    expect(changedTypePatch.statusCode).toBe(200);
    expect(changedTypePatch.json().entry).toMatchObject({
      sessionType: 'back_biceps_core',
      muscleGroups: ['Back', 'Biceps', 'Core'],
    });
  });

  it('filters workouts by muscleGroup (excluding groupless legacy other rows) and guards the import endpoint behind explicit confirmation', async () => {
    const headers = { authorization, accept: 'application/json' };
    const chest = await app.inject({
      method: 'POST', url: '/health/workouts', headers,
      payload: { idempotencyKey: sampleKey('20'), muscleGroups: ['Chest', 'Triceps'], startedAt: '2026-06-04T10:00:00Z' },
    });
    expect(chest.statusCode).toBe(201);
    expect(chest.json().entry).toMatchObject({ muscleGroups: ['Chest', 'Triceps'], sessionType: 'chest_triceps_core', vault: 'synced' });

    const legacyOther = await app.inject({
      method: 'POST', url: '/health/workouts', headers,
      payload: { idempotencyKey: sampleKey('21'), sessionType: 'other', title: 'Mobility', startedAt: '2026-06-04T12:00:00Z' },
    });
    expect(legacyOther.statusCode).toBe(201);
    expect(legacyOther.json().entry.muscleGroups).toEqual([]);

    const emptyGroups = await app.inject({
      method: 'POST', url: '/health/workouts', headers,
      payload: { idempotencyKey: sampleKey('22'), muscleGroups: [] },
    });
    expect(emptyGroups.statusCode).toBe(400);

    const filtered = await app.inject({ method: 'GET', url: '/health/workouts?muscleGroup=Triceps', headers });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items.map((item: { id: string }) => item.id)).toEqual([chest.json().entry.id]);

    const invalidFilter = await app.inject({ method: 'GET', url: '/health/workouts?muscleGroup=Unknown', headers });
    expect(invalidFilter.statusCode).toBe(400);

    const unconfirmed = await app.inject({ method: 'POST', url: '/health/training/import-gym-notes', headers, payload: { mode: 'apply' } });
    expect(unconfirmed.statusCode).toBe(400);

    const dryRun = await app.inject({ method: 'POST', url: '/health/training/import-gym-notes', headers, payload: { mode: 'dry-run' } });
    expect(dryRun.statusCode).toBe(200);
    expect(dryRun.json()).toEqual({
      mode: 'dry-run',
      notesRead: 1,
      workoutsToCreate: 1,
      workoutsWithoutMuscleGroups: 0,
      liftsToCreate: 1,
      unparsedLines: 0,
      duplicatesSkipped: 0,
    });
  });
});

describe('GET /health/workouts history windows, limit, and hasMore', () => {
  const config = loadConfig({ JARVIS_OWNER_SESSION_ENABLED: 'true', ENTRA_OWNER_OBJECT_ID: ownerId });
  const ownerSessions = new OwnerSessionService({
    store: new InMemoryOwnerSessionStore(), ownerObjectId: config.auth.ownerObjectId, tenantId: config.auth.tenantId,
  });
  const workouts = new FakeWorkouts(fakeContext, fakeChanges);
  const app = buildApp(config, createLogger({ logLevel: 'fatal' }), {
    ownerSessions,
    modules: [{
      id: 'health', tools: [],
      async registerRoutes(server) {
        await server.register(workoutRoutes(() => workouts));
      },
    }],
  });

  let authorization: string;
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  beforeAll(async () => {
    const session = await ownerSessions.create({ ownerObjectId: config.auth.ownerObjectId, displayName: 'Owner', deviceLabel: 'Test Device' });
    authorization = 'Bearer ' + session.token;
  });
  afterAll(() => app.close());

  it('keeps installed clients safe on the retired manual-link routes without touching the store', async () => {
    const headers = { authorization, accept: 'application/json' };
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    const candidates = await app.inject({ method: 'GET', url: `/health/workouts/${id}/link-candidates`, headers });
    expect([candidates.statusCode, candidates.json()]).toEqual([200, { items: [] }]);
    for (const request of [{ method: 'PUT' as const, payload: { appleWorkoutId: 'watch' } }, { method: 'DELETE' as const }]) {
      const response = await app.inject({ ...request, url: `/health/workouts/${id}/link`, headers });
      expect(response.statusCode).toBe(410);
    }
    expect((await app.inject({ method: 'GET', url: `/health/workouts/${id}/link-candidates` })).statusCode).toBe(401);
  });

  it('accepts 7, 14, 30, 90, 182 and 365 day windows, limit up to 500, and muscleGroup across longer windows while rejecting invalid values with 400', async () => {
    const headers = { authorization, accept: 'application/json' };
    const recentId = workouts.seed({ type: 'chest_triceps_core', muscleGroups: ['Chest'], startedAt: daysAgo(5), durationMinutes: 45 });
    const quarterId = workouts.seed({ type: 'back_biceps_core', muscleGroups: ['Back'], startedAt: daysAgo(60), durationMinutes: 50 });
    const halfYearId = workouts.seed({ type: 'chest_triceps_core', muscleGroups: ['Chest', 'Triceps'], startedAt: daysAgo(150), durationMinutes: 55 });
    const yearId = workouts.seed({ type: 'cardio', muscleGroups: ['Cardio'], startedAt: daysAgo(250), durationMinutes: 40 });
    const olderId = workouts.seed({ type: 'cardio', muscleGroups: ['Cardio'], startedAt: daysAgo(400), durationMinutes: 30 });

    const byDays = async (query: string) => {
      const response = await app.inject({ method: 'GET', url: `/health/workouts${query}`, headers });
      expect(response.statusCode, query).toBe(200);
      return response.json() as { items: { id: string; vault: string; muscleGroups: string[] }[]; hasMore: boolean };
    };

    expect((await byDays('?days=7')).items.map(item => item.id)).toEqual([recentId]);
    expect((await byDays('?days=14')).items.map(item => item.id)).toEqual([recentId]);
    expect((await byDays('?days=30')).items.map(item => item.id)).toEqual([recentId]);
    expect((await byDays('?days=90')).items.map(item => item.id)).toEqual([recentId, quarterId]);
    expect((await byDays('?days=182&limit=500')).items.map(item => item.id)).toEqual([recentId, quarterId, halfYearId]);
    expect((await byDays('?days=365&limit=500')).items.map(item => item.id)).toEqual([recentId, quarterId, halfYearId, yearId]);
    expect((await byDays('')).items.map(item => item.id)).toEqual([recentId, quarterId, halfYearId, yearId, olderId]);

    const filteredHalfYear = await byDays('?days=182&muscleGroup=Chest');
    expect(filteredHalfYear.items.map(item => item.id)).toEqual([recentId, halfYearId]);
    expect(filteredHalfYear.hasMore).toBe(false);

    for (const invalid of ['?days=0', '?days=60', '?days=180', '?days=366', '?limit=0', '?limit=501', '?limit=1000']) {
      const response = await app.inject({ method: 'GET', url: `/health/workouts${invalid}`, headers });
      expect(response.statusCode, invalid).toBe(400);
    }
  });

  it('reports hasMore accurately on cut and exact-fit pages while preserving existing workout entry fields', async () => {
    const headers = { authorization, accept: 'application/json' };
    const cut = await app.inject({ method: 'GET', url: '/health/workouts?days=365&limit=2', headers });
    expect(cut.statusCode).toBe(200);
    const cutBody = cut.json() as { items: Record<string, unknown>[]; hasMore: boolean };
    expect(cutBody.items).toHaveLength(2);
    expect(cutBody.hasMore).toBe(true);
    expect(cutBody.items[0]).toMatchObject({
      sessionType: 'chest_triceps_core',
      muscleGroups: ['Chest'],
      durationMinutes: 45,
      vault: 'synced',
    });

    const exact = await app.inject({ method: 'GET', url: '/health/workouts?days=365&limit=4', headers });
    expect(exact.statusCode).toBe(200);
    const exactBody = exact.json() as { items: unknown[]; hasMore: boolean };
    expect(exactBody.items).toHaveLength(4);
    expect(exactBody.hasMore).toBe(false);
  });

  it('fetches limit+1 in one SQL query in WorkoutEntriesStore.history and bounds days/limit up to 365/500', async () => {
    const calls: { command: string; inputs: Record<string, unknown> }[] = [];
    const makeRow = (suffix: string, startedAt: string) => ({
      id: sampleKey(suffix),
      session_type: 'chest_triceps_core',
      title: null,
      started_at: startedAt,
      gym_day: startedAt.slice(0, 10),
      duration_minutes: 45,
      note: null,
      deleted_at: null,
      updated_at: startedAt,
      revision: 1,
      vault_synced_revision: 1,
      muscle_groups_csv: 'Chest,Triceps',
    });
    let nextRows: unknown[] = [];
    const fakePool = {
      request() {
        const inputs: Record<string, unknown> = {};
        const req = {
          input(name: string, _type: unknown, value: unknown) { inputs[name] = value; return req; },
          cancel() {},
          async query(command: string) {
            calls.push({ command, inputs: { ...inputs } });
            return { recordset: nextRows };
          },
        };
        return req;
      },
    } as unknown as sql.ConnectionPool;
    const store = WorkoutEntriesStore.forOwner(fakePool, ownerId, fakeChanges);
    const signal = AbortSignal.timeout(5000);

    nextRows = [makeRow('41', '2026-06-05T10:00:00.000Z'), makeRow('42', '2026-06-04T10:00:00.000Z'), makeRow('43', '2026-06-03T10:00:00.000Z')];
    const pageWithMore = await store.history({ limit: 2, days: 182, muscleGroup: 'Chest' }, signal);
    expect(pageWithMore.items).toHaveLength(2);
    expect(pageWithMore.hasMore).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.inputs.take).toBe(3);
    expect(calls[0]?.inputs.since).toBeInstanceOf(Date);
    expect(calls[0]?.command).toContain('AND w.started_at >= @since');
    expect(calls[0]?.command).not.toContain('@since IS NULL');

    nextRows = [makeRow('44', '2026-06-05T10:00:00.000Z')];
    const maxPage = await store.history({ limit: 500, days: 365 }, signal);
    expect(maxPage.items).toHaveLength(1);
    expect(maxPage.hasMore).toBe(false);
    expect(calls[1]?.inputs.take).toBe(501);

    nextRows = [];
    const unbounded = await store.history({ limit: 50 }, signal);
    expect(unbounded).toEqual({ items: [], hasMore: false });
    expect(calls[2]?.inputs).not.toHaveProperty('since');
    expect(calls[2]?.command).not.toContain('@since');

    await expect(store.history({ limit: 501 }, signal)).rejects.toThrow(TypeError);
    await expect(store.history({ limit: 50, days: 366 }, signal)).rejects.toThrow(TypeError);
  });
});
