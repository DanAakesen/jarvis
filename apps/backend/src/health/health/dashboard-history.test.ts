import { describe, expect, it } from 'vitest';
import { monthlyTraining } from './read-model.js';
import {
  appleWorkoutGroup,
  classifyManualWorkout,
  classifySyncedWorkout,
  normalizeAppleWorkoutType,
} from './workout-type.js';

describe('all-time training', () => {
  let rows = 0;
  const workout = (
    day: string,
    kind: string | null,
    manual = false,
    activeKcal: number | null = null,
    extra: { id?: string; linkedId?: string; activityIdentifier?: string | null; title?: string | null } = {},
  ) => ({ id: `row-${++rows}`, day, kind, manual, activeKcal, ...extra });

  it('counts a linked pair once with the Watch energy and never merges by time', () => {
    expect(monthlyTraining([
      // Walk-only day must not count as a workout or workout day
      workout('2026-10-30', 'Outdoor Walk'),
      // Manual-only gym split counts
      workout('2026-10-31', 'legs_core', true),
      // Linked: the Watch workout and the logged session are one
      workout('2026-11-01', 'HKWorkoutActivityType(rawValue: 50)', false, 320, { id: 'watch-linked' }),
      workout('2026-11-01', 'strength', true, null, { linkedId: 'watch-linked' }),
      // Same day and category but not linked: two sessions
      workout('2026-11-02', 'Treadmill Run', false, 400),
      workout('2026-11-02', 'cardio', true, null, { title: 'Morning run' }),
    ])).toEqual([
      { month: '2026-10', days: 1, total: 1, activeKcal: null, measuredWorkouts: 0 },
      { month: '2026-11', days: 2, total: 3, activeKcal: 720, measuredWorkouts: 2 },
    ]);
  });

  it('counts a link once whichever side names a counted category, and keeps sessions whose link is missing', () => {
    expect(monthlyTraining([
      // HIIT is not counted on its own, but the linked gym log is
      workout('2026-11-03', 'High Intensity Interval Training', false, 310, { id: 'hiit' }),
      workout('2026-11-03', 'strength', true, null, { linkedId: 'hiit' }),
      // A counted Watch run linked to an uncounted manual log is still one run
      workout('2026-11-04', 'Outdoor Run', false, 450, { id: 'run' }),
      workout('2026-11-04', 'cardio', true, null, { linkedId: 'run' }),
      // The linked Watch workout has not synced: the log still counts
      workout('2026-11-05', 'strength', true, null, { linkedId: 'not-synced' }),
      // Excluded activities and generic manual entries
      workout('2026-11-06', 'Walking', false, 120),
      workout('2026-11-06', 'Cycling', false, 300),
      workout('2026-11-06', 'cardio', true),
      workout('2026-11-06', 'other', true, null, { title: 'Football' }),
    ])).toEqual([
      { month: '2026-11', days: 3, total: 3, activeKcal: 760, measuredWorkouts: 2 },
    ]);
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

  it('classifies only gym strength sessions and actual runs as counted synced workouts', () => {
    for (const gymType of [
      'Traditional Strength Training',
      'traditional_strength_training',
      'Functional Strength Training',
      'HKWorkoutActivityType(rawValue: 50)',
      'HKWorkoutActivityType.init(rawValue: 20)',
      '50',
      20,
      'Strenght Training',
      'WeightTraining',
      'Gym',
      'chest',
      'back',
      'arms',
      'legs',
      'chesttricepscore',
      'backbicepscore',
      'armsshoulders',
      'legscore',
      'chest_triceps_core',
      'back_biceps_core',
      'arms_shoulders',
      'legs_core',
    ]) {
      expect(classifySyncedWorkout(gymType)).toBe('gym');
    }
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
    expect(classifySyncedWorkout('Other', 'chesttricepscore')).toBe('gym');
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
    expect(appleWorkoutGroup('chest')).toBe('strength');
    expect(appleWorkoutGroup('chesttricepscore')).toBe('strength');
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
  });
});
