/**
 * Pure arithmetic for the personalised food budget (P12-09, #724). No I/O, no clock, no estimates.
 *
 *   allowance  = resting burn target + ACTIVE energy burned so far today - daily deficit target
 *   kcal left  = allowance - energy eaten so far today
 *   protein left = protein target - protein eaten so far today
 *
 * Nothing projects the rest of the day and nothing estimates a BMR/TDEE from body measurements. A missing
 * target, a missing or malformed burn reading, an unknown macro or an incomplete meal read is reported with a
 * reason code and leaves the dependent figure null; it is never treated as zero. The owner's figures are private
 * health data, so tests use synthetic numbers and nothing here carries a default.
 */
import { healthkitDailyTotalMetrics } from '../health/normalize.js';
import { nutrients, text, type Suggestion } from './model.js';
import type { NutritionTargets } from './targets.js';

export const activeEnergyMetrics = ['active_energy_burned', 'active_energy'] as const;
export const restingEnergyMetrics = ['basal_energy_burned', 'resting_energy', 'basal_energy'] as const;
type ActiveEnergyMetric = typeof activeEnergyMetrics[number];

// "+ 0" turns a rounded -0 into 0, so JSON output and equality checks agree.
export const round1 = (value: number): number => Math.round(value * 10) / 10 + 0;

const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const optionalText = (value: unknown): string | null => typeof value === 'string' && value.length > 0 ? value : null;
const dateKey = (value: unknown): string | null => value instanceof Date
  ? Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null
  : typeof value === 'string' ? value.slice(0, 10) : null;
// SQL bigint arrives as a string; keep only safe, non-negative integers.
function count(value: unknown): number | null {
  const parsed = typeof value === 'bigint' ? Number(value) : typeof value === 'string' && /^\d{1,15}$/u.test(value) ? Number(value) : value;
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** An unmarked iPhone batch holds only the samples since its last sync, never a day total. */
export const partialPhoneBatch = (merged: boolean, ingestionId: unknown): boolean =>
  !merged && optionalText(ingestionId)?.startsWith('ios-') === true;

const energyMetrics: readonly unknown[] = [...activeEnergyMetrics, ...restingEnergyMetrics];

/**
 * Blanks every figure of a stored metric row that cannot be read as that day's total. The row stays, so paging
 * is unchanged, and no figure is left for a reader or chart to fall back on.
 */
export function withoutPartialTotals<Row extends Record<string, unknown>>(row: Row): Row {
  const fields = row.fields as { aggregation?: unknown; mergedDailyTotal?: unknown } | null | undefined;
  const energy = energyMetrics.includes(row.metric_name);
  const summed = energy || fields?.aggregation === 'sum' || healthkitDailyTotalMetrics.includes(String(row.metric_name));
  const reason = summed && partialPhoneBatch(fields?.mergedDailyTotal === true, row.ingestion_id) ? 'partial_iphone_upload'
    : energy && typeof row.value === 'number' && !(row.value >= 0 && Number.isFinite(row.value)) ? 'invalid_value'
      : null;
  return reason === null ? row
    : { ...row, value: null, min_value: null, avg_value: null, max_value: null, dailyTotal: 'unknown', dailyTotalReason: reason };
}

export type ActiveEnergyReason =
  | 'health_no_row_today'
  | 'health_scan_incomplete'
  | 'health_read_failed'
  | 'active_energy_invalid'
  | 'active_energy_unit_unknown';

export type ActiveEnergy<Metric extends string = ActiveEnergyMetric> =
  | {
    readonly known: true;
    readonly metric: Metric;
    readonly kcal: number;
    readonly sampleCount: number | null;
    /** Verbatim source range; a day-level export may carry a bucket time rather than the last sample. */
    readonly sourceStartAt: string | null;
    readonly sourceEndAt: string | null;
    /** When Jarvis accepted the payload that last supplied this row. */
    readonly storedAt: string | null;
    readonly ageMinutes: number | null;
  }
  | { readonly known: false; readonly reason: ActiveEnergyReason };

/**
 * Today's stored active-energy row, or the reason there is none. `complete` says whether the metric rows for
 * today were read to the end; an unread remainder is "not found yet", never "no burn".
 */
export function pickActiveEnergy(
  rows: readonly Record<string, unknown>[],
  context: { readonly today: string; readonly now: string; readonly complete: boolean },
): ActiveEnergy {
  return pickDailyEnergy(activeEnergyMetrics, rows, context);
}

/** The same day-total rule for any energy metric, resting energy included. */
export function pickDailyEnergy<Metric extends string>(
  metrics: readonly Metric[],
  rows: readonly Record<string, unknown>[],
  context: { readonly today: string; readonly now: string; readonly complete: boolean },
): ActiveEnergy<Metric> {
  if (!context.complete) return { known: false, reason: 'health_scan_incomplete' };
  let selected: Extract<ActiveEnergy<Metric>, { known: true }> | undefined;
  let latest = -Infinity;
  let reason: ActiveEnergyReason = 'health_no_row_today';
  for (const metric of metrics) {
    const row = rows.find(item => item.metric_name === metric && dateKey(item.metric_date) === context.today);
    if (!row) continue;
    const merged = (row.fields as { mergedDailyTotal?: unknown } | null)?.mergedDailyTotal === true;
    // Exporters aggregate energy per day. An unmarked iOS batch may contain only recent intervals.
    if (partialPhoneBatch(merged, row.ingestion_id)) {
      reason = 'active_energy_invalid';
      continue;
    }
    const kcal = finite(row.value);
    if (kcal === null || kcal < 0) { reason = 'active_energy_invalid'; continue; }
    if (row.unit !== 'kcal') { reason = 'active_energy_unit_unknown'; continue; }
    const storedAt = optionalText(row.updated_at);
    const sourceEndAt = optionalText(row.end_at);
    // A native total has an explicit coverage end. Exporter bucket times may denote midnight.
    const observedAt = Date.parse((merged ? sourceEndAt : null) ?? storedAt ?? '');
    const rank = Number.isFinite(observedAt) ? observedAt : -Infinity;
    if (selected && rank <= latest) continue;
    latest = rank;
    selected = {
      known: true, metric, kcal: round1(kcal), sampleCount: count(row.sample_count),
      sourceStartAt: optionalText(row.start_at), sourceEndAt, storedAt,
      ageMinutes: Number.isFinite(observedAt) ? Math.max(0, Math.floor((Date.parse(context.now) - observedAt) / 60_000)) : null,
    };
  }
  return selected ?? { known: false, reason };
}

export interface MealTotals {
  /** Meals that count (tombstones excluded). */
  readonly meals: number;
  /** False when the day's meals were not read to the end, so every total below is an undercount. */
  readonly complete: boolean;
  readonly invalidEnergyMeals: number;
  readonly unknownProteinMeals: number;
  readonly countedKcal: number;
  readonly countedProteinGrams: number;
}

/** Totals for one local day's logged meals. A deleted meal never counts; unknown or malformed values are counted, not summed. */
export function totalMeals(rows: readonly Record<string, unknown>[], complete: boolean): MealTotals {
  let meals = 0;
  let invalidEnergyMeals = 0;
  let unknownProteinMeals = 0;
  let kcal = 0;
  let protein = 0;
  for (const row of rows) {
    if (row.deleted_at !== null && row.deleted_at !== undefined) continue;
    meals += 1;
    const energy = finite(row.energy_kcal);
    if (energy === null || energy < 0) invalidEnergyMeals += 1; else kcal += energy;
    const grams = finite(row.protein_grams);
    if (grams === null || grams < 0) unknownProteinMeals += 1; else protein += grams;
  }
  return { meals, complete, invalidEnergyMeals, unknownProteinMeals, countedKcal: round1(kcal), countedProteinGrams: round1(protein) };
}

export type KcalReason =
  | 'resting_target_not_set'
  | 'deficit_target_not_set'
  | 'active_energy_unknown'
  | 'meals_incomplete'
  | 'meal_energy_invalid';
export type ProteinReason = 'protein_target_not_set' | 'meals_incomplete' | 'meal_protein_unknown';

export interface BudgetFigures {
  readonly kcal: {
    readonly state: 'ready' | 'unknown';
    readonly reasons: readonly KcalReason[];
    readonly restingKcal: number | null;
    readonly deficitKcal: number | null;
    readonly activeKcal: number | null;
    readonly allowanceKcal: number | null;
    readonly eatenKcal: number | null;
    /** Negative means over today's allowance; reported as is. */
    readonly remainingKcal: number | null;
  };
  readonly protein: {
    /** partial: some logged meals have unknown protein, so the remaining figure is an upper bound. */
    readonly state: 'ready' | 'partial' | 'unknown';
    readonly reasons: readonly ProteinReason[];
    readonly targetGrams: number | null;
    /** Protein from meals with a known value only; unknown meals are counted separately, never as zero. */
    readonly eatenKnownGrams: number | null;
    readonly unknownProteinMeals: number;
    readonly remainingGrams: number | null;
  };
}

export function deriveBudget(input: { readonly targets: NutritionTargets; readonly burn: ActiveEnergy; readonly meals: MealTotals }): BudgetFigures {
  const { targets, burn, meals } = input;
  const kcalReasons: KcalReason[] = [];
  if (targets.restingKcal === null) kcalReasons.push('resting_target_not_set');
  if (targets.deficitKcal === null) kcalReasons.push('deficit_target_not_set');
  if (!burn.known) kcalReasons.push('active_energy_unknown');
  if (!meals.complete) kcalReasons.push('meals_incomplete');
  if (meals.invalidEnergyMeals > 0) kcalReasons.push('meal_energy_invalid');
  const allowanceKcal = targets.restingKcal !== null && targets.deficitKcal !== null && burn.known
    ? round1(targets.restingKcal + burn.kcal - targets.deficitKcal)
    : null;
  const eatenKcal = meals.complete && meals.invalidEnergyMeals === 0 ? meals.countedKcal : null;
  const remainingKcal = kcalReasons.length === 0 && allowanceKcal !== null && eatenKcal !== null ? round1(allowanceKcal - eatenKcal) : null;

  const proteinTarget = targets.proteinGrams;
  const proteinRemaining = proteinTarget !== null && meals.complete ? round1(proteinTarget - meals.countedProteinGrams) : null;
  const proteinReasons: ProteinReason[] = [];
  if (proteinTarget === null) proteinReasons.push('protein_target_not_set');
  if (!meals.complete) proteinReasons.push('meals_incomplete');
  if (proteinRemaining !== null && meals.unknownProteinMeals > 0) proteinReasons.push('meal_protein_unknown');

  return {
    kcal: {
      state: remainingKcal === null ? 'unknown' : 'ready',
      reasons: kcalReasons,
      restingKcal: targets.restingKcal,
      deficitKcal: targets.deficitKcal,
      activeKcal: burn.known ? burn.kcal : null,
      allowanceKcal,
      eatenKcal,
      remainingKcal,
    },
    protein: {
      state: proteinRemaining === null ? 'unknown' : meals.unknownProteinMeals > 0 ? 'partial' : 'ready',
      reasons: proteinReasons,
      targetGrams: proteinTarget,
      eatenKnownGrams: meals.complete ? meals.countedProteinGrams : null,
      unknownProteinMeals: meals.unknownProteinMeals,
      remainingGrams: proteinRemaining,
    },
  };
}

const macro = (value: unknown): number | null => value === null || value === undefined ? null : value as number;

/** A saved favourite as a suggestion candidate, or null when its stored data would break the suggestion model. */
export function toCandidate(row: Record<string, unknown>): Suggestion | null {
  const candidate: Suggestion = {
    mealKey: row.id as string,
    name: row.favorite_name as string,
    energyKcal: row.energy_kcal as number,
    proteinGrams: macro(row.protein_grams),
    carbohydratesGrams: macro(row.carbohydrates_grams),
    fatGrams: macro(row.fat_grams),
    fiberGrams: macro(row.fiber_grams),
    localTimeWindows: [],
  };
  try {
    text(candidate.mealKey);
    text(candidate.name);
    nutrients(candidate);
    return candidate;
  } catch {
    return null;
  }
}
