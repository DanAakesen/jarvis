import { describe, expect, it } from 'vitest';
import { monthlyTraining } from './read-model.js';
import {
  appleWorkoutGroup,
  classifyManualWorkout,
  classifySyncedWorkout,
  isUnverifiedStrength,
  normalizeAppleWorkoutType,
  sourceActivityIdentifier,
} from './workout-type.js';

describe('all-time training', () => {
  let rows = 0;
  const workout = (
    day: string,
    hour: string,
    kind: string | null,
    manual = false,
    activeKcal: number | null = null,
    extra: { id?: string; activityIdentifier?: string | null; title?: string | null } = {},
  ) => ({ id: `row-${++rows}`, day, started: new Date(`${day}T${hour.length === 5 ? `${hour}:00` : hour}Z`), kind, manual, activeKcal, ...extra });

  it('counts synced Traditional Strength Training and runs, never muscle logs', () => {
    expect(monthlyTraining([
      // Walk-only day must not count as a workout or workout day
      workout('2026-10-30', '08:00', 'Outdoor Walk'),
      // A muscle log alone is not a workout
      workout('2026-10-31', '09:00', 'legs_core', true),
      // Walk + muscle log + synced strength + synced run => 1 day, 2 workouts
      workout('2026-11-01', '08:00', 'HKWorkoutActivityType(rawValue: 52)', false, 180),
      workout('2026-11-01', '10:00:00', 'strength', true),
      workout('2026-11-01', '11:59:59', 'HKWorkoutActivityType(rawValue: 50)', false, 320),
      workout('2026-11-01', '16:00', 'Treadmill Run', false, 410),
      // Exactly 2h apart (7200s) must not merge
      workout('2026-11-02', '10:00:00', 'cardio', true, null, { title: 'Morning run' }),
      workout('2026-11-02', '12:00:00', 'Treadmill Run', false, 400),
    ])).toEqual([
      { month: '2026-11', days: 2, total: 4, activeKcal: 1130, measuredWorkouts: 3 },
    ]);
  });

  it('matches manual runs once and excludes functional strength and non-gym/non-run activities', () => {
    expect(monthlyTraining([
      workout('2026-11-02', '09:00', 'strength', true),
      workout('2026-11-02', '09:15', 'Traditional Strength Training', false, 200),
      workout('2026-11-02', '09:45', 'Functional Strength Training', false, 100),
      // Excluded Apple activities and generic/non-gym manual entries
      workout('2026-11-03', '07:00', 'Walking', false, 120),
      workout('2026-11-03', '08:00', 'Cycling', false, 300),
      workout('2026-11-03', '09:00', 'Hiking', false, 250),
      workout('2026-11-03', '10:00', 'Swimming', false, 260),
      workout('2026-11-03', '11:00', 'High Intensity Interval Training', false, 310),
      workout('2026-11-03', '12:00', 'Cross Training', false, 220),
      workout('2026-11-03', '13:00', 'Core Training', false, 90),
      workout('2026-11-03', '14:00', 'Mixed Cardio', false, 180),
      workout('2026-11-03', '15:00', 'cardio', true),
      workout('2026-11-03', '15:30', 'cardio', true, null, { title: 'Treadmill walk' }),
      workout('2026-11-03', '16:00', 'other', true, null, { title: 'Walking to the gym' }),
      workout('2026-11-03', '16:30', 'other', true, null, { title: 'Football' }),
      // Explicit run title on manual cardio counts, deduplicated against synced run
      workout('2026-11-04', '07:00', 'cardio', true, null, { title: 'Morning run' }),
      workout('2026-11-04', '07:10', 'HKWorkoutActivityType(rawValue: 37)', false, 450),
    ])).toEqual([
      { month: '2026-11', days: 2, total: 2, activeKcal: 650, measuredWorkouts: 2 },
    ]);
  });

  it('counts zero, one or two same-day gym workouts, whatever the muscle logs beside them', () => {
    expect(monthlyTraining([
      workout('2026-11-02', '09:00', 'strength', true),
      workout('2026-11-03', '06:00', 'strength', true),
      workout('2026-11-03', '19:00', 'Traditional Strength Training', false, 200),
      workout('2026-11-04', '06:00', 'Traditional Strength Training', false, 100),
      workout('2026-11-04', '12:00', 'strength', true),
      workout('2026-11-04', '12:05', 'strength', true),
      workout('2026-11-04', '19:00', 'HKWorkoutActivityType(rawValue: 50)', false, 300),
      workout('2026-11-05', '10:00', 'strength', true),
      workout('2026-11-05', '10:00', 'HKWorkoutActivityType(rawValue: 20)', false, 150),
    ])).toEqual([{ month: '2026-11', days: 2, total: 3, activeKcal: 600, measuredWorkouts: 3 }]);
  });
});

describe('Apple Health workout_type read normalisation and narrow classifier', () => {
  it('maps duplicate spellings and HealthKit raw values to one canonical snake_case value', () => {
    expect(normalizeAppleWorkoutType('Traditional Strength Training')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('traditional_strength_training')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 50)')).toBe('traditional_strength_training');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType.init(rawValue: 20)')).toBe('functional_strength_training');
    expect(normalizeAppleWorkoutType(37)).toBe('running');
    expect(normalizeAppleWorkoutType('Outdoor Walk')).toBe('walking');
    expect(normalizeAppleWorkoutType('walking')).toBe('walking');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 52)')).toBe('walking');
    expect(normalizeAppleWorkoutType('Outdoor Run')).toBe('running');
    expect(normalizeAppleWorkoutType('Treadmill Running')).toBe('running');
    expect(normalizeAppleWorkoutType('HKWorkoutActivityType(rawValue: 37)')).toBe('running');
    expect(normalizeAppleWorkoutType('Indoor Cycle')).toBe('cycling');
    expect(normalizeAppleWorkoutType('Custom Rowing Drill')).toBe('custom_rowing_drill');
    expect(normalizeAppleWorkoutType('runs')).toBe('runs');
    expect(normalizeAppleWorkoutType('chest')).toBe('chest');
    expect(normalizeAppleWorkoutType('chest_triceps_core')).toBe('chest_triceps_core');
    expect(normalizeAppleWorkoutType('chesttricepscore')).toBe('chesttricepscore');
    expect(normalizeAppleWorkoutType('')).toBeNull();
    expect(normalizeAppleWorkoutType(null)).toBeNull();
  });

  it('counts only Apple Traditional Strength Training and actual runs as counted synced workouts', () => {
    for (const gymType of [
      'Traditional Strength Training',
      'traditional_strength_training',
      'TraditionalStrengthTraining',
      'traditional_strenght_training',
      'HKWorkoutActivityTypeTraditionalStrengthTraining',
      'HKWorkoutActivityType(rawValue: 50)',
      'HKWorkoutActivityType.init(rawValue: 50)',
      'healthkit_50',
      '50',
      50,
    ]) {
      expect(classifySyncedWorkout(gymType)).toBe('gym');
      expect(isUnverifiedStrength(gymType)).toBe(false);
    }
    // Generic labels and guessed titles name no Apple activity, so alone they are flagged or ignored, never counted.
    for (const generic of [
      'gym', 'Gym', 'strength', 'Strength', 'strength_training', 'Strength Training', 'Strenght Training',
      'WeightTraining', 'Weight Training', 'weightlifting', 'Gym Workout', 'gym_session',
    ]) {
      expect(classifySyncedWorkout(generic)).toBeNull();
      expect(isUnverifiedStrength(generic)).toBe(true);
      expect(classifySyncedWorkout('Other', generic)).toBeNull();
      expect(isUnverifiedStrength('Other', generic)).toBe(true);
      expect(classifySyncedWorkout(generic, 'HKWorkoutActivityTypeTraditionalStrengthTraining')).toBe('gym');
      expect(classifySyncedWorkout(generic, '50')).toBe('gym');
      expect(classifySyncedWorkout(generic, 'HKWorkoutActivityType(rawValue: 20)')).toBeNull();
      expect(isUnverifiedStrength(generic, 'HKWorkoutActivityType(rawValue: 20)')).toBe(false);
    }
    for (const title of ['Leg day', 'Morning gym', 'Upper body strength', 'Styrketræning']) {
      expect(classifySyncedWorkout(title)).toBeNull();
    }
    expect(normalizeAppleWorkoutType('Gym')).toBe('gym');
    expect(normalizeAppleWorkoutType('WeightTraining')).toBe('weight_training');
    for (const runType of [
      'Running',
      'runs',
      'Runs',
      'Outdoor Run',
      'Indoor Run',
      'Trail Run',
      'Treadmill Run',
      'Treadmill Running',
      'HKWorkoutActivityType(rawValue: 37)',
      37,
    ]) {
      expect(classifySyncedWorkout(runType)).toBe('run');
    }
    // Fallback to activityIdentifier only for missing/unknown/ambiguous types
    expect(classifySyncedWorkout('Other', 'HKWorkoutActivityType(rawValue: 50)')).toBe('gym');
    expect(classifySyncedWorkout('Other', 'HKWorkoutActivityType(rawValue: 20)')).toBeNull();
    expect(classifySyncedWorkout(null, '37')).toBe('run');
    expect(classifySyncedWorkout('Other', 'runs')).toBe('run');
    expect(classifySyncedWorkout('Treadmill', 'HKWorkoutActivityType(rawValue: 37)')).toBe('run');
    expect(classifySyncedWorkout('Treadmill', 'HKWorkoutActivityType(rawValue: 52)')).toBeNull();
    // Known non-counted synced types must not fall through to a conflicting activityIdentifier
    expect(classifySyncedWorkout('Walking', 'HKWorkoutActivityType(rawValue: 37)')).toBeNull();
    expect(classifySyncedWorkout('Walking', 'runs')).toBeNull();
    expect(classifySyncedWorkout('Outdoor Walk', 'running')).toBeNull();
    expect(classifySyncedWorkout('Outdoor Walk', 'chest')).toBeNull();
    expect(classifySyncedWorkout('Treadmill Walk', '37')).toBeNull();
    expect(classifySyncedWorkout('Cycling', '50')).toBeNull();
    expect(classifySyncedWorkout('High Intensity Interval Training', '50')).toBeNull();
    expect(classifySyncedWorkout('Power Walk', 'running')).toBeNull();
    expect(classifySyncedWorkout('Boxing', '50')).toBeNull();

    for (const excluded of [
      'Functional Strength Training',
      'HKWorkoutActivityType.init(rawValue: 20)',
      20,
      'chest',
      'chest_triceps_core',
      'legscore',
      'Walking',
      'Outdoor Walk',
      'Treadmill',
      'Treadmill Walk',
      '52',
      'Cycling',
      'Indoor Cycle',
      '13',
      'Hiking',
      '24',
      'Swimming',
      '46',
      'High Intensity Interval Training',
      'HIIT',
      '63',
      'Cross Training',
      '11',
      'Core Training',
      '59',
      'Mixed Cardio',
      '73',
      'Rowing',
      'Elliptical',
      'Stair Climbing',
      'Yoga',
      'Other',
      '',
      null,
    ]) {
      expect(classifySyncedWorkout(excluded)).toBeNull();
    }

    expect(appleWorkoutGroup('Traditional Strength Training')).toBe('strength');
    expect(appleWorkoutGroup('Functional Strength Training')).toBe('other');
    expect(appleWorkoutGroup('Outdoor Run')).toBe('cardio');
    expect(appleWorkoutGroup('runs')).toBe('cardio');
    expect(appleWorkoutGroup('High Intensity Interval Training')).toBe('other');
    expect(appleWorkoutGroup('Core Training')).toBe('other');
    expect(appleWorkoutGroup('Outdoor Walk')).toBe('other');
  });

  it('classifies manual gym muscle splits and explicit run/gym titles while excluding generic cardio, bare equipment, and walking titles', () => {
    expect(classifyManualWorkout({ muscleGroups: ['Chest', 'Triceps'] })).toBe('gym');
    expect(classifyManualWorkout({ muscleGroups: ['Core'] })).toBe('gym');
    expect(classifyManualWorkout({ muscleGroups: ['Chest', 'Cardio'] })).toBe('gym');
    expect(classifyManualWorkout({ sessionType: 'strength' })).toBe('gym');
    for (const splitType of [
      'chest',
      'back',
      'arms',
      'legs',
      'chesttricepscore',
      'backbicepscore',
      'armsshoulders',
      'legscore',
      'legs_core',
    ]) {
      expect(classifyManualWorkout({ sessionType: splitType })).toBe('gym');
    }
    expect(classifyManualWorkout({ sessionType: 'runs' })).toBe('run');
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Gym session' })).toBe('gym');
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Strength training' })).toBe('gym');
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Styrketræning' })).toBe('gym');

    expect(classifyManualWorkout({ sessionType: 'cardio', title: 'Morning run' })).toBe('run');
    expect(classifyManualWorkout({ sessionType: 'cardio', title: '5k treadmill run' })).toBe('run');
    expect(classifyManualWorkout({ sessionType: 'cardio', title: 'Treadmill running' })).toBe('run');
    expect(classifyManualWorkout({ muscleGroups: ['Cardio'], title: 'Outdoor run' })).toBe('run');
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Løbetur' })).toBe('run');

    expect(classifyManualWorkout({ sessionType: 'cardio' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'cardio', title: 'Runs' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Runs' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Chest' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Back' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Arms' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Legs' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'chesttricepscore' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'cardio', title: 'Treadmill' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'cardio', title: 'Treadmill walk' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Treadmill' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Treadmill walk' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Walking to the gym' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Walk to gym' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Cycling to the gym' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Commute to the gym' })).toBeNull();
    expect(classifyManualWorkout({ muscleGroups: ['Cardio'] })).toBeNull();
    expect(classifyManualWorkout({ muscleGroups: ['Cardio'], title: 'Cycling' })).toBeNull();
    expect(classifyManualWorkout({ muscleGroups: ['Cardio'], title: 'Gym bike' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Walk' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'HIIT' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Core training' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: 'Football' })).toBeNull();
    expect(classifyManualWorkout({ sessionType: 'other', title: null })).toBeNull();
    // A generic label typed into the muscle log is still a muscle log.
    for (const sessionType of ['strength', 'gym', 'strength_training', 'weightlifting', 'Gym Workout']) {
      expect(classifyManualWorkout({ sessionType })).toBe('gym');
    }
  });
});

describe('source identity kept before normalisation', () => {
  it('recovers only an explicit Traditional Strength Training identity sent in another field', () => {
    for (const original of [
      { activityType: 50 },
      { activityType: 'HKWorkoutActivityType(rawValue: 50)' },
      JSON.stringify({ workoutType: 'Traditional Strength Training' }),
    ]) {
      expect(classifySyncedWorkout('Gym', sourceActivityIdentifier(null, original))).toBe('gym');
    }
    for (const original of [null, '', 'not json', {}, { activityType: 'Strength Training' }, { activityType: 20 }, { name: 'Gym' }]) {
      expect(sourceActivityIdentifier(null, original)).toBeNull();
      expect(sourceActivityIdentifier('source-id', original)).toBe('source-id');
    }
    // A recognised identifier is authoritative over other fields.
    expect(sourceActivityIdentifier('20', { activityType: 50 })).toBe('20');
  });
});
