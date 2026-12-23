import type { FastifyRequest } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { HealthData } from '../query.js';
import { healthSourceTools } from './source-tools.js';

const owner = '11111111-1111-4111-8111-111111111111';
const signal = () => new AbortController().signal;

function setup() {
  const nutrition = {
    preferences: vi.fn(async () => []),
    feedback: vi.fn(async (_key: string, preference: string | null) => ({ preference, revision: 1 })),
  };
  const tools = healthSourceTools({} as HealthData, () => nutrition as never, (() => ({})) as never, () => Date.parse('2026-11-21T12:00:00Z'));
  const request = {
    agentPrincipal: { kind: 'jarvis-agent' },
    server: { ownerObjectId: owner, ownerInteractions: { runRequested: async (_kind: string, _summary: string, run: () => Promise<unknown>) => run() } },
  } as unknown as FastifyRequest;
  const preference = (mealKey: string, value: string | null) => tools.find((tool) => tool.name === 'health_nutrition_history')!
    .execute({ operation: 'set_meal_preference', mealKey, preference: value }, request, signal());
  return { nutrition, preference };
}

describe('set_meal_preference', () => {
  it('stores a favorite: key under the bare favourite id that suggestions and health_saved_food read', async () => {
    const { nutrition, preference } = setup();
    const result = await preference('favorite:fav-1', 'dislike');
    expect(nutrition.preferences).toHaveBeenCalledWith(['fav-1'], expect.any(AbortSignal));
    expect(nutrition.feedback).toHaveBeenCalledWith('fav-1', 'dislike', expect.any(AbortSignal), 0n);
    expect(result).toMatchObject({ status: 'committed', mealKey: 'favorite:fav-1', preference: 'dislike' });
  });

  it('keeps a meal: key as given', async () => {
    const { nutrition, preference } = setup();
    await preference('meal:oatmeal', 'like');
    expect(nutrition.feedback).toHaveBeenCalledWith('meal:oatmeal', 'like', expect.any(AbortSignal), 0n);
  });
});

describe('coach goals come from Settings', () => {
  function coachSetup() {
    const saved = { dailySteps: null as number | null, sleepHours: null as number | null };
    const profile = { displayName: 'Synthetic', stepsTarget: 11_000, sleepTargetHours: 7.25, deficitRate: 0.2, proteinPerKg: 1.8, revision: '1' };
    const coach = {
      profile: vi.fn(async () => ({ status: 'available' as const, profile })),
      recovery: vi.fn(async () => []),
      updateProfile: vi.fn(),
    };
    const data = {
      trainingTargets: () => ({
        read: async () => ({ targets: { gymSessionsPerWeek: 5, runSessionsPerWeek: null, dailySteps: saved.dailySteps }, updatedAt: null }),
        write: async (patch: { dailySteps?: number }) => { Object.assign(saved, patch); },
      }),
      sleepTarget: () => ({
        read: async () => ({ sleepHours: saved.sleepHours, updatedAt: null }),
        write: async (sleepHours: number) => { saved.sleepHours = sleepHours; },
      }),
    } as unknown as HealthData;
    const tool = healthSourceTools(data, () => ({}) as never, () => coach as never, Date.now,
      () => ({ read: async () => ({ targets: { restingKcal: 1900, deficitKcal: 500, proteinGrams: 160 }, updatedAt: null }) }) as never)
      .find((entry) => entry.name === 'health_coach_status')!;
    const request = {
      agentPrincipal: { kind: 'jarvis-agent' },
      server: { ownerObjectId: owner, ownerInteractions: { runRequested: async (_kind: string, _summary: string, run: () => Promise<unknown>) => run() } },
    } as unknown as FastifyRequest;
    const call = (input: Record<string, unknown>) => tool.execute(input, request, signal());
    return { saved, coach, call };
  }

  it('shows Settings goals instead of the profile copies, unset staying null', async () => {
    const { call } = coachSetup();
    const result = await call({ operation: 'get_coach_profile' }) as { profile: Record<string, unknown> };
    expect(result.profile).toEqual({ displayName: 'Synthetic', revision: '1' });
    expect(result).toMatchObject({ settingsGoals: {
      restingKcal: 1900, deficitKcal: 500, proteinGrams: 160, steps: null, sleepHours: null, gymSessionsPerWeek: 5, runsPerWeek: null,
    } });
  });

  it('saves a goal changed in Chat to Settings and leaves the profile alone', async () => {
    const { saved, coach, call } = coachSetup();
    const result = await call({ operation: 'update_coach_profile', patch: { stepsTarget: 12_000, sleepTargetHours: 0 } });
    expect(result).toMatchObject({ status: 'committed', settingsGoals: { steps: 12_000, sleepHours: 0 } });
    expect(saved).toEqual({ dailySteps: 12_000, sleepHours: 0 });
    expect(coach.updateProfile).not.toHaveBeenCalled();
  });

  it('changes nothing for a nutrition goal or a goal mixed with profile fields', async () => {
    const { saved, coach, call } = coachSetup();
    await expect(call({ operation: 'update_coach_profile', patch: { proteinPerKg: 2 } })).rejects.toThrow(/health_nutrition_targets/u);
    await expect(call({ operation: 'update_coach_profile', patch: { stepsTarget: 9_000, displayName: 'Other' } })).rejects.toThrow(/separately/u);
    expect(saved).toEqual({ dailySteps: null, sleepHours: null });
    expect(coach.updateProfile).not.toHaveBeenCalled();
  });
});

describe('health_summary workoutCount', () => {
  it('counts only gym sessions and runs in rolling7.workoutCount while preserving raw workouts', async () => {
    const weeklyRows = [
      { id: 'w-walk', workout_type: 'walking', activity_identifier: 'HKWorkoutActivityType(rawValue: 52)' },
      { id: 'w-cycle', workout_type: 'cycling', activity_identifier: '13' },
      { id: 'w-hiit', workout_type: 'high_intensity_interval_training', activity_identifier: '63' },
      { id: 'w-gym', workout_type: 'traditional_strength_training', activity_identifier: '50' },
      { id: 'w-run', workout_type: 'running', activity_identifier: '37' },
    ];
    const healthModel = {
      history: vi.fn(async (kind: string, query: { startDate?: string }) => {
        if (kind === 'workouts' && query.startDate === '2026-11-15') {
          return { items: weeklyRows, truncated: false, hasMore: false, nextCursor: null };
        }
        return { items: [], truncated: false, hasMore: false, nextCursor: null };
      }),
      sync: vi.fn(async () => ({ feeds: [], heartbeat: null, inbox: null })),
    };
    const tools = healthSourceTools(
      { health: () => healthModel as never } as unknown as HealthData,
      () => ({}) as never,
      (() => ({})) as never,
      () => Date.parse('2026-11-21T12:00:00Z'),
    );
    const request = {
      agentPrincipal: { kind: 'jarvis-agent' },
      server: { ownerObjectId: owner },
    } as unknown as FastifyRequest;

    const result = await tools.find((tool) => tool.name === 'health_summary')!
      .execute({ operation: 'get_health_summary' }, request, signal()) as {
        rolling7: { workouts: unknown[]; workoutCount: number | null };
      };

    expect(result.rolling7.workouts).toHaveLength(5);
    expect(result.rolling7.workoutCount).toBe(2);
  });
});
