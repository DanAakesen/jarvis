import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { InMemoryOwnerSessionStore } from '../../auth/session/memory-store.js';
import { OwnerSessionService } from '../../auth/session/service.js';
import { loadConfig } from '../../config.js';
import { createLogger } from '../../logging.js';
import { FakeLifts, FakeWorkouts } from '../../pi/conformance/groups/health-data.testkit.js';
import type { ConformanceContext } from '../../pi/conformance/harness.testkit.js';
import { isBestLift } from '../lifts/lifts.js';
import { liftRoutes } from '../routes/lifts.js';
import { trainingImportRoutes } from '../routes/training-import.js';
import { workoutRoutes } from '../routes/workouts.js';
import {
  copenhagenLocalToUtcIso, parseGymLogNote, parseGymNoteImportRequest, runGymNoteImport,
  type ReadOnlyGymVault,
} from './gym-import.js';
import {
  deriveSessionTypeFromMuscleGroups, muscleGroupsFromLegacySessionType, parseMuscleGroups,
  parseWorkoutCreate, parseWorkoutPatch,
} from './workouts.js';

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

  it('maps legacy session_type values to muscle groups and derives session_type for old clients', () => {
    expect(muscleGroupsFromLegacySessionType('chest_triceps_core')).toEqual(['Chest']);
    expect(muscleGroupsFromLegacySessionType('back_biceps_core')).toEqual(['Back']);
    expect(muscleGroupsFromLegacySessionType('arms_shoulders')).toEqual(['Biceps', 'Triceps']);
    expect(muscleGroupsFromLegacySessionType('legs_core')).toEqual(['Glutes', 'Quads', 'Hamstrings', 'Calves']);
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
      expect(legacy.value.muscleGroups).toEqual(['Glutes', 'Quads', 'Hamstrings', 'Calves']);
      expect(legacy.value.sessionType).toBe('legs_core');
    }

    const otherPatch = parseWorkoutPatch({ sessionType: 'other', title: 'Mobility' });
    expect(otherPatch.ok).toBe(true);
    if (otherPatch.ok) {
      expect(parseWorkoutPatch(otherPatch.patch)).toEqual(otherPatch);
    }
  });
});

describe('max lift best-lift flag', () => {
  it('picks highest kg per exercise, breaks ties by reps, and ignores soft-deleted rows', () => {
    const rows = [
      { exerciseKey: 'bench press', weightKg: 100, reps: 3, deletedAt: null },
      { exerciseKey: 'bench press', weightKg: 100, reps: 5, deletedAt: null },
      { exerciseKey: 'bench press', weightKg: 100, reps: 5, deletedAt: null },
      { exerciseKey: 'bench press', weightKg: 120, reps: 1, deletedAt: '2026-06-02T10:00:00.000Z' },
      { exerciseKey: 'squat', weightKg: 140, reps: 4, deletedAt: null },
    ];
    expect(isBestLift(rows[0]!, rows)).toBe(false);
    expect(isBestLift(rows[1]!, rows)).toBe(true);
    expect(isBestLift(rows[2]!, rows)).toBe(true);
    expect(isBestLift(rows[4]!, rows)).toBe(true);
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
    expect(parsed?.workout.muscleGroups).toEqual(['Chest']);
    expect(parsed?.workout.sessionType).toBe('chest_triceps_core');
    expect(parsed?.workout.startedAt).toBe('2026-07-15T16:30:00.000Z');
    expect(parsed?.lifts.map(l => ({ name: l.exerciseName, kg: l.weightKg, reps: l.reps, sets: l.sets }))).toEqual([
      { name: 'Bench Press', kg: 82.5, reps: 5, sets: 3 },
      { name: 'Incline Press', kg: 24.5, reps: 8, sets: 3 },
    ]);
    expect(parsed?.unparsedLines).toBe(2);
  });

  it('requires confirm: true for apply, reports counts only on dry-run, and is idempotent without touching notes', async () => {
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
      ['Personal/Health/Gym log/2026-05-01.md', '# Legacy backend note ignored'],
    ]);
    const vault: ReadOnlyGymVault = {
      tree: async () => [...notes.keys()].map(path => ({ path })),
      read: async path => notes.has(path) ? { path, content: notes.get(path)! } : null,
    };
    const workouts = new FakeWorkouts(fakeContext, fakeChanges);
    const lifts = new FakeLifts(fakeContext, fakeChanges, workouts);
    const signal = AbortSignal.timeout(5000);

    const dryRun = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'dry-run', confirm: false }, signal);
    expect(dryRun).toEqual({
      mode: 'dry-run',
      notesRead: 1,
      workoutsToCreate: 1,
      liftsToCreate: 1,
      unparsedLines: 1,
      duplicatesSkipped: 0,
    });
    expect((await workouts.history({ limit: 10 }, signal)).items).toHaveLength(0);
    expect((await lifts.history({ limit: 10 }, signal)).items).toHaveLength(0);

    const applied = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'apply', confirm: true }, signal);
    expect(applied).toEqual({
      mode: 'apply',
      notesRead: 1,
      workoutsCreated: 1,
      liftsCreated: 1,
      unparsedLines: 1,
      duplicatesSkipped: 0,
    });
    const savedWorkouts = (await workouts.history({ limit: 10 }, signal)).items;
    const savedLifts = (await lifts.history({ limit: 10 }, signal)).items;
    expect(savedWorkouts).toHaveLength(1);
    expect(savedWorkouts[0]?.muscleGroups).toEqual(['Glutes', 'Quads', 'Hamstrings', 'Calves']);
    expect(savedLifts).toHaveLength(1);
    expect(savedLifts[0]?.workoutId).toBe(savedWorkouts[0]?.id);
    expect(savedLifts[0]?.isBest).toBe(true);

    const secondDryRun = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'dry-run', confirm: false }, AbortSignal.timeout(5000));
    expect(secondDryRun).toEqual({
      mode: 'dry-run',
      notesRead: 1,
      workoutsToCreate: 0,
      liftsToCreate: 0,
      unparsedLines: 1,
      duplicatesSkipped: 2,
    });

    const secondApply = await runGymNoteImport({ owner: ownerId, vault, workouts, lifts }, { mode: 'apply', confirm: true }, AbortSignal.timeout(5000));
    expect(secondApply).toEqual({
      mode: 'apply',
      notesRead: 1,
      workoutsCreated: 0,
      liftsCreated: 0,
      unparsedLines: 1,
      duplicatesSkipped: 2,
    });
    expect(notes.size).toBe(2);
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

  it('serves /health/max-lifts and /health/lifts as aliases with isBest and returns distinct exercises newest first', async () => {
    const headers = { authorization, accept: 'application/json' };
    const createOld = await app.inject({
      method: 'POST', url: '/health/lifts', headers,
      payload: { idempotencyKey: sampleKey('10'), exerciseName: 'Bench Press', weightKg: 80, reps: 5, sets: 3, performedAt: '2026-06-01T10:00:00Z' },
    });
    expect(createOld.statusCode).toBe(201);
    expect(createOld.json().entry.vault).toBe('synced');

    const createBest = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('11'), exerciseName: 'bench press', weightKg: 90, reps: 3, sets: 1, performedAt: '2026-06-03T10:00:00Z' },
    });
    expect(createBest.statusCode).toBe(201);

    const createOther = await app.inject({
      method: 'POST', url: '/health/max-lifts', headers,
      payload: { idempotencyKey: sampleKey('12'), exerciseName: 'Squat', weightKg: 110, reps: 5, sets: 3, performedAt: '2026-06-02T10:00:00Z' },
    });
    expect(createOther.statusCode).toBe(201);

    const viaMaxLifts = await app.inject({ method: 'GET', url: '/health/max-lifts', headers });
    const viaLegacyAlias = await app.inject({ method: 'GET', url: '/health/lifts', headers });
    expect(viaMaxLifts.statusCode).toBe(200);
    expect(viaLegacyAlias.statusCode).toBe(200);
    expect(viaLegacyAlias.json()).toEqual(viaMaxLifts.json());
    expect(viaMaxLifts.json().items.map((item: { exerciseName: string; weightKg: number; isBest: boolean }) => ({
      name: item.exerciseName, kg: item.weightKg, isBest: item.isBest,
    }))).toEqual([
      { name: 'bench press', kg: 90, isBest: true },
      { name: 'Squat', kg: 110, isBest: true },
      { name: 'Bench Press', kg: 80, isBest: false },
    ]);

    const exercises = await app.inject({ method: 'GET', url: '/health/exercises', headers });
    expect(exercises.statusCode).toBe(200);
    expect(exercises.json().items).toEqual([
      { exerciseName: 'bench press', exerciseKey: 'bench press', weightKg: 90, reps: 3, sets: 1, performedAt: '2026-06-03T10:00:00.000Z' },
      { exerciseName: 'Squat', exerciseKey: 'squat', weightKg: 110, reps: 5, sets: 3, performedAt: '2026-06-02T10:00:00.000Z' },
    ]);
  });

  it('filters workouts by muscleGroup and guards the import endpoint behind explicit confirmation', async () => {
    const headers = { authorization, accept: 'application/json' };
    const chest = await app.inject({
      method: 'POST', url: '/health/workouts', headers,
      payload: { idempotencyKey: sampleKey('20'), muscleGroups: ['Chest', 'Triceps'], startedAt: '2026-06-04T10:00:00Z' },
    });
    expect(chest.statusCode).toBe(201);
    expect(chest.json().entry).toMatchObject({ muscleGroups: ['Chest', 'Triceps'], sessionType: 'chest_triceps_core', vault: 'synced' });

    const filtered = await app.inject({ method: 'GET', url: '/health/workouts?muscleGroup=Triceps', headers });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().items).toHaveLength(1);
    expect(filtered.json().items[0].id).toBe(chest.json().entry.id);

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
      liftsToCreate: 1,
      unparsedLines: 0,
      duplicatesSkipped: 0,
    });
  });
});
