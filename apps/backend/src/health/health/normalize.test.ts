import { describe, expect, it } from 'vitest';
import { normalizeHealth, rejoinNight } from './normalize.js';
import { deviceSyncPayload, parseDeviceSync } from '../sync/device-sync.js';

// Synthetic nights only. Copenhagen is UTC+1 on these dates.
const segment = (stage: string, startDate: string, endDate: string, source = 'Watch') => ({
  value: stage, startDate, endDate, date: endDate, source, qty: (Date.parse(endDate) - Date.parse(startDate)) / 3_600_000,
});
const sleep = (...data: unknown[]) => normalizeHealth({ data: { metrics: [{ name: 'sleep_analysis', units: 'hr', data }] } }).sleep;

describe('sleep nights', () => {
  it('keeps sleep before midnight in the night it belongs to', () => {
    expect(sleep(
      segment('core', '2026-12-09T22:12:00Z', '2026-12-09T23:00:00Z'),
      segment('deep', '2026-12-09T23:00:00Z', '2026-12-10T01:00:00Z'),
      segment('awake', '2026-12-10T01:00:00Z', '2026-12-10T01:30:00Z'),
      segment('rem', '2026-12-10T01:30:00Z', '2026-12-10T05:30:00Z'),
    )).toEqual([expect.objectContaining({
      sleep_date: '2026-12-10', total_sleep_hours: 6.8, core_hours: 0.8, deep_hours: 2, rem_hours: 4, awake_hours: 0.5,
    })]);
  });

  it('takes total and stages from one source and ignores a nap', () => {
    const rows = sleep(
      segment('asleep', '2026-12-09T21:30:00Z', '2026-12-10T06:00:00Z', 'iPhone'),
      segment('in_bed', '2026-12-09T21:00:00Z', '2026-12-10T06:30:00Z', 'iPhone'),
      segment('core', '2026-12-09T22:00:00Z', '2026-12-10T03:00:00Z'),
      segment('deep', '2026-12-10T03:00:00Z', '2026-12-10T05:00:00Z'),
      segment('asleep', '2026-12-09T22:00:00Z', '2026-12-10T05:00:00Z'),
      segment('core', '2026-12-10T12:00:00Z', '2026-12-10T13:00:00Z'),
    );
    expect(rows).toEqual([expect.objectContaining({
      sleep_date: '2026-12-10', total_sleep_hours: 7, core_hours: 5, deep_hours: 2, in_bed_hours: null, source_json: ['Watch'],
    })]);
  });

  it('does not let a short staged fragment replace a full unstaged night', () => {
    expect(sleep(
      segment('asleep', '2026-12-09T22:00:00Z', '2026-12-10T06:00:00Z', 'iPhone'),
      segment('core', '2026-12-09T22:00:00Z', '2026-12-09T23:00:00Z'),
    )[0]).toMatchObject({ total_sleep_hours: 8, core_hours: null, source_json: ['iPhone'] });
  });

  it('rejoins the two upload parts of a night and keeps it when one part is sent again', () => {
    const [before] = sleep(segment('core', '2026-12-09T22:00:00Z', '2026-12-09T23:00:00Z'));
    const [after] = sleep(segment('deep', '2026-12-09T23:00:00Z', '2026-12-10T05:00:00Z'));
    const stored = { ...before!, source_json: '["Watch"]' };
    const night = rejoinNight(stored, after!)!;
    expect(night).toMatchObject({ sleep_start: '2026-12-09T22:00:00.000Z', total_sleep_hours: 7, core_hours: 1, deep_hours: 6, rem_hours: null });
    const full = { ...night, source_json: '["Watch"]' };
    expect(rejoinNight(full, after!)).toBeNull();
    expect(rejoinNight(full, before!)).toBeNull();
  });

  it('keeps the whole night when an older app re-sends only a longer after-midnight part', () => {
    const before = segment('core', '2026-12-09T22:00:00Z', '2026-12-09T23:00:00Z');
    const after = segment('deep', '2026-12-09T23:00:00Z', '2026-12-10T05:00:00Z');
    const late = segment('rem', '2026-12-10T05:00:00Z', '2026-12-10T05:30:00Z');
    const stored = (...data: unknown[]) => ({ ...sleep(...data)[0]!, source_json: '["Watch"]' });
    const [partial] = sleep(after, late);
    const [whole] = sleep(before, after, late);
    expect(rejoinNight(stored(before, after), partial!)).toBeNull();
    expect(rejoinNight(stored(before, after), whole!)).toMatchObject({ sleep_start: '2026-12-09T22:00:00.000Z', total_sleep_hours: 7.5 });
    expect(rejoinNight(stored(after), whole!)).toMatchObject({ sleep_start: '2026-12-09T22:00:00.000Z', total_sleep_hours: 7.5 });
  });

  it('does not mix two aggregate records', () => {
    const aggregate = (source: string, totalSleep: number, deep?: number) =>
      ({ date: '2026-12-10', totalSleep, source, ...(deep === undefined ? {} : { deep }) });
    expect(sleep(aggregate('A', 6, 2), aggregate('B', 7))[0])
      .toMatchObject({ total_sleep_hours: 7, deep_hours: null, source_json: ['B'] });
  });
});

describe('workout source identity', () => {
  it('keeps Traditional Strength Training evidence sent beside a generic name, and adds none otherwise', () => {
    const workout = (id: string, extra: Record<string, unknown>) =>
      ({ id, name: 'Gym', start: '2026-12-10T10:00:00Z', end: '2026-12-10T11:00:00Z', ...extra });
    const [numeric, named, unknown] = normalizeHealth({ data: { workouts: [
      workout('numeric', { activityType: 50 }),
      workout('named', { workoutType: 'Traditional Strength Training' }),
      workout('unknown', {}),
    ] } }).workouts;
    expect([numeric, named, unknown].map(item => [item!.workout_type, item!.activity_identifier])).toEqual([
      ['Gym', '50'], ['Gym', 'Traditional Strength Training'], ['Gym', null],
    ]);
    expect(numeric!.detail_json).toMatchObject({ originalIdentity: { name: 'Gym', activityType: 50 } });
  });
});

describe('iPhone resting energy', () => {
  it('stores a merged day total instead of adding per-source samples to it', () => {
    const sample = (id: string, value: number, aggregation?: 'daily_total') => ({
      id, metric: 'basal_energy_burned', unit: 'kcal', start: '2026-12-09T23:00:00Z', end: '2026-12-10T11:00:00Z', value,
      ...(aggregation ? { aggregation } : {}),
    });
    const parsed = parseDeviceSync({ samples: [sample('watch', 700), sample('scale', 1700), sample('total', 900, 'daily_total')] });
    if (!parsed.ok) throw new Error(parsed.reason);
    expect(normalizeHealth(deviceSyncPayload(parsed.value)).metrics).toEqual([expect.objectContaining({
      metric_name: 'basal_energy_burned', value: 900, fields_json: expect.objectContaining({ healthkit_daily_total: true }),
    })]);
  });
});
