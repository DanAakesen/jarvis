import { describe, expect, it } from 'vitest';
import { monthlyTraining } from './read-model.js';
import { appleWorkoutGroup, normalizeAppleWorkoutType } from './workout-type.js';

describe('all-time training', () => {
  it('counts manual and synced workouts, matching each compatible manual entry at most once', () => {
    const workout = (day: string, hour: string, kind: string, manual = false, activeKcal: number | null = null) =>
      ({ day, started: new Date(day + 'T' + hour + ':00Z'), kind, manual, activeKcal });
    expect(monthlyTraining([
      workout('2026-10-31', '09:00', 'legs_core', true),
      workout('2026-11-01', '10:00', 'cardio', true),
      workout('2026-11-01', '10:15', 'HKWorkoutActivityType(rawValue: 37)', false, 150),
      workout('2026-11-01', '10:30', 'running', false, 0),
      workout('2026-11-01', '11:00', 'strengthtraining'),
    ])).toEqual([{ month: '2026-10', days: 1, total: 1, activeKcal: null, measuredWorkouts: 0 }, { month: '2026-11', days: 1, total: 3, activeKcal: 150, measuredWorkouts: 2 }]);
  });
});

describe('Apple Health workout_type read normalisation', () => {
  it('maps duplicate spellings and HealthKit raw values to one canonical snake_case value', () => {
    expect(normalizeAppleWorkoutType('Traditional Strength Training')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('traditional_strength_training')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 50)')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('Outdoor Walk')).toBe('walking');
    expect(normalizeAppleWorkoutType('walking')).toBe('walking');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 52)')).toBe('walking');
    expect(normalizeAppleWorkoutType('Outdoor Run')).toBe('running');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 37)')).toBe('running');
    expect(normalizeAppleWorkoutType('Indoor Cycle')).toBe('cycling');
    expect(normalizeAppleWorkoutType('Custom Rowing Drill')).toBe('custom_rowing_drill');
    expect(normalizeAppleWorkoutType('')).toBeNull();
    expect(normalizeAppleWorkoutType(null)).toBeNull();
  });

  it('classifies normalised workout types into strength, cardio, or other', () => {
    expect(appleWorkoutGroup('Traditional Strength Training')).toBe('strength');
    expect(appleWorkoutGroup('Outdoor Run')).toBe('cardio');
    expect(appleWorkoutGroup('Outdoor Walk')).toBe('other');
  });
});
