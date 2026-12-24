import sql from 'mssql';
import { databaseReadRequest } from '../../database/wake-retry.js';
import {
  addDays, bodyContextDays, bodyFatMetric, leanMassMetric, muscleMassMetrics, progressMetricNames, weightMetrics,
  type ProgressEntryRow, type ProgressLiftRow, type ProgressMetricRow, type ProgressRows, type ProgressWorkoutRow,
} from './model.js';

const metricParameters = progressMetricNames.map((_, index) => `@metric${index}`).join(',');
const bodyMetricNames: readonly string[] = [...weightMetrics, bodyFatMetric, leanMassMetric, ...muscleMassMetrics];
const bodyParameters = progressMetricNames.flatMap((name, index) => bodyMetricNames.includes(name) ? [`@metric${index}`] : []).join(',');

/** One batch for both compared periods plus today. Training is read a day wider so matching sees both sides of midnight. */
const command = `
SELECT metric_name, CONVERT(char(10), metric_date, 23) AS metric_date, unit, value, sample_count, start_at, end_at,
    ingestion_id, updated_at, JSON_VALUE(fields_json, '$.healthkit_daily_total') AS merged
  FROM daily.health_daily_metrics
  WHERE owner_object_id=@owner AND metric_name IN (${metricParameters})
    AND (metric_date BETWEEN @from AND @to OR metric_date=@today
      OR metric_name IN (${bodyParameters}) AND metric_date BETWEEN @bodyFrom AND @bodyTo);
SELECT CONVERT(char(10), sleep_date, 23) AS day, COALESCE(total_sleep_hours, asleep_hours) AS hours
  FROM daily.health_sleep_daily WHERE owner_object_id=@owner AND sleep_date BETWEEN @from AND @to;
SELECT CONVERT(char(10), meal_date, 23) AS day, energy_kcal, protein_grams, deleted_at
  FROM daily.nutrition_meals
  WHERE owner_object_id=@owner AND deleted_at IS NULL AND (meal_date BETWEEN @from AND @to OR meal_date=@today);
SELECT id, workout_type, activity_identifier, CONVERT(char(10), workout_date, 23) AS day, start_at, end_at,
    duration_seconds, active_energy_value, active_energy_unit
  FROM daily.health_workouts WHERE owner_object_id=@owner AND workout_date BETWEEN @wideFrom AND @wideTo;
SELECT w.id, w.session_type, w.title, w.started_at, w.gym_day AS day, w.duration_minutes,
    (SELECT STRING_AGG(mg.muscle_group, ',') FROM daily.workout_entry_muscle_groups mg WHERE mg.workout_id=w.id) AS muscle_groups_csv,
    (SELECT l.apple_workout_id FROM daily.workout_links l WHERE l.workout_id=w.id AND l.owner_object_id=w.owner_object_id) AS apple_workout_id
  FROM daily.workout_entries w
  WHERE w.owner_object_id=@owner AND w.deleted_at IS NULL
    AND (w.gym_day BETWEEN CONVERT(char(10), @wideFrom, 23) AND CONVERT(char(10), @wideTo, 23)
      -- A log just outside the window still claims its Watch workout inside it.
      OR EXISTS (SELECT 1 FROM daily.workout_links l JOIN daily.health_workouts h
          ON h.owner_object_id=l.owner_object_id AND h.id=l.apple_workout_id
        WHERE l.workout_id=w.id AND l.owner_object_id=w.owner_object_id AND h.workout_date BETWEEN @wideFrom AND @wideTo));
SELECT exercise_name, exercise_key, weight_kg, reps, sets, performed_at, workout_id, gym_day
  FROM daily.lift_entries
  WHERE owner_object_id=@owner AND deleted_at IS NULL
    AND (gym_day BETWEEN CONVERT(char(10), @wideFrom, 23) AND CONVERT(char(10), @wideTo, 23)
      OR gym_day IS NULL AND performed_at >= @wideFrom AND performed_at < DATEADD(day, 1, @wideTo));`;

export async function readProgressRows(pool: sql.ConnectionPool, owner: string,
  window: { from: string; to: string; today: string }, signal: AbortSignal): Promise<ProgressRows> {
  signal.throwIfAborted();
  const date = (value: string) => new Date(`${value}T00:00:00Z`);
  const request = databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('from', sql.Date, date(window.from))
    .input('to', sql.Date, date(window.to))
    .input('today', sql.Date, date(window.today))
    .input('wideFrom', sql.Date, date(addDays(window.from, -1)))
    .input('wideTo', sql.Date, date(addDays(window.to, 1)))
    .input('bodyFrom', sql.Date, date(addDays(window.from, -bodyContextDays)))
    .input('bodyTo', sql.Date, date([addDays(window.to, bodyContextDays), window.today].sort()[0]!));
  progressMetricNames.forEach((name, index) => request.input(`metric${index}`, sql.NVarChar(256), name));
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await request.query(command);
    signal.throwIfAborted();
    const [metrics, sleep, meals, workouts, entries, lifts] = result.recordsets as unknown as [
      ProgressMetricRow[], ProgressRows['sleep'], ProgressRows['meals'], ProgressWorkoutRow[],
      ProgressEntryRow[], ProgressLiftRow[],
    ];
    return { metrics, sleep, meals, workouts, entries, lifts };
  } finally { signal.removeEventListener('abort', cancel); }
}
