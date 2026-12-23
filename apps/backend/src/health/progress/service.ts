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
   * `read` for Home: a goal whose store cannot be read is null, so the records and other goals still come through.
   * Not for clients, which could not tell it from a goal that is unset.
   */
  readWithReadableGoals(query: HealthProgressQuery, signal: AbortSignal): Promise<HealthProgress>;
  /** The last 7 completed days against the 7 before, for Home and the Health briefing. */
  weeklyAssessment(signal: AbortSignal): Promise<HealthWeeklyAssessment>;
}

/** Owner-bound server reader over stored records. It needs no request and calls no model or outside service. */
export function createHealthProgress(pool: sql.ConnectionPool, ownerObjectId: string,
  now: () => string = () => new Date().toISOString()): HealthProgressReader {
  const nutritionTargets = NutritionTargetsStore.forOwner(pool, ownerObjectId);
  const trainingTargets = TrainingTargetsStore.forOwner(pool, ownerObjectId);
  const sleepTarget = SleepTargetStore.forOwner(pool, ownerObjectId);
  const owner = ownerObjectId.toLowerCase();

  const assemble = async (period: HealthProgressPeriod, date: string, today: string, at: string,
    goals: 'required' | 'readable', signal: AbortSignal) => {
    const { current, previous } = progressRanges(period, date, today);
    const goal = <T>(read: Promise<T>) => goals === 'required' ? read : read.catch(() => null);
    try {
      const [rows, nutrition, training, sleep] = await Promise.all([
        readProgressRows(pool, owner, { from: previous.from, to: current.to, today }, signal),
        goal(nutritionTargets.read(signal)),
        goal(trainingTargets.read(signal)),
        goal(sleepTarget.read(signal)),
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

  const readDay = async (query: HealthProgressQuery, goals: 'required' | 'readable', signal: AbortSignal) => {
    const at = now();
    const today = copenhagenDate(at);
    const date = query.date ?? today;
    if (!isCalendarDate(date) || date > today) throw new ToolRefusal('Choose a date up to today.');
    return assemble(query.period, date, today, at, goals, signal);
  };

  return {
    read: (query, signal) => readDay(query, 'required', signal),
    readWithReadableGoals: (query, signal) => readDay(query, 'readable', signal),
    async weeklyAssessment(signal) {
      const at = now();
      const today = copenhagenDate(at);
      // No weekly fact uses a goal, so an unreadable one never hides the week.
      return weeklyFacts(await assemble('7d', addDays(today, -1), today, at, 'readable', signal));
    },
  };
}
