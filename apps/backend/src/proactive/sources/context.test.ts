import { describe, expect, it } from 'vitest';
import type { MemoryRecord } from '../../database/memory-store.js';
import { defaultProactiveSettings } from '../store.js';
import { createContextSources, todayCountedWorkouts, trainingProgress } from './context.js';

const at = new Date('2026-11-20T05:00:00.000Z');

function memory(id: string, key: string, content: string, sourceText = 'Remember this preference.'): MemoryRecord {
  return {
    id,
    category: 'preference',
    key,
    content,
    sourceMessageId: '42',
    settingsAction: null,
    sourceText,
    sourceTextTruncated: false,
    revision: 1,
    updatedAt: at,
  };
}

describe('proactive Personal Memory source', () => {
  it('does not send credential-like legacy Memory facts into model context', async () => {
    const memories = [
      memory('1', 'appointments.time', 'Prefers afternoon appointments.'),
      memory('2', 'github_api_token', 'A harmless-looking value.'),
      memory('3', 'appointments.provider', 'Safe looking value.', 'The source includes bearerToken=legacy-secret.'),
    ];
    const memorySource = createContextSources({
      memoryStore: {
        async list() {
          return { memories, hasMore: false };
        },
      },
    }).find(({ id }) => id === 'memory')!;
    const result = await memorySource.read({
      now: at,
      signal: new AbortController().signal,
      settings: defaultProactiveSettings(),
    });
    expect(result.state).toBe('ok');
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]?.ref).toBe('memory:1');
    expect(result.facts[0]?.text).toContain('afternoon appointments');
    expect(JSON.stringify(result.facts)).not.toContain('api_token');
    expect(JSON.stringify(result.facts)).not.toContain('bearerToken');
  });
});

describe('proactive narrow workout counting', () => {
  const targets = {
    targets: {
      gymSessionsPerWeek: 3,
      runsPerWeek: 2,
      dailyStepsTarget: 10_000,
    },
    updatedAt: '2026-11-16T08:00:00.000Z',
  };
  const now = new Date('2026-11-20T18:00:00.000Z');

  it('counts only synced gym and run workouts in weekly training progress; muscle logs never add one', () => {
    const workouts = [
      // Non-counted activities must not increment gym or run progress
      { id: 'w-walk', workout_type: 'Outdoor Walk', start_at: '2026-11-16T08:00:00.000Z' },
      { id: 'w-cycle', workout_type: 'Cycling', start_at: '2026-11-17T08:00:00.000Z' },
      { id: 'w-hiit', workout_type: 'High Intensity Interval Training', start_at: '2026-11-18T08:00:00.000Z' },
      { id: 'w-core', workout_type: 'Core Training', start_at: '2026-11-18T09:00:00.000Z' },
      // Counted synced gym
      { id: 'w-gym-1', workout_type: 'HKWorkoutActivityType(rawValue: 50)', start_at: '2026-11-19T17:59:59.000Z' },
      // Counted synced treadmill run; bare equipment without run evidence is excluded
      { id: 'w-treadmill-bare', workout_type: 'Treadmill', start_at: '2026-11-19T07:00:00.000Z' },
      { id: 'w-run-1', workout_type: 'Treadmill Run', start_at: '2026-11-20T07:00:00.000Z' },
    ];
    const manual = [
      // Muscle logs beside or without a workout
      { id: 'm-gym-1', sessionType: 'strength', muscleGroups: ['Chest', 'Triceps'], startedAt: '2026-11-19T16:00:00.000Z' },
      // Exactly 2h after w-run-1 (7200s) must not deduplicate
      { id: 'm-run-2h', sessionType: 'cardio', muscleGroups: ['Cardio'], title: 'Morning run', startedAt: '2026-11-20T09:00:00.000Z' },
      { id: 'm-gym-2', sessionType: 'other', muscleGroups: ['Back'], startedAt: '2026-11-20T11:00:00.000Z' },
      // Generic manual cardio, treadmill walk, and walking to gym are excluded
      { id: 'm-cardio', sessionType: 'cardio', muscleGroups: ['Cardio'], title: 'Treadmill walk', startedAt: '2026-11-20T12:00:00.000Z' },
      { id: 'm-walk', sessionType: 'other', muscleGroups: [], title: 'Walking to the gym', startedAt: '2026-11-20T13:00:00.000Z' },
    ];

    const progress = trainingProgress(now, targets, workouts, manual, [], true);
    expect(progress.gym.actual).toBe(1);
    expect(progress.run.actual).toBe(2);
  });

  it('counts each muscle once per local day, with each same-day workout once and none for logs alone', () => {
    const workouts = [
      { id: 'morning', workout_type: 'traditional_strength_training', start_at: '2026-11-17T06:00:00.000Z' },
      { id: 'evening', workout_type: 'traditional_strength_training', start_at: '2026-11-17T19:00:00.000Z' },
      // 00:30 Friday in Copenhagen
      { id: 'late', workout_type: 'traditional_strength_training', start_at: '2026-11-19T23:30:00.000Z' },
      { id: 'functional', workout_type: 'functional_strength_training', start_at: '2026-11-18T10:00:00.000Z' },
    ];
    const logs = [
      { id: 'log', sessionType: 'strength', muscleGroups: ['Chest'], startedAt: '2026-11-17T12:00:00.000Z' },
      { id: 'again', sessionType: 'strength', muscleGroups: ['Chest', 'Back'], startedAt: '2026-11-17T12:05:00.000Z' },
      // 23:40 Thursday in Copenhagen
      { id: 'night', sessionType: 'strength', muscleGroups: ['Chest'], startedAt: '2026-11-19T22:40:00.000Z' },
      { id: 'no-workout', sessionType: 'other', muscleGroups: ['Quads'], startedAt: '2026-11-18T08:00:00.000Z' },
      // Sunday of the previous week in Copenhagen
      { id: 'last-week', sessionType: 'other', muscleGroups: ['Abs'], startedAt: '2026-11-15T22:30:00.000Z' },
    ];
    const muscles = [{ group: 'Chest', days: 2 }, { group: 'Back', days: 1 }, { group: 'Quads', days: 1 }];
    // Before the workouts sync, then after.
    for (const [synced, gym] of [[[], null], [workouts, 3]] as const) {
      const progress = trainingProgress(now, targets, [...synced], logs, [], true);
      expect(progress.gym.actual).toBe(gym);
      expect(progress.muscles.daysThisWeek).toEqual(expect.arrayContaining(muscles));
      expect(progress.muscles.daysThisWeek).toHaveLength(muscles.length);
    }
  });

  it('keeps a logged run with Cardio out of proactive muscle frequency', () => {
    const logs = [
      { id: 'muscles', sessionType: 'strength', muscleGroups: ['Chest'], startedAt: '2026-11-17T06:30:00.000Z' },
      { id: 'run', sessionType: 'cardio', title: 'Evening run', muscleGroups: ['Cardio'], startedAt: '2026-11-17T17:00:00.000Z' },
    ];
    const workouts = [{ id: 'a', workout_type: 'traditional_strength_training', start_at: '2026-11-17T06:00:00.000Z' }];
    const progress = trainingProgress(now, targets, workouts, logs, [], true);
    expect([progress.gym.actual, progress.run.actual]).toEqual([1, 1]);
    expect(progress.muscles.daysThisWeek).toEqual([{ group: 'Chest', days: 1 }]);
  });

  it('does not count a generic strength label as a gym session in proactive facts', () => {
    const logs = [{ id: 'log', sessionType: 'strength', muscleGroups: ['Chest'], startedAt: '2026-11-17T12:00:00.000Z' }];
    const at = { start_at: '2026-11-17T06:00:00.000Z' };
    const count = (workouts: Record<string, unknown>[]) => trainingProgress(now, targets, workouts, logs, [], true);
    expect(count([{ id: 'a', workout_type: 'Gym', ...at }]).gym.actual).toBeNull();
    expect(count([{ id: 'a', workout_type: 'Gym', activity_identifier: '50', ...at }]).gym.actual).toBe(1);
    expect(count([{ id: 'a', workout_type: 'Gym', ...at }]).muscles.daysThisWeek).toEqual([{ group: 'Chest', days: 1 }]);
  });

  it('emits only synced gym sessions and runs for today training:workouts facts', () => {
    const today = '2026-11-20';
    const result = todayCountedWorkouts(
      today,
      [
        { id: 'w-walk', workout_type: 'walking', start_at: '2026-11-20T08:00:00.000Z' },
        { id: 'w-hiit', workout_type: 'high_intensity_interval_training', start_at: '2026-11-20T09:00:00.000Z' },
        { id: 'w-run', workout_type: 'Treadmill Running', start_at: '2026-11-20T10:00:00.000Z' },
      ],
      [
        { id: 'm-cardio', sessionType: 'cardio', muscleGroups: ['Cardio'], title: null, startedAt: '2026-11-20T11:00:00.000Z' },
        { id: 'm-gym', sessionType: 'other', muscleGroups: ['Quads', 'Hamstrings'], startedAt: '2026-11-20T12:00:00.000Z' },
      ],
    );
    expect(result.recordedWorkouts).toEqual([
      { id: 'w-run', type: 'Treadmill Running', start: '2026-11-20T10:00:00.000Z' },
    ]);
    // The muscle log is not a workout.
    expect(result.manualWorkouts).toEqual([]);

    const walkOnly = todayCountedWorkouts(
      today,
      [{ id: 'w-walk-only', workout_type: 'Outdoor Walk', start_at: '2026-11-20T08:00:00.000Z' }],
      [{ id: 'm-cardio-only', sessionType: 'cardio', startedAt: '2026-11-20T09:00:00.000Z' }],
    );
    expect(walkOnly.recordedWorkouts).toEqual([]);
    expect(walkOnly.manualWorkouts).toEqual([]);
  });
});
