/**
 * Normalises Apple Health workout_type spellings on read so every client receives one canonical
 * snake_case identifier without rewriting stored rows in daily.health_workouts.
 */

const canonicalWorkoutTypes: Readonly<Record<string, string>> = {
  // Strength & conditioning
  '50': 'traditional_strength_training',
  traditionalstrengthtraining: 'traditional_strength_training',
  strengthtraining: 'traditional_strength_training',
  strength: 'traditional_strength_training',
  gym: 'traditional_strength_training',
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
  indoorrun: 'running',
  trailrun: 'running',
  treadmill: 'running',
  '52': 'walking',
  walking: 'walking',
  walk: 'walking',
  outdoorwalk: 'walking',
  indoorwalk: 'walking',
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

const strengthWorkoutTypes = new Set([
  'traditional_strength_training',
  'functional_strength_training',
  'core_training',
  'cross_training',
  'high_intensity_interval_training',
]);

function fallbackSnakeCase(trimmed: string): string {
  const stripped = trimmed.replace(/^HKWorkoutActivityType(?=[A-Z])/u, '');
  const snake = stripped
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toLowerCase();
  return snake || trimmed;
}

/** Return the canonical snake_case Apple Health workout type for a stored workout_type value. */
export function normalizeAppleWorkoutType(value: unknown): string | null {
  if (typeof value !== 'string') return value === null || value === undefined ? null : String(value);
  const trimmed = value.trim();
  if (!trimmed) return null;
  const compact = trimmed
    .toLowerCase()
    .replace(/^hkworkoutactivitytype/u, '')
    .replace(/[^a-z0-9]/gu, '')
    .replace(/^(?:rawvalue|healthkit)(\d+)$/u, '$1')
    .replaceAll('strenght', 'strength');
  return canonicalWorkoutTypes[compact] ?? fallbackSnakeCase(trimmed);
}

/** Classify a normalised Apple Health workout type for monthly training deduplication. */
export function appleWorkoutGroup(value: unknown): 'strength' | 'cardio' | 'other' {
  const normalized = normalizeAppleWorkoutType(value);
  if (!normalized) return 'other';
  if (strengthWorkoutTypes.has(normalized)) return 'strength';
  if (normalized === 'running') return 'cardio';
  return 'other';
}
