/**
 * Normalises Apple Health workout_type spellings on read and provides the single shared narrow
 * classifier for counted workouts (gym sessions and actual runs only) without rewriting stored rows
 * in daily.health_workouts.
 */

export type CountedWorkoutCategory = 'gym' | 'run';

export interface ManualWorkoutClassificationInput {
  readonly sessionType?: unknown;
  readonly muscleGroups?: readonly unknown[] | null | undefined;
  readonly title?: unknown;
}

const canonicalWorkoutTypes: Readonly<Record<string, string>> = {
  // Strength & conditioning
  '50': 'traditional_strength_training',
  traditionalstrengthtraining: 'traditional_strength_training',
  '20': 'functional_strength_training',
  functionalstrengthtraining: 'functional_strength_training',
  '59': 'core_training',
  coretraining: 'core_training',
  '11': 'cross_training',
  crosstraining: 'cross_training',
  '63': 'high_intensity_interval_training',
  highintensityintervaltraining: 'high_intensity_interval_training',
  hiit: 'high_intensity_interval_training',

  // Running & walking
  '37': 'running',
  running: 'running',
  run: 'running',
  outdoorrun: 'running',
  outdoorrunning: 'running',
  indoorrun: 'running',
  indoorrunning: 'running',
  trailrun: 'running',
  trailrunning: 'running',
  trackrun: 'running',
  trackrunning: 'running',
  treadmillrun: 'running',
  treadmillrunning: 'running',
  '52': 'walking',
  walking: 'walking',
  walk: 'walking',
  outdoorwalk: 'walking',
  outdoorwalking: 'walking',
  indoorwalk: 'walking',
  indoorwalking: 'walking',
  treadmillwalk: 'walking',
  treadmillwalking: 'walking',
  '24': 'hiking',
  hiking: 'hiking',
  hike: 'hiking',

  // Cycling, swimming & cardio machines
  '13': 'cycling',
  cycling: 'cycling',
  cycle: 'cycling',
  outdoorcycle: 'cycling',
  indoorcycle: 'cycling',
  outdoorcycling: 'cycling',
  indoorcycling: 'cycling',
  bike: 'cycling',
  biking: 'cycling',
  '46': 'swimming',
  swimming: 'swimming',
  swim: 'swimming',
  poolswim: 'swimming',
  openwaterswim: 'swimming',
  '35': 'rowing',
  rowing: 'rowing',
  indoorrowing: 'rowing',
  outdoorrowing: 'rowing',
  '16': 'elliptical',
  elliptical: 'elliptical',
  '44': 'stair_climbing',
  stairclimbing: 'stair_climbing',
  stairstepper: 'stair_climbing',
  '73': 'mixed_cardio',
  mixedcardio: 'mixed_cardio',

  // Mobility, recovery & sports
  '57': 'yoga',
  yoga: 'yoga',
  '66': 'pilates',
  pilates: 'pilates',
  '80': 'cooldown',
  cooldown: 'cooldown',
  '19': 'flexibility',
  flexibility: 'flexibility',
  '29': 'mind_and_body',
  mindandbody: 'mind_and_body',
  '41': 'soccer',
  soccer: 'soccer',
  football: 'soccer',
  '48': 'tennis',
  tennis: 'tennis',
  '4': 'badminton',
  badminton: 'badminton',
  '6': 'basketball',
  basketball: 'basketball',
  '3000': 'other',
  other: 'other',
};

/** Only Apple's Traditional Strength Training, by name or HealthKit 50, is a gym session. */
const countedGymAppleType = 'traditional_strength_training';

const recognizedAppleTypes = new Set(Object.values(canonicalWorkoutTypes).filter(type => type !== 'other'));

/** Compacted labels that name no Apple activity, so alone they cannot prove Traditional Strength Training. */
const genericStrengthLabels = new Set([
  'strength',
  'strengthtraining',
  'gym',
  'gymworkout',
  'gymsession',
  'weighttraining',
  'weightlifting',
]);

// `name` is left out: when sent it is already stored as workout_type.
const sourceIdentityFields = [
  'workoutType', 'activityType', 'activityIdentifier', 'activityTypeIdentifier', 'workoutActivityType',
];

const countedLegacyRunTypes = new Set([
  'runs',
]);

const fallbackAppleWorkoutTypes = new Set([
  'other',
  'unknown',
  'treadmill',
]);

const countedManualGymSessionTypes = new Set([
  'strength',
  'gym',
  'chest',
  'back',
  'arms',
  'legs',
  'chest_triceps_core',
  'back_biceps_core',
  'arms_shoulders',
  'legs_core',
  'chesttricepscore',
  'backbicepscore',
  'armsshoulders',
  'legscore',
]);

const nonCountedActivityPattern =
  /(?:^|[^\p{L}\p{N}])(?:walk|walking|walks|gå|gåtur|hike|hiking|cycle|cycling|bike|biking|swim|swimming|hiit|cross\s*training|core\s*training|yoga|pilates|rowing|elliptical|stair\s*climbing|stairmaster|mobility|stretch|stretching|sauna)(?:$|[^\p{L}\p{N}])/iu;
const manualRunTitlePattern =
  /(?:^|[^\p{L}\p{N}])(?:running|run|løb|løbetur)(?:$|[^\p{L}\p{N}])/iu;
const manualStrengthTitlePattern =
  /(?:^|[^\p{L}\p{N}])(?:strength|weight\s*training|weightlifting|styrke|styrketræning)(?:$|[^\p{L}\p{N}])/iu;
const manualGymWordPattern = /(?:^|[^\p{L}\p{N}])gym(?:$|[^\p{L}\p{N}])/iu;
const manualGymDestinationPattern =
  /(?:^|[^\p{L}\p{N}])(?:to|from|til|fra)\s+(?:the\s+)?gym(?:$|[^\p{L}\p{N}])/iu;

function fallbackSnakeCase(trimmed: string): string {
  const stripped = trimmed.replace(/^HKWorkoutActivityType(?=[A-Z])/u, '');
  const snake = stripped
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toLowerCase();
  return snake || trimmed;
}

function compactWorkoutType(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return String(Math.trunc(value));
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const compact = trimmed
    .toLowerCase()
    .replace(/^hkworkoutactivitytype/u, '')
    .replace(/[^a-z0-9]/gu, '')
    .replace(/^(?:init)?(?:rawvalue|healthkit)(\d+)$/u, '$1')
    .replaceAll('strenght', 'strength');
  return compact || null;
}

/** Return the canonical snake_case Apple Health workout type for a stored workout_type value. */
export function normalizeAppleWorkoutType(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const key = String(Math.trunc(value));
    return canonicalWorkoutTypes[key] ?? key;
  }
  if (typeof value !== 'string') return value === null || value === undefined ? null : String(value);
  const trimmed = value.trim();
  if (!trimmed) return null;
  const compact = compactWorkoutType(trimmed);
  return (compact ? canonicalWorkoutTypes[compact] : undefined) ?? fallbackSnakeCase(trimmed);
}

function classifyNormalizedAppleType(normalized: string | null): CountedWorkoutCategory | null {
  if (!normalized) return null;
  if (normalized === countedGymAppleType) return 'gym';
  if (normalized === 'running') return 'run';
  return null;
}

function classifyAppleWorkoutValue(value: unknown): CountedWorkoutCategory | null {
  const direct = classifyNormalizedAppleType(normalizeAppleWorkoutType(value));
  if (direct) return direct;
  const compact = compactWorkoutType(value);
  return compact && countedLegacyRunTypes.has(compact) ? 'run' : null;
}

/** Classify a synced Apple Health workout as a counted gym session, counted run, or excluded (null). */
export function classifySyncedWorkout(
  workoutType: unknown,
  activityIdentifier?: unknown,
): CountedWorkoutCategory | null {
  const direct = classifyAppleWorkoutValue(workoutType);
  if (direct) return direct;
  if (isGenericStrengthLabel(workoutType)) {
    return classifyAppleWorkoutValue(activityIdentifier) === 'gym' ? 'gym' : null;
  }
  const normalizedType = normalizeAppleWorkoutType(workoutType);
  if (normalizedType !== null && !fallbackAppleWorkoutTypes.has(normalizedType)) {
    return null;
  }
  return classifyAppleWorkoutValue(activityIdentifier);
}

function isGenericStrengthLabel(value: unknown): boolean {
  const compact = compactWorkoutType(value);
  return compact !== null && genericStrengthLabels.has(compact);
}

/** A synced workout known only by a generic strength label: its Apple type is unknown, so it is not counted. */
export function isUnverifiedStrength(workoutType: unknown, activityIdentifier?: unknown): boolean {
  if (classifySyncedWorkout(workoutType, activityIdentifier)) return false;
  if (recognizedAppleTypes.has(normalizeAppleWorkoutType(activityIdentifier) ?? '')) return false;
  if (isGenericStrengthLabel(workoutType)) return true;
  const normalizedType = normalizeAppleWorkoutType(workoutType);
  return (normalizedType === null || fallbackAppleWorkoutTypes.has(normalizedType))
    && isGenericStrengthLabel(activityIdentifier);
}

/**
 * The activity identifier, or a Traditional Strength Training identity the source sent in another field
 * (kept in detail_json.originalIdentity) when the identifier itself names no Apple activity.
 */
export function sourceActivityIdentifier(activityIdentifier: string | null, originalIdentity: unknown): string | null {
  if (recognizedAppleTypes.has(normalizeAppleWorkoutType(activityIdentifier) ?? '')) return activityIdentifier;
  let identity = originalIdentity;
  if (typeof identity === 'string') {
    try {
      identity = JSON.parse(identity);
    } catch {
      return activityIdentifier;
    }
  }
  if (!identity || typeof identity !== 'object') return activityIdentifier;
  const evidence = sourceIdentityFields
    .map(field => (identity as Record<string, unknown>)[field])
    .find(value => normalizeAppleWorkoutType(value) === countedGymAppleType);
  return evidence === undefined ? activityIdentifier : String(evidence);
}

function classifyManualTitle(title: unknown): CountedWorkoutCategory | null {
  if (typeof title !== 'string') return null;
  const trimmed = title.trim();
  if (!trimmed) return null;
  const repaired = trimmed
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replaceAll(/strenght/giu, 'strength');
  if (nonCountedActivityPattern.test(repaired)) return null;
  if (manualRunTitlePattern.test(repaired)) return 'run';
  if (manualStrengthTitlePattern.test(repaired)) return 'gym';
  if (manualGymWordPattern.test(repaired) && !manualGymDestinationPattern.test(repaired)) return 'gym';
  return null;
}

/**
 * Classify a manual training log entry as a muscle log ('gym'), a counted run, or excluded (null). A muscle log is
 * never a workout: gym sessions come only from synced Traditional Strength Training.
 */
export function classifyManualWorkout(
  input: ManualWorkoutClassificationInput,
): CountedWorkoutCategory | null {
  let cardioOnlyMuscleGroup = false;
  if (Array.isArray(input.muscleGroups) && input.muscleGroups.length > 0) {
    const normalizedGroups = input.muscleGroups
      .filter((group): group is string => typeof group === 'string')
      .map(group => group.trim().toLowerCase())
      .filter(Boolean);
    if (normalizedGroups.some(group => group !== 'cardio')) return 'gym';
    cardioOnlyMuscleGroup = normalizedGroups.length > 0;
  }

  const sessionType = typeof input.sessionType === 'string' ? input.sessionType.trim().toLowerCase() : '';
  if (countedManualGymSessionTypes.has(sessionType)) return 'gym';

  if (cardioOnlyMuscleGroup || sessionType === 'cardio') {
    return classifyManualTitle(input.title) === 'run' ? 'run' : null;
  }

  if (sessionType && sessionType !== 'other') {
    return isGenericStrengthLabel(sessionType) ? 'gym' : classifyAppleWorkoutValue(sessionType);
  }

  return classifyManualTitle(input.title);
}

/** Classify a normalised Apple Health workout type for monthly training deduplication. */
export function appleWorkoutGroup(value: unknown): 'strength' | 'cardio' | 'other' {
  const category = classifySyncedWorkout(value);
  if (category === 'gym') return 'strength';
  if (category === 'run') return 'cardio';
  return 'other';
}
