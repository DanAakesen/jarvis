import type { HealthProgress, HealthProgressPeriod, HealthWeeklyAssessment } from '@jarvis/contracts';
import type sql from 'mssql';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { copenhagenDate } from '../nutrition/model.js';
import { NutritionTargetsStore } from '../nutrition/targets-store.js';
import { SleepTargetStore } from '../sleep-target.js';
import { TrainingTargetsStore } from '../training/targets-store.js';
import { addDays, buildProgress, isCalendarDate, progressRanges, weeklyFacts } from './model.js';
import { readProgressRows } from './store.js';

export interface HealthProgressQuery {
  readonly period: HealthProgressPeriod;
  /** Copenhagen calendar date; defaults to today. */
  readonly date?: string;
}

export interface HealthProgressReader {
  read(query: HealthProgressQuery, signal: AbortSignal): Promise<HealthProgress>;
  /**
   * `read` for server readers: a goal whose store fails or is too slow to answer is null, so the records and other
   * goals still come through, and `onUnavailableGoal` hears of it. Server readers that only use training can skip goals
   * altogether. Not for clients, which could not tell an omitted goal from one that is unset.
   */
  readWithReadableGoals(query: HealthProgressQuery, signal: AbortSignal, goals?: 'readable' | 'none',
    onUnavailableGoal?: (unavailable: UnavailableGoal) => void): Promise<HealthProgress>;
  /** The last 7 completed days against the 7 before, for Home and the Health briefing. */
  weeklyAssessment(signal: AbortSignal): Promise<HealthWeeklyAssessment>;
}

/** A goal Home had to leave out. It names no value or owner, so it is safe to log. */
export interface UnavailableGoal {
  readonly goal: 'nutrition' | 'training' | 'sleep';
  readonly reason: 'timeout' | 'failed';
}

// Home gives the whole Health read 3 seconds, so one stalled goal must give up well before that.
const readableGoalMs = 1_500;

/** Null when the read fails or outlasts its limit, which also cancels it. Only the caller's abort rejects. */
async function readableGoal<T>(goal: UnavailableGoal['goal'], read: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal, onUnavailable: (unavailable: UnavailableGoal) => void): Promise<T | null> {
  signal.throwIfAborted();
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), readableGoalMs);
  const bounded = AbortSignal.any([signal, limit.signal]);
  let stop!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(bounded.reason);
    bounded.addEventListener('abort', stop, { once: true });
  });
  try {
    // The race also settles a read that ignores cancellation.
    return await Promise.race([read(bounded), aborted]);
  } catch {
    signal.throwIfAborted();
    onUnavailable({ goal, reason: limit.signal.aborted ? 'timeout' : 'failed' });
    return null;
  } finally {
    clearTimeout(timer);
    bounded.removeEventListener('abort', stop);
  }
}

/** Owner-bound server reader over stored records. It needs no request and calls no model or outside service. */
export function createHealthProgress(pool: sql.ConnectionPool, ownerObjectId: string,
  now: () => string = () => new Date().toISOString(),
  onUnavailableGoal: (unavailable: UnavailableGoal) => void = () => {}): HealthProgressReader {
  const nutritionTargets = NutritionTargetsStore.forOwner(pool, ownerObjectId);
  const trainingTargets = TrainingTargetsStore.forOwner(pool, ownerObjectId);
  const sleepTarget = SleepTargetStore.forOwner(pool, ownerObjectId);
  const owner = ownerObjectId.toLowerCase();

  const assemble = async (period: HealthProgressPeriod, date: string, today: string, at: string,
    goals: 'required' | 'readable' | 'none', signal: AbortSignal, onUnavailable = onUnavailableGoal) => {
    const { current, previous } = progressRanges(period, date, today);
    const goal = async <T>(name: UnavailableGoal['goal'], read: (signal: AbortSignal) => Promise<T>) => {
      if (goals === 'none') return null;
      return goals === 'required' ? read(signal) : readableGoal(name, read, signal, onUnavailable);
    };
    try {
      const [rows, nutrition, training, sleep] = await Promise.all([
        readProgressRows(pool, owner, { from: previous.from, to: current.to, today }, signal),
        goal('nutrition', bounded => nutritionTargets.read(bounded)),
        goal('training', bounded => trainingTargets.read(bounded)),
        goal('sleep', bounded => sleepTarget.read(bounded)),
      ]);
      signal.throwIfAborted();
      return buildProgress({
        period, date, today, now: at, rows,
        targets: {
          restingKcal: nutrition?.targets.restingKcal ?? null,
          deficitKcal: nutrition?.targets.deficitKcal ?? null,
          proteinGrams: nutrition?.targets.proteinGrams ?? null,
          steps: training?.targets.dailySteps ?? null,
          sleepHours: sleep?.sleepHours ?? null,
          gymSessionsPerWeek: training?.targets.gymSessionsPerWeek ?? null,
          runsPerWeek: training?.targets.runSessionsPerWeek ?? null,
        },
      });
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Health progress is unavailable.');
    }
  };

  const readDay = async (query: HealthProgressQuery, goals: 'required' | 'readable' | 'none', signal: AbortSignal,
    onUnavailable?: (unavailable: UnavailableGoal) => void) => {
    const at = now();
    const today = copenhagenDate(at);
    const date = query.date ?? today;
    if (!isCalendarDate(date) || date > today) throw new ToolRefusal('Choose a date up to today.');
    return assemble(query.period, date, today, at, goals, signal, onUnavailable && (unavailable => {
      onUnavailableGoal(unavailable);
      onUnavailable(unavailable);
    }));
  };

  return {
    read: (query, signal) => readDay(query, 'required', signal),
    readWithReadableGoals: (query, signal, goals = 'readable', onUnavailable) => readDay(query, goals, signal, onUnavailable),
    async weeklyAssessment(signal) {
      const at = now();
      const today = copenhagenDate(at);
      // No weekly fact uses a goal, so none is read.
      return weeklyFacts(await assemble('7d', addDays(today, -1), today, at, 'none', signal));
    },
  };
}
