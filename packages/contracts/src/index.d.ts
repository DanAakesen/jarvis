import type { ZodType } from 'zod';

export interface XWatch {
  id: string;
  handle: string | null;
  interest: string;
  delivery: 'inbox' | 'push';
  enabled: boolean;
}
export type SourcePriority = 'critical' | 'high' | 'normal';
export interface NewsFeedItem { url: string; priority: SourcePriority }
export interface PrioritizedXWatch extends XWatch { priority: SourcePriority }
export function isSourcePriority(value: unknown): value is SourcePriority;
export function normalizePrioritizedXWatches(value: unknown): PrioritizedXWatch[] | null;
export interface XWatchlist { watches: XWatch[] }
export const defaultTiboResetWatch: Readonly<XWatch>;
export function normalizeXWatchHandle(input: string): string | null;
export function normalizeXWatches(value: unknown): XWatch[] | null;

export declare const appearanceBuiltInThemeIds: readonly ['orange', 'red', 'teal', 'blue'];
export type AppearanceBuiltInThemeId = typeof appearanceBuiltInThemeIds[number];
export declare const appearanceSurfaceKeys: readonly ['surface-page', 'surface-card', 'surface-control', 'surface-selected', 'surface-field', 'surface-next', 'surface-activity', 'surface-schedule', 'surface-training', 'surface-steps', 'surface-sleep', 'surface-nutrition', 'surface-calendar', 'surface-agenda'];
export type AppearanceAppIcon = AppearanceBuiltInThemeId | 'violet';
export type AppearanceDensity = 'compact' | 'cosy' | 'standard' | 'spacious' | 'comfortable';
export type AppearanceBuiltInThemeAccentPair = Readonly<{
  accent: string;
  'accent-secondary': string;
}>;
export declare const appearanceBuiltInThemeAccents: Readonly<Record<AppearanceBuiltInThemeId, AppearanceBuiltInThemeAccentPair>>;
export declare const appearanceOrbPresets: readonly {
  readonly id: AppearanceBuiltInThemeId;
  readonly label: string;
  readonly primary: string;
  readonly secondary: string;
}[];
export declare const appearanceThemesMaxCount: 24;
export declare const appearanceThemesMaxBytes: 32768;
export type AppearanceSurfaceKey = typeof appearanceSurfaceKeys[number];
export type AppearanceThemeValueKey =
  | 'accent' | 'accent-secondary' | 'card-glow' | 'card-glow-color'
  | 'gradient' | 'frost' | 'glass' | 'glow' | 'radius' | 'background' | 'app-icon';
export declare const appearanceThemeValueKeys: readonly AppearanceThemeValueKey[];
export type AppearanceThemeValues = {
  accent?: string | null;
  'accent-secondary'?: string | null;
  'card-glow'?: 'primary' | 'secondary' | 'custom';
  'card-glow-color'?: string | null;
  gradient?: number;
  frost?: number;
  glass?: number;
  glow?: number;
  radius?: number;
  background?: 'living-aurora' | 'daylight-studio';
  'app-icon'?: AppearanceAppIcon;
};
export interface AppearanceTheme {
  id: string;
  name: string;
  values: AppearanceThemeValues;
}
export declare const appearanceDefaults: Readonly<{
  theme: 'system'; accent: '#FFB45C'; 'accent-secondary': '#5F9FF9'; 'card-glow': 'primary';
  'card-glow-color': '#FFB45C'; gradient: 85; frost: 60; glass: 48;
  'app-icon': 'orange'; 'opening-screen': true; 'background-motion': true;
  background: 'living-aurora'; backdrop: 'dots'; glow: 1; motion: 'full'; radius: 24; density: 'cosy';
  themes: readonly AppearanceTheme[];
}>;

export type BackdropMode = 'dots' | 'color' | 'image';
export declare const backdropModes: readonly BackdropMode[];
export declare const backdropImageRevisionPattern: string;
export declare const backdropImageLimits: Readonly<{ uploadBytes: number; storedBytes: number; longestEdge: number; inputPixels: number }>;
export declare const backdropContrast: Readonly<{ muted: 4.5; faint: 3 }>;
export declare const backdropPalettes: Readonly<Record<'dark' | 'light', Readonly<{ page: string; muted: string; faint: string; worst: string }>>>;
export declare function isBackdropRevision(value: unknown): value is string;
export declare function isBackdropSelection(values: { backdrop?: unknown; 'backdrop-color'?: unknown; 'backdrop-image'?: unknown }): boolean;
export declare function contrastRatio(first: string | readonly number[], second: string | readonly number[]): number;
export declare function backdropPageAmount(worst: string, mode: 'dark' | 'light'): number;
export declare function readableBackdropColor(color: string, mode: 'dark' | 'light'): string;
export declare function backdropScrimOpacity(mode: 'dark' | 'light'): number;
export declare const backdropVeilGrid: Readonly<{ longestEdge: 256; cell: 8 }>;
export interface BackdropToneGrid { columns: number; rows: number; lightest: Uint8Array; darkest: Uint8Array }
export interface BackdropVeil { columns: number; rows: number; alpha: Uint8Array }
export declare function backdropToneGrid(rgba: ArrayLike<number>, width: number, height: number): BackdropToneGrid;
export declare function backdropVeil(grid: BackdropToneGrid, mode: 'dark' | 'light'): BackdropVeil;

export type AppearancePreferences = {
  theme: 'light' | 'dark' | 'system';
  'app-icon'?: AppearanceAppIcon;
  'opening-screen'?: boolean;
  'background-motion'?: boolean;
  accent?: string;
  'accent-secondary'?: string;
  'card-glow'?: 'primary' | 'secondary' | 'custom';
  'card-glow-color'?: string;
  'surface-tint'?: string;
  background?: 'living-aurora' | 'daylight-studio';
  backdrop?: BackdropMode;
  'backdrop-color'?: string;
  'backdrop-image'?: string;
  glow?: number;
  motion?: 'full' | 'calm' | 'reduced';
  radius?: number;
  density?: AppearanceDensity;
  gradient?: number;
  frost?: number;
  glass?: number;
  themes?: AppearanceTheme[];
  'theme-id'?: string | null;
} & Partial<Record<AppearanceSurfaceKey, string>> & Partial<Record<FactoryColorKey, string>>;
export type AppearanceFieldSchema = {
  readonly type: 'string' | 'boolean' | 'number' | 'integer' | 'array' | readonly ['string', 'null'];
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly maxItems?: number;
  readonly items?: Readonly<Record<string, unknown>>;
};
export interface AppearanceFieldDefinition {
  readonly group: 'basic' | 'advanced' | 'factory';
  readonly nativeEditor?: boolean;
  readonly label: { readonly en: string; readonly da: string };
  readonly default: string | number | boolean | null | readonly AppearanceTheme[];
  readonly schema: AppearanceFieldSchema;
}
export declare const appearanceFieldRegistry: Readonly<Record<keyof AppearancePreferences, AppearanceFieldDefinition>>;
export declare const appearanceFieldSchemas: Readonly<Record<keyof AppearancePreferences, AppearanceFieldSchema>>;
export declare const appearanceClearableKeys: readonly (AppearanceSurfaceKey | FactoryColorKey | 'accent' | 'accent-secondary' | 'surface-tint' | 'card-glow-color' | 'theme-id' | 'backdrop-color' | 'backdrop-image')[];
export type FactoryColorKey = 'factory-decision' | 'factory-test' | 'factory-working' | 'factory-queued' | 'factory-done';
export declare const factoryColorKeys: readonly FactoryColorKey[];
export declare const factoryColorDefaults: Readonly<Record<FactoryColorKey, string>>;
export declare function isAppearanceThemeId(value: unknown): value is string;
export declare function isAppearanceTheme(value: unknown): value is AppearanceTheme;
export declare function isAppearanceThemes(value: unknown): value is AppearanceTheme[];
export declare function isValidAppearanceThemeId(themeId: unknown, themes?: readonly AppearanceTheme[]): boolean;
export declare function isAppearanceFieldValue(key: string, value: unknown): boolean;
export interface AppearanceSnapshot {
  appearance: AppearancePreferences;
  effective: Required<Omit<AppearancePreferences, AppearanceSurfaceKey | 'surface-tint' | 'theme-id' | 'backdrop-color' | 'backdrop-image'>> & Record<AppearanceSurfaceKey | 'surface-tint' | 'theme-id' | 'backdrop-color' | 'backdrop-image', string | null>;
  options: {
    orbPresets: typeof appearanceOrbPresets;
    builtInThemeAccents?: typeof appearanceBuiltInThemeAccents;
    fields: typeof appearanceFieldSchemas;
    registry?: typeof appearanceFieldRegistry;
  };
}

export interface VaultMirrorStatus {
  runId: string;
  startedAt: string;
  finishedAt: string;
  outcome: 'ok' | 'ok-noop' | 'skipped-busy' | 'needs-attention' | 'failed';
  reason?: 'auth' | 'policy-missing' | 'repo-not-private' | 'pull-failed' | 'guard-tripped'
    | 'conflict' | 'secret-match' | 'push-rejected' | 'upload-failed' | 'state-corrupt'
    | 'timeout' | 'unexpected' | 'upload-paused';
  writeBack: 'dry-run' | 'on';
  approved: number;
  pushed: number;
  writtenBack: number;
  deleted: number;
  conflicts: number;
  skipped: number;
  credentialMatches: number;
  pendingWriteBack: number;
  consecutiveFailures: number;
  changedOnGitHub?: number;
  changedOnObsidian?: number;
  deletedOnGitHub?: number;
  deletedOnObsidian?: number;
  deferredOnGitHub?: number;
  deferredOnObsidian?: number;
  guardReasons?: (
    | 'invalid-input' | 'max-changed-G' | 'max-changed-O' | 'max-deletes-G'
    | 'max-deletes-O' | 'base-deletion-ratio' | 'empty-side' | 'missing-base-O'
    | 'missing-base-G'
  )[];
  lastSuccessAt: string | null;
  conflictPaths: string[];
}
export const vaultMirrorStatusSchema: ZodType<VaultMirrorStatus>;
export interface VaultMirrorStatusView {
  state: 'not-set-up' | 'healthy' | 'stale' | 'needs-attention' | 'failed' | 'read-error';
  lastSuccessAt: string | null;
  lastRunAt?: string;
  outcome?: VaultMirrorStatus['outcome'];
  guardReasons?: VaultMirrorStatus['guardReasons'];
  changedOnGitHub?: number;
  changedOnObsidian?: number;
  deletedOnGitHub?: number;
  deletedOnObsidian?: number;
  deferredOnGitHub?: number;
  deferredOnObsidian?: number;
  readReason?: 'backend-not-configured' | 'status-missing' | 'access-denied' | 'timed-out'
    | 'invalid' | 'unavailable';
  writeBack?: VaultMirrorStatus['writeBack'];
  reason?: VaultMirrorStatus['reason'];
  counts?: Pick<VaultMirrorStatus, 'approved' | 'pushed' | 'writtenBack' | 'deleted' | 'conflicts'
    | 'skipped' | 'credentialMatches' | 'pendingWriteBack' | 'consecutiveFailures'>;
  conflictPaths?: string[];
}
export const vaultMirrorStatusViewSchema: ZodType<VaultMirrorStatusView>;

/** Reserved IDs only; native Health renderers are implemented in P12-16. */
export const healthViewIds: Readonly<{
  status: 'health-status'; recomp: 'health-recomp'; review: 'health-review'; ready: 'health-ready';
}>;
export type HealthViewKind = keyof typeof healthViewIds;
export type HealthViewId = typeof healthViewIds[HealthViewKind];
export const healthModuleId: 'health';
export const healthContractVersion: 1;
export const workoutMuscleGroups: readonly [
  'Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Forearms', 'Core',
  'Glutes', 'Quads', 'Hamstrings', 'Calves', 'Cardio',
];
export type WorkoutMuscleGroup = typeof workoutMuscleGroups[number];
export function isWorkoutMuscleGroup(value: unknown): value is WorkoutMuscleGroup;
export const workoutSessionTypes: readonly [
  'chest_triceps_core', 'back_biceps_core', 'arms_shoulders', 'legs_core', 'cardio', 'other',
];
export type WorkoutSessionType = typeof workoutSessionTypes[number];
export const workoutHistoryDays: readonly [7, 14, 30, 90, 182, 365];
export type WorkoutHistoryDays = typeof workoutHistoryDays[number];
export function isWorkoutHistoryDays(value: unknown): value is WorkoutHistoryDays;
export const workoutHistoryDefaultLimit: 50;
export const workoutHistoryMaxLimit: 500;
export interface TrainingWorkoutEntry {
  readonly id: string;
  readonly sessionType: WorkoutSessionType;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly title: string | null;
  readonly startedAt: string;
  readonly durationMinutes: number | null;
  readonly note: string | null;
  readonly deletedAt: string | null;
  readonly updatedAt: string;
  readonly revision: number;
  readonly vault: 'synced' | 'pending';
  /** @deprecated Always null: logs match Apple workouts by training day, without links. Kept for installed clients. */
  readonly appleWorkoutId?: string | null;
}
export interface TrainingWorkoutsResponse {
  readonly items: readonly TrainingWorkoutEntry[];
  readonly hasMore: boolean;
}
export interface MaxLiftEntry {
  readonly id: string;
  readonly exerciseName: string;
  readonly weightKg: number;
  readonly reps: number;
  readonly sets: number;
  readonly performedAt: string;
  readonly deletedAt: string | null;
  readonly updatedAt: string;
  readonly revision: number;
  readonly workoutId: string | null;
  readonly isBest: boolean;
}
export interface MaxLiftWriteEntry {
  readonly id: string;
  readonly exerciseName: string;
  readonly weightKg: number;
  readonly reps: number;
  readonly sets: number;
  readonly performedAt: string;
  readonly deletedAt: string | null;
  readonly updatedAt: string;
  readonly revision: number;
  readonly workoutId: string | null;
  readonly isBest: boolean;
  readonly vault: 'synced' | 'pending';
}
export interface ExerciseSummary {
  readonly exerciseName: string;
  readonly exerciseKey: string;
  readonly weightKg: number;
  readonly reps: number;
  readonly sets: number;
  readonly performedAt: string;
}

/** `GET /health/progress` (#2782). Null always means "no data", never zero. */
export type HealthProgressPeriod = 'day' | 'week' | 'month' | '7d' | '30d';
export type HealthProgressMetric =
  | 'activeKcal' | 'eatenKcal' | 'proteinGrams' | 'steps' | 'sleepHours'
  | 'weightKg' | 'bodyFatPercent' | 'fatMassKg' | 'leanBodyMassKg' | 'muscleMassKg';
export interface HealthProgressRange {
  readonly from: string;
  readonly to: string;
  readonly days: number;
}
export interface HealthProgressDay {
  readonly date: string;
  /** True only for today, whose totals are still growing. */
  readonly partial: boolean;
  readonly activeKcal: number | null;
  /** Resting energy actually recorded by Apple Health; never the resting target. */
  readonly restingKcal: number | null;
  /** `restingKcal` + `activeKcal`; null unless both are known. Workout calories are already inside `activeKcal`. */
  readonly burnedKcal: number | null;
  readonly eatenKcal: number | null;
  readonly mealsLogged: number;
  readonly proteinGrams: number | null;
  /** Meals without a protein value; above zero, `proteinGrams` is an undercount. */
  readonly unknownProteinMeals: number;
  readonly budgetKcal: number | null;
  readonly leftKcal: number | null;
  readonly steps: number | null;
  readonly sleepHours: number | null;
  readonly weightKg: number | null;
  readonly bodyFatPercent: number | null;
  readonly fatMassKg: number | null;
  readonly leanBodyMassKg: number | null;
  readonly muscleMassKg: number | null;
  /** Body figures recorded that day but left out as implausible next to neighbouring readings; their fields are null. */
  readonly excludedReadings: readonly ('weightKg' | 'bodyFatPercent' | 'leanBodyMassKg' | 'muscleMassKg')[];
}
export interface HealthProgressStat {
  /** Always null for body measurements. */
  readonly total: number | null;
  /** Over recorded days only. */
  readonly average: number | null;
  readonly recordedDays: number;
}
export interface HealthProgressSummary {
  readonly current: HealthProgressStat;
  readonly previous: HealthProgressStat;
  /** Null when a period has no data, or when body averages differ too much to be the same baseline. */
  readonly averageChange: number | null;
}
/** Calorie totals over days that have logged meals and a known budget. */
export interface HealthProgressLoggedBudget {
  readonly days: number;
  /** The days all three totals are summed over. */
  readonly dates: readonly string[];
  readonly budgetKcal: number | null;
  readonly eatenKcal: number | null;
  readonly leftKcal: number | null;
}
/** Burned totals over days that have both actual resting and active energy. */
export interface HealthProgressEnergyBurned {
  readonly days: number;
  /** The days all three totals are summed over. */
  readonly dates: readonly string[];
  readonly restingKcal: number | null;
  readonly activeKcal: number | null;
  readonly totalKcal: number | null;
}
/** Today's actual burn so far. Separate from the food allowance, which uses the full-day resting target. */
export interface HealthProgressTodayBurn {
  readonly restingKcal: number | null;
  readonly activeKcal: number | null;
  /** Null unless both parts are known. */
  readonly totalKcal: number | null;
  readonly restingAsOf: string | null;
  readonly activeAsOf: string | null;
}
/** The same figures as `GET /health/nutrition-budget`. */
export interface HealthProgressTodayBudget {
  readonly kcal: {
    readonly state: 'ready' | 'unknown';
    readonly reasons: readonly string[];
    readonly restingKcal: number | null;
    readonly deficitKcal: number | null;
    readonly activeKcal: number | null;
    readonly allowanceKcal: number | null;
    readonly eatenKcal: number | null;
    readonly remainingKcal: number | null;
  };
  readonly protein: {
    readonly state: 'ready' | 'partial' | 'unknown';
    readonly reasons: readonly string[];
    readonly targetGrams: number | null;
    readonly eatenKnownGrams: number | null;
    readonly unknownProteinMeals: number;
    readonly remainingGrams: number | null;
  };
}
export interface HealthProgressTargets {
  readonly restingKcal: number | null;
  readonly deficitKcal: number | null;
  readonly proteinGrams: number | null;
  readonly steps: number | null;
  readonly sleepHours: number | null;
  readonly gymSessionsPerWeek: number | null;
  readonly runsPerWeek: number | null;
}
export interface HealthProgressLift {
  readonly exerciseName: string;
  readonly weightKg: number;
  readonly reps: number;
  readonly sets: number;
}
export interface HealthProgressSession {
  readonly id: string;
  readonly date: string;
  readonly startedAt: string | null;
  readonly name: string;
  readonly category: 'gym' | 'run' | 'other';
  readonly source: 'apple_health' | 'jarvis' | 'both';
  readonly appleWorkoutId: string | null;
  readonly jarvisWorkoutId: string | null;
  readonly durationMinutes: number | null;
  /** Already part of the day's active energy; never add it again. */
  readonly activeKcal: number | null;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly lifts: readonly HealthProgressLift[];
  /** Synced under a generic label such as "gym", so Traditional Strength Training cannot be confirmed; never a gym session. */
  readonly strengthTypeUnverified?: true;
}
export interface HealthProgressTrainingCounts {
  readonly gymSessions: number;
  readonly runs: number;
  readonly otherSessions: number;
  readonly workoutKcal: number | null;
}
/** Muscles logged on one local training day, with that day's Traditional Strength Training workouts, if any. */
export interface HealthProgressMuscleDay {
  readonly date: string;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly appleWorkoutIds: readonly string[];
}
export interface HealthProgressTraining extends HealthProgressTrainingCounts {
  readonly sessions: readonly HealthProgressSession[];
  /** `sessions` is the number of distinct local training days, with or without a workout. */
  readonly muscleGroups: readonly { readonly group: WorkoutMuscleGroup; readonly sessions: number }[];
  readonly muscleDays: readonly HealthProgressMuscleDay[];
  /** Lifts not on any session shown here, including every lift saved with a muscle log. */
  readonly unlinkedLifts: readonly (HealthProgressLift & { readonly date: string })[];
}
export interface HealthProgressStrength {
  readonly exerciseKey: string;
  readonly exerciseName: string;
  readonly reps: number;
  /** Heaviest set at the same reps in the previous period, if any. */
  readonly previousKg: number | null;
  readonly currentKg: number;
  readonly changeKg: number | null;
}
export interface HealthProgress {
  readonly period: HealthProgressPeriod;
  /** `week` and `month` are calendar periods; `7d` and `30d` are rolling. */
  readonly periodKind: 'day' | 'calendar' | 'rolling';
  readonly date: string;
  readonly today: string;
  readonly timeZone: 'Europe/Copenhagen';
  readonly asOf: string;
  /** Past days' budgets use today's nutrition targets, not the ones in force then. */
  readonly targetsBasis: 'current';
  readonly current: HealthProgressRange;
  readonly previous: HealthProgressRange;
  readonly days: readonly HealthProgressDay[];
  readonly previousDays: readonly HealthProgressDay[];
  readonly summaries: Readonly<Record<HealthProgressMetric, HealthProgressSummary>>;
  readonly loggedDayBudget: { readonly current: HealthProgressLoggedBudget; readonly previous: HealthProgressLoggedBudget };
  readonly energyBurned: { readonly current: HealthProgressEnergyBurned; readonly previous: HealthProgressEnergyBurned };
  readonly todayBudget: HealthProgressTodayBudget;
  readonly todayBurn: HealthProgressTodayBurn;
  readonly targets: HealthProgressTargets;
  readonly training: { readonly current: HealthProgressTraining; readonly previous: HealthProgressTrainingCounts };
  readonly strength: readonly HealthProgressStrength[];
}
export type HealthWeeklyFactKey =
  | 'fatMass' | 'leanBodyMass' | 'muscleMass' | 'weight' | 'activeKcal' | 'protein'
  | 'steps' | 'sleep' | 'gymSessions' | 'runs' | 'strength';
export interface HealthWeeklyFact {
  readonly key: HealthWeeklyFactKey;
  /** Ready-made en-US line; use the fields below to write it in another language. */
  readonly text: string;
  readonly unit: 'kg' | 'kcal' | 'g' | 'steps' | 'h' | 'sessions' | 'lifts';
  /** Daily or per-measurement average, or a session count. Null for strength. */
  readonly current: number | null;
  readonly previous: number | null;
  readonly change: number | null;
  /** Days with data behind `current` and `previous`; null for session counts and strength, whose coverage is unknown. */
  readonly currentDays: number | null;
  readonly previousDays: number | null;
  /** `no_previous` is missing data, not `unchanged`; `mixed` is only for lifts. */
  readonly comparison: 'up' | 'down' | 'unchanged' | 'mixed' | 'no_previous' | 'not_comparable';
  /** Only on the strength fact: exercises compared at the same reps. */
  readonly lifts?: { readonly heavier: number; readonly unchanged: number; readonly lighter: number };
}
/** `GET /health/progress/weekly`: the last 7 completed days against the 7 before. */
export interface HealthWeeklyAssessment {
  readonly current: HealthProgressRange;
  readonly previous: HealthProgressRange;
  readonly facts: readonly HealthWeeklyFact[];
  /** Keys with no data in the current week. */
  readonly missing: readonly HealthWeeklyFactKey[];
}
export interface GymNoteImportDryRunResult {
  readonly mode: 'dry-run';
  readonly notesRead: number;
  readonly workoutsToCreate: number;
  readonly workoutsWithoutMuscleGroups: number;
  readonly liftsToCreate: number;
  readonly unparsedLines: number;
  readonly duplicatesSkipped: number;
}
export interface GymNoteImportApplyResult {
  readonly mode: 'apply';
  readonly notesRead: number;
  readonly workoutsCreated: number;
  readonly liftsCreated: number;
  readonly unparsedLines: number;
  readonly duplicatesSkipped: number;
}
export type GymNoteImportResult = GymNoteImportDryRunResult | GymNoteImportApplyResult;
export const healthQuerySources: Readonly<{
  metrics: 'daily.health.metrics'; sleep: 'daily.health.sleep'; workouts: 'daily.health.workouts';
  workout: 'daily.health.workout'; heartRate: 'daily.health.heart-rate';
  meals: 'daily.nutrition.meals'; favorites: 'daily.nutrition.favorites';
  plans: 'daily.nutrition.plans'; sync: 'daily.sync';
  briefs: 'daily.briefs.history'; brief: 'daily.briefs.detail';
  metricCatalog: 'daily.health.metric-catalog'; days: 'daily.nutrition.days';
  trainingTargets: 'daily.health.training-targets';
  lifts: 'daily.health.lifts';
}>;
export type HealthSourceId = typeof healthQuerySources[keyof typeof healthQuerySources];
export const healthQuerySourcesV1: readonly Exclude<HealthSourceId, 'daily.briefs.history' | 'daily.briefs.detail' | 'daily.health.metric-catalog' | 'daily.nutrition.days' | 'daily.health.training-targets' | 'daily.health.lifts'>[];
export const healthQuerySourcesV2: readonly Exclude<HealthSourceId, 'daily.health.metric-catalog' | 'daily.nutrition.days' | 'daily.health.training-targets' | 'daily.health.lifts'>[];
export const healthQuerySourcesV3: readonly Exclude<HealthSourceId, 'daily.attention' | 'daily.calendar' | 'daily.health.training-targets' | 'daily.health.lifts'>[];
export const healthQuerySourcesV5: readonly Exclude<HealthSourceId, 'daily.health.lifts'>[];
export const healthQuerySourcesV6: readonly HealthSourceId[];
export const healthQuerySourcesV6WithoutTrainingTargets: readonly Exclude<HealthSourceId, 'daily.health.training-targets'>[];
export const healthCapabilitiesVersion: 6;
export const healthCapabilitiesAccept: 'application/json;version=6, application/json;version=5, application/json;version=4, application/json;version=3, application/json;version=2, application/json';
export type HealthCursor = { date: string; key: string } | { key: string } | { date: string } | { minute: string; metric: string } | { createdAt: string; id: string } | { id: string } | { startedAt: string; id: string } | { performedAt: string; id: string };
export type HealthQuery =
  | { source: 'daily.health.metrics'; startDate: string; endDate: string; metric?: string; limit?: number; cursor?: { date: string; key: string } }
  | { source: 'daily.health.metric-catalog'; startDate: string; endDate: string; limit?: number; cursor?: { key: string } }
  | { source: 'daily.health.sleep' | 'daily.health.workouts'; startDate: string; endDate: string; limit?: number; cursor?: { date: string; key: string } }
  | { source: 'daily.health.heart-rate'; workoutId: string; metric?: string; limit?: number; cursor?: { minute: string; metric: string } }
  | { source: 'daily.health.workout'; workoutId: string }
  | { source: 'daily.nutrition.meals'; startDate: string; endDate: string; limit?: number; cursor?: { createdAt: string; id: string } }
  | { source: 'daily.nutrition.days'; startDate: string; endDate: string; limit?: number; cursor?: { date: string } }
  // Separate discriminants preserve narrowing after collection sources are excluded.
  | { source: 'daily.nutrition.favorites'; limit?: number; cursor?: { id: string } }
  | { source: 'daily.nutrition.plans'; limit?: number; cursor?: { id: string } }
  | { source: 'daily.briefs.history'; limit?: number; cursor?: { startedAt: string; id: string } }
  | { source: 'daily.briefs.detail'; briefId: string }
  | { source: 'daily.health.training-targets' }
  | { source: 'daily.health.lifts'; limit?: number; cursor?: { performedAt: string; id: string }; lastPerExercise?: boolean }
  | { source: 'daily.sync' };
export type HealthJson = null | boolean | number | string | HealthJson[] | { [key: string]: HealthJson };
export interface HealthQueryResult {
  source: HealthSourceId;
  period: { startDate: string; endDate: string; timeZone: 'Europe/Copenhagen' } | null;
  items: Record<string, HealthJson>[];
  status: 'available' | 'empty' | 'partial';
  units: Readonly<Record<string, string>>;
  provenance: {
    store: 'daily-sql'; detail: 'retained-record'; calculations: 'existing-read-model' | 'derived-from-retained-meals';
    consistency: 'independent-committed-reads';
  };
  freshness: {
    observedAt: string; sourceProcessedCommittedAt: string | null;
    latestReturnedRecordUpdatedAt: string | null; staleness: 'unknown';
  };
  coverage: { returned: number; hasMore: boolean; next: HealthCursor | null; sourceCompleteness: 'unknown'; detailMetricsTruncated?: boolean };
  /** Content fingerprint of this exact committed-read result, not a global ordering/replay token. */
  revision: string;
}
export const healthQuerySchema: Readonly<Record<string, unknown>>;
export function isHealthQuery(value: unknown): value is HealthQuery;

export const generatedViewVersion: 1;
export const modelRoles: readonly ['chat', 'vision', 'image', 'voice', 'embedding', 'codex', 'copilot'];
export type ModelRole = typeof modelRoles[number];
export const reasoningEfforts: readonly ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
export type ReasoningEffort = typeof reasoningEfforts[number];
export const modelCapabilities: readonly ['chat', 'responses', 'realtime', 'embeddings', 'image'];
export type ModelCapability = typeof modelCapabilities[number];
export const clipboardTextMaxBytes: 20480;
export interface ClipboardReadResult {
  text: string;
}
export interface ClipboardWriteResult {
  written: true;
}
export function isClipboardText(value: unknown): value is string;
export function isClipboardReadResult(value: unknown): value is ClipboardReadResult;
export function isClipboardWriteResult(value: unknown): value is ClipboardWriteResult;
export const researchDepths: readonly ['quick', 'standard', 'deep'];
export type ResearchDepth = typeof researchDepths[number];
export interface ResearchSettings {
  depth: ResearchDepth;
  maxSources: number;
  timeoutSeconds: number;
}
export interface MemorySettings {
  similarityThreshold: number;
  searchTopK: number;
  graphTextSimilarityThreshold: number;
  automaticCapture: boolean;
  /** Omitted by previously installed clients. The server defaults this opt-in to false. */
  captureHealthAndFinance?: boolean;
}
export const memorySettingsBounds: Readonly<{
  similarityThreshold: Readonly<{ minimum: 0; maximum: 1 }>;
  searchTopK: Readonly<{ minimum: 1; maximum: 8 }>;
  graphTextSimilarityThreshold: Readonly<{ minimum: 0; maximum: 1 }>;
}>;
export const memorySettingsSchema: Readonly<{
  type: 'object';
  minProperties: 1;
  additionalProperties: false;
  properties: Readonly<Record<keyof MemorySettings, Readonly<Record<string, unknown>>>>;
}>;
export interface CalendarSettings {
  workMirrorEmail: string;
  workMirrorPrivate: boolean;
  /** Jarvis sends the alert before a calendar event itself (#2413). Off by default, so the phone's calendar app does not alert twice. */
  eventAlerts: boolean;
}
export const calendarSettingsSchema: Readonly<{
  type: 'object';
  minProperties: 1;
  additionalProperties: false;
  properties: Readonly<Record<keyof CalendarSettings, Readonly<Record<string, unknown>>>>;
}>;
export interface HomeLocationSettings {
  city: string;
  latitude: number | null;
  longitude: number | null;
  observedAt: string | null;
  permission: 'unknown' | 'not_determined' | 'granted' | 'denied' | 'restricted';
}
export const homeLocationSettingsSchema: Readonly<{
  type: 'object';
  minProperties: 1;
  additionalProperties: false;
  properties: Readonly<Record<keyof HomeLocationSettings, Readonly<Record<string, unknown>>>>;
}>;
export const researchSettingsBounds: Readonly<{
  maxSources: Readonly<{ minimum: 1; maximum: 50 }>;
  timeoutSeconds: Readonly<{ minimum: 1; maximum: 320 }>;
}>;
export interface TimeoutSettings {
  toolTimeoutSeconds: number;
  longToolTimeoutSeconds: number;
  backendHttpTimeoutSeconds: number;
}
export interface Routine {
  readonly id: string;
  readonly name?: string;
  readonly kind: 'pc' | 'browser';
  readonly key: string;
  readonly goal: string;
  readonly steps: readonly {
    readonly operation: 'click' | 'type' | 'type_focused' | 'keys' | 'select' | 'scroll_up' | 'scroll_down' | 'wait' | 'done';
    readonly target?: { readonly role: string; readonly name: string };
    readonly valueSlot?: number;
    readonly keys?: readonly string[];
  }[];
}
export const routineNameMaxLength: 80;
export const routineNameSchema: Readonly<Record<string, unknown>>;
export const routineUpdateSchema: Readonly<Record<string, unknown>>;
export const timeoutSettingsBounds: Readonly<{
  toolTimeoutSeconds: Readonly<{ minimum: 1; maximum: 120 }>;
  longToolTimeoutSeconds: Readonly<{ minimum: 30; maximum: 320 }>;
  backendHttpTimeoutSeconds: Readonly<{ minimum: 1; maximum: 60 }>;
}>;
export const timeoutSettingsSchema: Readonly<{
  type: 'object';
  minProperties: 1;
  additionalProperties: false;
  properties: Readonly<Record<keyof TimeoutSettings, Readonly<Record<string, unknown>>>>;
}>;
export interface ModelDeployment {
  name: string;
  model: string;
  version: string;
  sku: string;
  capacity: number;
  capabilities: ModelCapability[];
  reasoningEfforts: ReasoningEffort[];
}
export interface CodexModelOption {
  id: string;
  name?: string;
  defaultReasoningEffort?: string;
  reasoningEfforts: string[];
}
export interface CodexModelCatalogue {
  source: 'runner';
  codexCliVersion: string;
  codexAcpVersion?: string;
  generatedAt?: string;
  publishedAt?: string;
  runnerDigest?: string;
  models: CodexModelOption[];
}
export function isCodexModelId(value: unknown): value is string;
export function isCodexReasoningEffort(value: unknown): value is string;
export function isCodexModelCatalogue(value: unknown): value is CodexModelCatalogue;
export interface ModelCatalogue {
  source: 'arm' | 'fallback';
  deployments: ModelDeployment[];
  reason?: string;
  codex?: CodexModelCatalogue;
  codexReason?: string;
  codexReasonCode?: CodexSourceUnavailableReason;
}
export type CodexSourceUnavailableReason = 'not_configured' | 'not_published' | 'invalid' | 'oversized' | 'unavailable';
export interface CodexModelSourceStatus {
  status: 'unavailable';
  reason: CodexSourceUnavailableReason;
}
export function isModelCatalogue(value: unknown): value is ModelCatalogue;
export interface PiSettings {
  model: string;
  reasoningEffort: string;
  version: string;
  models: string[];
  reasoningEffortsByModel: Record<string, string[]>;
}
export interface PiSettingsUpdate {
  model: string;
  reasoningEffort: string;
  expectedVersion: string;
}
export const piSettingsUpdateSchema: Readonly<Record<string, unknown>>;
export function isPiSettings(value: unknown): value is PiSettings;
export function isPiSettingsUpdate(value: unknown): value is PiSettingsUpdate;
export interface PiBackgroundHealth {
  status: 'ok' | 'degraded' | 'unknown' | 'inactive';
  reason?: 'no_model' | 'model_not_priced' | 'failures';
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
}
export type PiBackgroundSettings =
  | { readonly available: false }
  | {
    readonly available: true;
    model: string | null;
    reasoningEffort: string | null;
    version: string;
    models: string[];
    reasoningEffortsByModel: Record<string, string[]>;
    health: PiBackgroundHealth;
  };
export function isPiBackgroundSettings(value: unknown): value is PiBackgroundSettings;
export const generatedViewRenderers: readonly [
  'table', 'list', 'detail', 'text', 'timeline', 'chart', 'task-card', 'status', 'image', 'html-app',
  'knowledge-graph', 'code', 'map', 'calendar-schedule',
];
export const htmlArtifactByteLimit: 524288;
export const generatedViewActionTypes: readonly ['open-route', 'open-link', 'call-tool', 'window'];

export type GeneratedViewRenderer = typeof generatedViewRenderers[number];
export type GeneratedViewActionType = typeof generatedViewActionTypes[number];

export interface GeneratedViewPage {
  limit: number;
  offset: number;
  total?: number;
  nextOffset: number | null;
}

export interface GeneratedViewSource {
  id: 'now' | 'factory.tasks' | 'factory.projects' | 'usage' | 'image_generation' | 'html_generation' | 'research' | 'knowledge_graph';
  status: 'running' | 'complete' | 'partial' | 'unavailable';
  updatedAt?: string;
  reason?: string;
  page?: GeneratedViewPage;
}

export type GeneratedViewAction =
  | { type: 'open-route'; route: string }
  | { type: 'open-link'; url: string; label: string }
  | { type: 'call-tool'; tool: string }
  | GeneratedViewWindowAction;

export type GeneratedViewWindowAction =
  | {
    type: 'window';
    operation: 'focus' | 'minimise' | 'restore' | 'close';
    windowId: string;
  }
  | {
    type: 'window';
    operation: 'move';
    windowId: string;
    x: number;
    y: number;
  }
  | {
    type: 'window';
    operation: 'resize';
    windowId: string;
    width: number;
    height: number;
    x?: number;
    y?: number;
  };

export interface GeneratedViewListItem {
  title: string;
  description?: string;
  details?: { label: string; value: string }[];
  action?: Extract<GeneratedViewAction, { type: 'open-route' | 'open-link' }>;
}

export interface GeneratedViewListData {
  items: GeneratedViewListItem[];
}

export interface GeneratedKnowledgeGraphData {
  query: string;
  highlight: string[];
}

export interface VaultNoteListItem {
  path: string;
  title: string;
  /** First path segment, or an empty string for a root note. */
  folder: string;
  /** Full parent directory path, or an empty string for a root note. */
  directory: string;
  updatedAt: string;
}

export interface VaultKnowledgeGraphNode extends VaultNoteListItem {
  id: string;
  degree: number;
}

export interface VaultDirectoryTree {
  directories: string[];
  rootNoteCount: number;
  truncated: boolean;
  updatedAt: string;
}

export interface GeneratedCodeData {
  repo: string;
  path: string;
  ref?: string;
  language?: string;
  content: string;
  startLine?: number;
  /** Absolute, inclusive line ranges within the displayed content. */
  highlight?: { from: number; to: number }[];
  query?: string;
}

interface GeneratedViewBase {
  version: 1;
  title: string;
  source: GeneratedViewSource;
  actions?: GeneratedViewAction[];
}

export interface AppleMapsSearch {
  query: string; origin?: string; searchOnly?: boolean; nearest?: boolean; mode?: 'driving' | 'walking'; arriveBy?: string; bufferMinutes?: number;
  nearby?: 'name' | 'category';
}
export type AppleMapsQuery = AppleMapsSearch | { lookupId: string; ordinal: number };
export interface AppleMapsViewData { lookupId: string; request?: AppleMapsSearch }
export const appleMapsQuerySchema: Readonly<Record<string, unknown>>;
export const appleMapsViewSchema: Readonly<Record<string, unknown>>;
export function isAppleMapsQuery(value: unknown): value is AppleMapsQuery;
export function isAppleMapsView(value: unknown): value is AppleMapsViewData;

export type GeneratedView =
  | (GeneratedViewBase & { renderer: 'map'; data: AppleMapsViewData })
  | (GeneratedViewBase & { renderer: 'calendar-schedule'; data: NativeResultScheduleData & { viewId: string } })
  | (GeneratedViewBase & {
    renderer: 'table';
    data: { columns: string[]; rows: (string | number | boolean | null)[][] };
  })
  | (GeneratedViewBase & { renderer: 'list'; data: GeneratedViewListData })
  | (GeneratedViewBase & { renderer: 'detail'; data: { fields: { label: string; value: string }[] } })
  | (GeneratedViewBase & { renderer: 'text'; data: { format: 'plain' | 'markdown'; content: string } })
  | (GeneratedViewBase & { renderer: 'code'; data: GeneratedCodeData })
  | (GeneratedViewBase & {
    renderer: 'timeline';
    data: { events: (({ at: string; label?: string } | { at?: string; label: string }) &
      { title: string; description?: string })[] };
  })
  | (GeneratedViewBase & {
    renderer: 'chart';
    data: {
      kind: 'line' | 'bar' | 'area';
      series: { name: string; points: { x: number | string; y: number }[] }[];
    };
  })
  | (GeneratedViewBase & {
    renderer: 'task-card';
    data: { id: string; title: string; state: string; summary?: string };
  })
  | (GeneratedViewBase & {
    renderer: 'status';
    data: { label: string; value?: string; state: 'ok' | 'warning' | 'error' | 'unknown' };
  })
  | (GeneratedViewBase & { renderer: 'image'; data: { images: { url: string; alt: string }[] } })
  | (GeneratedViewBase & { renderer: 'html-app'; data: { artifactId: string } })
  | (GeneratedViewBase & { renderer: 'knowledge-graph'; data: GeneratedKnowledgeGraphData });

export interface HtmlArtifactSource {
  title: string;
  url: string;
}

export interface HtmlArtifact {
  id: string;
  kind: 'html';
  title: string;
  html: string;
  sources: HtmlArtifactSource[];
  createdAt: string;
  pinned: boolean;
  /** Revision this read returned (a positive integer); absent from servers that predate versioned reads. */
  version?: number;
}

export type WorkspaceItemKind = 'research' | 'html_app' | 'image' | 'knowledge_graph';
export interface WorkspaceItem {
  id: `${WorkspaceItemKind}:${string}`;
  title: string;
  kind: WorkspaceItemKind;
  createdAt: string;
  promptSummary: string;
  pinned: boolean;
}
export interface WorkspaceItemsSearch {
  q?: string;
  kind?: WorkspaceItemKind;
  before?: string;
}
export interface WorkspaceItemsSearchResponse { items: WorkspaceItem[] }
export interface WorkspaceItemPatch { title?: string; pinned?: boolean }
export type FolioKind = WorkspaceItemKind;
export type FolioItem = WorkspaceItem;
export type FolioSearch = WorkspaceItemsSearch;
export type FolioSearchResponse = WorkspaceItemsSearchResponse;
export type FolioPatch = WorkspaceItemPatch;

export interface HtmlArtifactFrame {
  widthPx: number;
  heightPx: number;
  device: 'desktop' | 'phone';
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  density: 'compact' | 'comfortable' | 'spacious';
  designTokens: Record<string, string>;
  fonts: { body: string; heading: string; mono: string };
  layout: 'tiled' | 'layered';
  pinned: boolean;
}

export type WorkspaceWindowRegion = 'left' | 'right' | 'top' | 'bottom' | 'centre' | 'full';
export type WorkspaceWindowState = 'open' | 'minimised';
export type WorkspaceWindowPlacement = 'auto' | 'region' | 'manual';
export type WorkspaceArrangeLayout = 'auto' | 'side-by-side' | 'grid' | 'cascade';

export interface WorkspaceSnapshotWindow {
  viewId: string;
  title: string;
  state?: WorkspaceWindowState;
  placement?: WorkspaceWindowPlacement;
  region?: WorkspaceWindowRegion;
  pinned?: boolean;
  front?: boolean;
  /** Untrusted page-reported text, at most 8 KiB UTF-8. */
  content?: string;
  /** Untrusted selected text, at most 2 KiB UTF-8. */
  selection?: string;
}

export type WorkspaceDeviceKind = 'desktop' | 'phone' | 'tablet';
export type WorkspaceCommandTarget = 'active' | 'desktop' | 'phone' | 'all';
export interface WorkspaceDevice {
  preciseLocation?: true;
  messageDraft?: true;
  messageDraftRevision?: string;
  appleMaps?: true;
  appleMapsNearby?: true;
  appleMapsNearest?: true;
  kind: WorkspaceDeviceKind;
  label?: string;
}
export const workspaceDeviceKinds: readonly WorkspaceDeviceKind[];
export const workspaceCommandTargets: readonly WorkspaceCommandTarget[];

export type WorkspaceControlV1Action = 'open' | 'select' | 'resume';
export type WorkspaceControlExtendedAction =
  | 'activate' | 'enable' | 'disable' | 'append' | 'replace' | 'save' | 'grow' | 'shrink' | 'move-before' | 'move-after';
export type WorkspaceControlAction = WorkspaceControlV1Action | WorkspaceControlExtendedAction;
export const workspaceControlV1Actions: readonly WorkspaceControlV1Action[];
export const workspaceControlExtendedActions: readonly WorkspaceControlExtendedAction[];
export const workspaceControlActions: readonly WorkspaceControlAction[];

export type WorkspaceShowDataTopic = 'steps' | 'sleep' | 'training' | 'tasks' | 'calendar' | 'usage' | 'note';
export type WorkspaceShowDataPeriod = 'today' | 'tomorrow' | 'last_month' | 'week' | 'month';
export type WorkspaceShowDataStepsPeriod = 'today' | 'week' | 'month';
export type WorkspaceShowDataTrendPeriod = 'week' | 'month' | 'last_month';
export type WorkspaceShowDataTaskPeriod = 'today' | 'tomorrow';
export type WorkspaceShowDataCalendarPeriod = WorkspaceShowDataPeriod;
export type WorkspaceShowDataCalendarFreePeriod = 'today' | 'tomorrow';
export type WorkspaceShowDataScope = 'work' | 'personal' | 'all';
export type WorkspaceShowDataFilter = 'overdue' | 'free';
export const workspaceShowDataTopics: readonly WorkspaceShowDataTopic[];
export const workspaceShowDataPeriods: readonly WorkspaceShowDataPeriod[];
export const workspaceShowDataStepsPeriods: readonly WorkspaceShowDataStepsPeriod[];
export const workspaceShowDataTrendPeriods: readonly WorkspaceShowDataTrendPeriod[];
export const workspaceShowDataTaskPeriods: readonly WorkspaceShowDataTaskPeriod[];
export const workspaceShowDataCalendarPeriods: readonly WorkspaceShowDataCalendarPeriod[];
export const workspaceShowDataCalendarFreePeriods: readonly WorkspaceShowDataCalendarFreePeriod[];
export const workspaceShowDataTopicPeriods: Readonly<{
  steps: readonly WorkspaceShowDataStepsPeriod[];
  sleep: readonly WorkspaceShowDataTrendPeriod[];
  training: readonly WorkspaceShowDataTrendPeriod[];
  tasks: readonly WorkspaceShowDataTaskPeriod[];
  calendar: readonly WorkspaceShowDataCalendarPeriod[];
  usage: readonly WorkspaceShowDataTrendPeriod[];
}>;
export const workspaceShowDataScopes: readonly WorkspaceShowDataScope[];
export const workspaceShowDataFilters: readonly WorkspaceShowDataFilter[];

export interface WorkspaceCalendarAvailabilitySlot {
  /** Canonical UTC ISO 8601 timestamp with milliseconds and Z suffix. */
  start: string;
  /** Canonical UTC ISO 8601 timestamp with milliseconds and Z suffix. */
  end: string;
}

/** Server-populated verified personal-calendar free availability for one owner-local day (#2563). */
export interface WorkspaceCalendarAvailability {
  /** Valid IANA time zone identifier for the owner-local day. */
  timeZone: string;
  /** Canonical UTC ISO 8601 timestamp with milliseconds and Z marking local day start. */
  start: string;
  /** Canonical UTC ISO 8601 timestamp with milliseconds and Z marking next local day start (DST aware). */
  end: string;
  /** Integer minimum free-slot duration in minutes (15..480). */
  minimumMinutes: number;
  /** Sorted, disjoint, in-range slots each >= minimumMinutes (at most 100; [] means verified none). */
  slots: readonly WorkspaceCalendarAvailabilitySlot[];
}

export function isWorkspaceNotePath(value: unknown): value is string;
export function isWorkspaceControlText(value: unknown): value is string;
export function isWorkspaceCalendarAvailability(value: unknown): value is WorkspaceCalendarAvailability;

export type WorkspaceControlShowDataCapability =
  | { topic: 'steps'; periods?: readonly WorkspaceShowDataStepsPeriod[] }
  | { topic: 'sleep' | 'usage'; periods?: readonly WorkspaceShowDataTrendPeriod[] }
  | { topic: 'training'; periods?: readonly WorkspaceShowDataTrendPeriod[]; muscle?: true }
  | { topic: 'tasks'; periods?: readonly WorkspaceShowDataTaskPeriod[]; scopes?: readonly WorkspaceShowDataScope[]; filters?: readonly ['overdue'] }
  | { topic: 'calendar'; periods?: readonly WorkspaceShowDataCalendarPeriod[]; filters?: readonly ['free'] }
  | { topic: 'note' };

export interface WorkspaceControlEntry {
  /** Opaque per-client reference, valid only for the revision it was sent with. */
  ref: string;
  /** Compact user-facing label; never a note body, hidden field or history. */
  label: string;
  actions: readonly WorkspaceControlAction[];
  /** Required on v2 toggle entries (which offer both `enable` and `disable`); forbidden otherwise. */
  checked?: boolean;
}
/** What the focused Windows surface offers for context-aware control (#2553, #2563). Ephemeral: never logged or stored. */
export interface WorkspaceControlContext {
  /** Omitted on v1; `2` when the backend advertised `windowsControlVersion: 2`. */
  version?: 2;
  revision: string;
  /** The focused Windows surface by its own name, such as tasks, notes or chat. */
  surface: string;
  /** Visible targets in display order (at most 40). */
  targets: readonly WorkspaceControlEntry[];
  /** Recent items, most recent first (at most 10). */
  recent: readonly WorkspaceControlEntry[];
  /** Optional v2 bounded show-data capabilities (at most 7 unique topics). Omitted means no show-data. */
  showData?: readonly WorkspaceControlShowDataCapability[];
}
export const workspaceControlContextSchema: Readonly<Record<string, unknown>>;
export function isWorkspaceControlContext(value: unknown): value is WorkspaceControlContext;

export interface WorkspaceSnapshot {
  windows: readonly WorkspaceSnapshotWindow[];
  /** The kind of device this tab runs on; older pages omit it. */
  device?: WorkspaceDevice;
  contextPanelOpen: boolean;
  frame?: HtmlArtifactFrame;
  view?: WorkspaceView;
  /** Optional; older clients and other surfaces omit it. */
  controlContext?: WorkspaceControlContext;
}

export interface WorkspacePin {
  viewId: string;
  view: GeneratedView;
  pinnedAt: string;
}
export interface WorkspacePinsResponse {
  pins: WorkspacePin[];
}
export const workspaceViewIdSchema: Readonly<Record<string, unknown>>;
export const workspacePinSchema: Readonly<Record<string, unknown>>;
export const workspacePinPutSchema: Readonly<Record<string, unknown>>;

export type VoiceSettingsScope = 'shared' | 'windows' | 'iphone';
export type VoiceSupportedVoice =
  | 'cedar' | 'marin' | 'alloy' | 'ash' | 'ballad' | 'coral' | 'echo' | 'sage' | 'shimmer' | 'verse';
export type VoiceTurnDetectionEagerness = 'auto' | 'low' | 'medium' | 'high';
export type VoiceNoiseReduction = 'near_field' | 'far_field' | 'off';

export interface VoiceSpeedOptions {
  readonly min: number;
  readonly max: number;
  readonly step: number;
}

export interface VoiceSettingsOptions {
  readonly voices: readonly VoiceSupportedVoice[];
  readonly turnDetectionEagerness: readonly VoiceTurnDetectionEagerness[];
  readonly noiseReduction: readonly VoiceNoiseReduction[];
  readonly speed: VoiceSpeedOptions | null;
  readonly interruptResponse: boolean;
}

export interface VoiceSettingsResponse {
  readonly revision: string;
  readonly scope: VoiceSettingsScope;
  readonly voice: VoiceSupportedVoice;
  readonly turnDetectionEagerness: VoiceTurnDetectionEagerness;
  readonly startupGreetingEnabled: boolean;
  readonly noiseReduction: VoiceNoiseReduction;
  readonly interruptResponse: boolean;
  readonly speed: number;
  readonly options: VoiceSettingsOptions;
  readonly appliesTo: 'next_session';
}

export interface VoiceSettingsPatch {
  readonly expectedRevision: string;
  readonly scope?: VoiceSettingsScope;
  readonly voice?: VoiceSupportedVoice | null;
  readonly turnDetectionEagerness?: VoiceTurnDetectionEagerness | null;
  readonly startupGreetingEnabled?: boolean | null;
  readonly noiseReduction?: VoiceNoiseReduction | null;
  readonly interruptResponse?: boolean | null;
  readonly speed?: number | null;
}

export type VoiceEnglishStyle = 'natural' | 'british_masculine';

export interface VoiceSettingsResponseV2 extends VoiceSettingsResponse {
  readonly englishStyle: VoiceEnglishStyle;
  readonly options: VoiceSettingsOptions & { readonly englishStyle: readonly VoiceEnglishStyle[] };
}

export interface VoiceSettingsPatchV2 extends VoiceSettingsPatch {
  readonly englishStyle?: VoiceEnglishStyle | null;
}

/** `realtime` is GPT-Realtime 2.1 on `/voice`; `live` is GPT-Live 1.2 on `/voice/live`. */
export type VoiceModel = 'realtime' | 'live';

export interface VoiceModelOption {
  readonly id: VoiceModel;
  readonly available: boolean;
}

/** A shared preference that Windows and iPhone currently read differently. Live preferences are always one profile. */
export type VoiceUnsharedSetting =
  'voice' | 'speed' | 'turnDetectionEagerness' | 'startupGreetingEnabled' | 'interruptResponse';

/**
 * `?scope=windows|iphone&version=3`: `englishStyle` and `options.englishStyle` appear for `windows` only.
 * `voiceModel` is one choice for both devices; `voiceModelShared` is false only while earlier separate choices differ,
 * and is absent from servers that still keep one choice per device.
 */
export interface VoiceSettingsResponseV3 extends VoiceSettingsResponse {
  readonly scope: 'windows' | 'iphone';
  readonly voiceModel: VoiceModel;
  readonly voiceModelShared?: boolean;
  /** Absent when nothing differs. A `PATCH` that names one, even with the value shown, saves it for both devices. */
  readonly unsharedSettings?: readonly VoiceUnsharedSetting[];
  readonly englishStyle?: VoiceEnglishStyle;
  readonly options: VoiceSettingsOptions & {
    readonly voiceModels: readonly VoiceModelOption[];
    readonly englishStyle?: readonly VoiceEnglishStyle[];
  };
}

export interface VoiceSettingsPatchV3 extends VoiceSettingsPatchV2 {
  readonly voiceModel?: VoiceModel | null;
}

/** `422` body of a v3 or v4 `PATCH` that asks for a model the backend reports unavailable; nothing is saved. */
export interface VoiceModelUnavailableResponse {
  readonly error: 'voice_model_unavailable';
  readonly model: VoiceModel;
  readonly message: string;
  readonly current: VoiceSettingsResponseV3 | VoiceSettingsResponseV4;
}

export type VoiceLiveReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh';
export type VoiceLiveVerbosity = 'low' | 'medium' | 'high';

export interface VoiceLiveVoiceOption {
  readonly id: string;
  readonly label: string;
  /** Language, regional influence and presentation; null when the provider publishes none. */
  readonly detail: string | null;
}

/** The GPT-Live preferences in effect for a device, independent of the Realtime fields. `null` leaves the service default. */
export interface VoiceLivePreferences {
  readonly voice: string;
  readonly startupGreetingEnabled: boolean;
  readonly reasoningEffort: VoiceLiveReasoningEffort | null;
  readonly verbosity: VoiceLiveVerbosity | null;
}

/** An empty `reasoningEfforts` or `verbosities`, or `startupGreeting: false`, means this server cannot apply that preference. */
export interface VoiceLiveOptions {
  readonly voices: readonly VoiceLiveVoiceOption[];
  readonly reasoningEfforts: readonly VoiceLiveReasoningEffort[];
  readonly verbosities: readonly VoiceLiveVerbosity[];
  readonly startupGreeting: boolean;
}

/** `?scope=windows|iphone&version=4`: the v3 body plus `live` and `options.live`. */
export interface VoiceSettingsResponseV4 extends VoiceSettingsResponseV3 {
  readonly live: VoiceLivePreferences;
  readonly options: VoiceSettingsResponseV3['options'] & { readonly live: VoiceLiveOptions };
}

export interface VoiceSettingsPatchV4 extends VoiceSettingsPatchV3 {
  /** Partial, at least one key; `null` resets that key. */
  readonly live?: { readonly [K in keyof VoiceLivePreferences]?: VoiceLivePreferences[K] | null };
}

/** `422` body of a v4 `PATCH` that asks for a Live preference this server cannot apply; nothing is saved. */
export interface VoiceSettingUnavailableResponse {
  readonly error: 'voice_setting_unavailable';
  readonly setting: 'live.reasoningEffort' | 'live.verbosity' | 'live.startupGreetingEnabled';
  readonly message: string;
  readonly current: VoiceSettingsResponseV4;
}

export const voiceSettingsScopes: readonly VoiceSettingsScope[];
export const voiceEnglishStyleOptions: readonly VoiceEnglishStyle[];
export const voiceDefaultWindowsEnglishStyle: VoiceEnglishStyle;
export const voiceModelOptions: readonly VoiceModel[];
export const voiceDefaultModel: VoiceModel;
export function isVoiceEnglishStyle(value: unknown): value is VoiceEnglishStyle;
export function isVoiceModel(value: unknown): value is VoiceModel;
export function isVoiceSettingsPatchV2(value: unknown): value is VoiceSettingsPatchV2;
export function isVoiceSettingsResponseV2(value: unknown): value is VoiceSettingsResponseV2;
export function isVoiceSettingsPatchV3(value: unknown): value is VoiceSettingsPatchV3;
export function isVoiceSettingsResponseV3(value: unknown): value is VoiceSettingsResponseV3;
export const voiceLiveVoiceOptions: readonly VoiceLiveVoiceOption[];
export const voiceLiveDefaultVoice: string;
export const voiceLiveReasoningEffortOptions: readonly VoiceLiveReasoningEffort[];
export const voiceLiveVerbosityOptions: readonly VoiceLiveVerbosity[];
export function isVoiceLiveVoice(value: unknown): value is string;
export function isVoiceLiveReasoningEffort(value: unknown): value is VoiceLiveReasoningEffort;
export function isVoiceLiveVerbosity(value: unknown): value is VoiceLiveVerbosity;
export function isVoiceSettingsPatchV4(value: unknown): value is VoiceSettingsPatchV4;
export function isVoiceSettingsResponseV4(value: unknown): value is VoiceSettingsResponseV4;
export const voiceSupportedVoices: readonly VoiceSupportedVoice[];
export const voiceTurnDetectionEagernessOptions: readonly VoiceTurnDetectionEagerness[];
export const voiceNoiseReductionOptions: readonly VoiceNoiseReduction[];
export const voiceSpeedOptions: Readonly<VoiceSpeedOptions>;
export const voiceDefaultSpeed: number;
export const voiceInterruptResponseSupported: boolean;
export const voiceSettingsRevisionPattern: RegExp;

export function isVoiceSettingsScope(value: unknown): value is VoiceSettingsScope;
export function isVoiceSupportedVoice(value: unknown): value is VoiceSupportedVoice;
export function isVoiceTurnDetectionEagerness(value: unknown): value is VoiceTurnDetectionEagerness;
export function isVoiceNoiseReduction(value: unknown): value is VoiceNoiseReduction;
export function isVoiceSettingsRevision(value: unknown): value is string;
export function normalizeVoiceSpeed(value: unknown): number | null;
export function isVoiceSpeed(value: unknown): value is number;
export function isVoiceSettingsPatch(value: unknown): value is VoiceSettingsPatch;
export function isVoiceSettingsResponse(value: unknown): value is VoiceSettingsResponse;
export const workspacePinResponseSchema: Readonly<Record<string, unknown>>;
export const workspacePinsResponseSchema: Readonly<Record<string, unknown>>;
export function isWorkspacePin(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is WorkspacePin;
export function isWorkspacePinsResponse(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is WorkspacePinsResponse;

export interface WorkspaceViewLocation {
  page: WorkspaceNavigationPage;
  section?: WorkspaceSettingsSection;
  taskId?: string;
  issueNumber?: number;
}
export interface WorkspaceView extends WorkspaceViewLocation {
  workspacesOpen?: boolean;
  /** @deprecated Use workspacesOpen; accepted for older clients. */
  folioOpen?: boolean;
  focusedViewId?: string;
  previous?: WorkspaceViewLocation;
}
export const workspaceViewSchema: Readonly<Record<string, unknown>>;
export function isWorkspaceView(value: unknown): value is WorkspaceView;
export function isWorkspaceSnapshot(value: unknown): value is WorkspaceSnapshot;

export const workspaceNavigationPages: readonly [
  'home', 'factory', 'settings', 'usage', 'notes', 'knowledge', 'workspaces', 'folio', 'status', 'daily', 'health',
];
export type WorkspaceNavigationPage = typeof workspaceNavigationPages[number];
export const workspaceSettingsSections: readonly [
  'appearance', 'jarvis', 'personality', 'voice', 'presence', 'memory',
  'coding', 'projects', 'routines', 'credentials', 'backend',
];
export type WorkspaceSettingsSection = typeof workspaceSettingsSections[number];

/** `target` is optional on every operation and addresses a device kind; the broker routes it (P9-61). */
export type WorkspaceCommand = { target?: WorkspaceCommandTarget } & (
  | { commandId: string; operation: 'current-location'; target: 'phone' }
  | ({ commandId: string; operation: 'message-draft'; target: 'phone'; messageId: string; sessionId: string; grantId?: string } &
      ({ action?: undefined; recipient: string; body: string } |
       { action: 'revise'; revision: string; recipient?: string; body?: string } |
       { action: 'approve' | 'cancel'; revision: string }))
  | (AppleMapsQuery & { commandId: string; operation: 'apple-maps'; target: 'phone'; speakResult?: boolean })
  | { commandId: string; operation: 'navigate'; page: 'settings'; section?: WorkspaceSettingsSection }
  | { commandId: string; operation: 'navigate'; page: 'factory'; taskId?: string; issueNumber?: number }
  | { commandId: string; operation: 'navigate'; page: Exclude<WorkspaceNavigationPage, 'settings' | 'factory'> }
  | { commandId: string; operation: 'voice-window'; target?: 'phone'; action: 'previous' | 'next' | 'close' }
  /** Acts on one target the snapshot's controlContext advertised: same revision, a listed ref and one of its actions. */
  | { commandId: string; operation: 'control'; revision: string; ref: string; action: WorkspaceControlV1Action }
  | { commandId: string; operation: 'control'; target?: 'desktop'; revision: string; ref: string; action: 'activate' | 'enable' | 'disable' | 'save' | 'grow' | 'shrink' }
  | { commandId: string; operation: 'control'; target?: 'desktop'; revision: string; ref: string; action: 'append'; text: string }
  | { commandId: string; operation: 'control'; target?: 'desktop'; revision: string; ref: string; action: 'replace'; match: string; text: string }
  | { commandId: string; operation: 'control'; target?: 'desktop'; revision: string; ref: string; action: 'move-before' | 'move-after'; relativeRef: string }
  /** Opens a bounded Windows data surface or note by topic (#2563). */
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'steps'; period?: WorkspaceShowDataStepsPeriod }
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'sleep' | 'usage'; period?: WorkspaceShowDataTrendPeriod }
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'training'; period?: WorkspaceShowDataTrendPeriod; muscle?: string }
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'tasks'; period?: WorkspaceShowDataTaskPeriod; scope?: WorkspaceShowDataScope; filter?: never }
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'tasks'; period?: never; scope?: WorkspaceShowDataScope; filter: 'overdue' }
  | {
    commandId: string;
    operation: 'show-data';
    target?: 'desktop';
    topic: 'calendar';
    period?: WorkspaceShowDataCalendarPeriod;
    filter?: never;
    availability?: never;
  }
  | {
    commandId: string;
    operation: 'show-data';
    target?: 'desktop';
    topic: 'calendar';
    period: WorkspaceShowDataCalendarFreePeriod;
    filter: 'free';
    availability: WorkspaceCalendarAvailability;
  }
  | { commandId: string; operation: 'show-data'; target?: 'desktop'; topic: 'note'; notePath: string }
  | { commandId: string; operation: 'conversation'; action: 'show' | 'hide' }
  | { commandId: string; operation: 'session'; action: 'voice'; value: 'end' }
  | { commandId: string; operation: 'session'; action: 'camera'; value: 'front' | 'rear' | 'off' }
  | { commandId: string; operation: 'create' | 'update'; viewId: string; view: GeneratedView }
  | { commandId: string; operation: 'show' | 'close' | 'minimise' | 'restore' | 'focus'; viewId: string }
  | { commandId: string; operation: 'move'; viewId: string; x: number; y: number }
  | { commandId: string; operation: 'resize'; viewId: string; width: number; height: number; x?: number; y?: number }
  | { commandId: string; operation: 'layout'; arrangement: 'tiled' | 'layered' }
  | { commandId: string; operation: 'place'; viewId: string; region: WorkspaceWindowRegion }
  | { commandId: string; operation: 'arrange'; layout: WorkspaceArrangeLayout; viewIds?: string[] }
  | { commandId: string; operation: 'minimise-all' | 'restore-all' | 'close-all' }
  | { commandId: string; operation: 'pin' | 'unpin'; viewId: string }
  | { commandId: string; operation: 'context-panel'; action: 'open'; view?: GeneratedView }
  | { commandId: string; operation: 'context-panel'; action: 'close' | 'toggle' });

/** The backend resolves these chart inputs before emitting a numeric chart or a versioned HTML view. */
export type WorkspaceChartInput = Omit<Extract<GeneratedView, { renderer: 'chart' }>, 'data'> & {
  data: Pick<ChatBlockChartPanel, 'kind' | 'series'> | { forecastId: string };
};
type ModelView = Exclude<GeneratedView, { renderer: 'chart' | 'calendar-schedule' }> | WorkspaceChartInput;
/** Commands permitted on the model-facing `workspace_command` tool surface (matches `workspaceCommandSchema`). */
export type WorkspaceModelCommand = Exclude<
  WorkspaceCommand,
  | { operation: 'create' | 'update' }
  | { operation: 'context-panel'; action: 'open' }
  | { operation: 'current-location' }
  | { operation: 'message-draft' }
  | { operation: 'apple-maps' }
  | { operation: 'show-data' }
  | { operation: 'control'; action: WorkspaceControlExtendedAction }
> | ({ commandId: string; target?: WorkspaceCommandTarget } & (
  | { operation: 'create' | 'update'; viewId: string; view: ModelView }
  | { operation: 'context-panel'; action: 'open'; view?: ModelView }
));

export type UsageRole = 'chat' | 'smoke' | 'voice' | 'vision' | 'research' | 'embeddings';
export type UsageVerification = 'measured' | 'estimated' | 'unverified';
export type UsagePeriod = 'today' | '7d' | '30d' | '90d' | 'all' | 'current_month' | 'last_month';
export type UsageSource = 'sandbox' | 'jarvis_model' | 'voice' | 'codex' | 'copilot';
export type UsageMetric = 'minutes' | 'input_tokens' | 'output_tokens' | 'turns' | 'premium_requests' | 'screen_frames';

export interface UsageEntry {
  taskId: string | null;
  taskTitle: string | null;
  projectId: string | null;
  projectName: string | null;
  agent: 'codex' | 'copilot' | 'jarvis';
  source: 'sandbox' | 'jarvis_model' | 'voice' | 'codex' | 'copilot';
  metric: 'minutes' | 'input_tokens' | 'output_tokens' | 'turns' | 'premium_requests' | 'screen_frames';
  quantity: number;
  costUsd: number | null;
  costDkk: number | null;
  costStatus: UsageVerification;
  role: UsageRole | null;
  model: string | null;
  at: string;
  estimated: boolean;
}

export interface UsageCostTotal {
  period: string;
  usd: number;
  dkk: number;
  estimatedEntries: number;
  unverifiedEntries: number;
}

export interface UsageToolCallCount {
  tool: 'search_web' | 'image_generation';
  count: string;
  costStatus: 'unverified';
}

export interface UsageRoleCoverage {
  /** `live` is GPT-Live 1.2, reported in `liveUsage` and never in `entries`, so it is not a `UsageRole`. */
  role: UsageRole | 'live';
  usageStatus: UsageVerification;
  costStatus: UsageVerification;
  note: string;
}

/**
 * `confirmed`: Foundry's own `session.closed` (or a confirmed orphan close) said this call stopped. `unconfirmed`: Jarvis has no such
 * receipt, so the call may still be open at the provider and, if so, may still be charging; it may equally have ended or expired
 * without telling us. It is a possibility drawn from the missing receipt alone, never evidence of a charge.
 */
export type LiveUsageClosure = 'confirmed' | 'unconfirmed';

/** One GPT-Live 1.2 provider (Foundry) session, recorded once however Jarvis learned of it. */
export interface LiveUsageCall {
  jarvisSessionId: string;
  /** The broker's connection epoch; null for a provider session the broker never made ready (an orphan). */
  epoch: number | null;
  startedAt: string;
  /** When Jarvis saw the call end; null when it never saw an end (still open, or the backend restarted). */
  endedAt: string | null;
  /** Wall-clock seconds from connect to end, measured by Jarvis. An estimate for comparison, never billed time and never added to `providerSeconds`. */
  elapsedSeconds: number | null;
  /** The provider's own cumulative `usage.seconds` (latest snapshot, never a sum of snapshots): its reported duration, not billed time. Null when it reported none. */
  providerSeconds: number | null;
  /** True when `providerSeconds` is the provider's final figure from `session.closed`; false is a mid-call snapshot or none. */
  providerSecondsFinal: boolean;
  closure: LiveUsageClosure;
  /** Null when there are no provider seconds or the call began before the first known price (a 1970 row). Absent from older backends. */
  estimate?: LiveUsageCallEstimate | null;
}

/**
 * A list-price estimate of the session time, never a charge. `usd`/`dkk` price all of it as active (Jarvis configures no standby);
 * `lowUsd`/`lowDkk` price all of it as standby. Neither includes video, if Azure bills it separately.
 */
export interface LiveUsageAmount {
  usd: number;
  dkk: number;
  lowUsd: number;
  lowDkk: number;
}

export interface LiveUsageCallEstimate extends LiveUsageAmount {
  /** `providerSeconds`, raised to the minimum a new session is billed for. A non-final figure may still grow. */
  billedSeconds: number;
}

/** The estimate over every call in the period that could be priced, not only the listed ones. */
export interface LiveUsageEstimate extends LiveUsageAmount {
  pricedCalls: number;
  /** Calls left out: no provider seconds, or before the first known price. */
  unpricedCalls: number;
  /** Priced calls whose seconds are a mid-call reading, so their amount is a minimum so far. */
  notFinalCalls: number;
  rate: { effectiveFrom: string; activeUsdPerHour: number; standbyUsdPerHour: number; dkkPerUsd: number; minimumSeconds: number };
}

/**
 * The GPT-Live 1.2 meters on the Azure bill, from the last stored cost reading for the same period. Azure's own dates and
 * currency; the whole resource group, never per call. Posts about a day late.
 */
export interface LiveUsageAzureBill {
  /** Resource group display name, never the subscription or resource ID. */
  scope: string;
  partial: boolean;
  delayed: boolean;
  from: string;
  to: string;
  billedThrough: string | null;
  currency: string | null;
  fetchedAt: string;
  stale: boolean;
  /** Null when the reading has no GPT-Live 1.2 line; never 0 for an absent one. */
  total: number | null;
  standby: number | null;
}

/**
 * GPT-Live 1.2 voice usage in the report's period (calls that started in it), kept apart from GPT-Realtime 2.1 and never part of
 * `entries`, `healthCostTotals` or `monthlyCostTotals`. Provider seconds are the provider's reported duration, not billed time.
 * Amounts derived from them are only in `estimate`; the only evidence of an actual charge is the Azure bill (`azure`, and
 * `GET /usage/azure`).
 * Absent when no Live call started in the period, and from backends that predate it; older clients ignore it.
 * When the Live read failed the report is still served without it and carries `liveUsageUnavailable: true` instead (see `UsageReport`).
 */
export interface LiveUsage {
  model: 'gpt-live-1.2';
  calls: number;
  /** Sum of each call's latest provider-reported seconds; elapsed time is never added in. Null when no call reported any, so unknown is never shown as 0. A lower bound while `unreportedCalls` is above zero. */
  providerSeconds: number | null;
  /** Calls with no provider seconds (nothing was reported before the end): their usage is unknown, not zero. */
  unreportedCalls: number;
  /** Sum of the calls' Jarvis-measured elapsed seconds, for comparison only; null when no call has one. */
  elapsedSeconds: number | null;
  /** The actual charge for these calls: always `unverified` with null amounts, because the Azure bill is not broken out per call. Never 0 for unknown. */
  cost: { status: UsageVerification; usd: number | null; dkk: number | null };
  /** Null when no call could be priced. Absent from older backends. */
  estimate?: LiveUsageEstimate | null;
  /** Reconciled group bill for the UTC month, or null for unmatched periods including rolling windows. Omitted for non-owners and by older backends. */
  azure?: LiveUsageAzureBill | null;
  /** Calls with no provider closure receipt. */
  unconfirmedCalls: number;
  /** True when `unconfirmedCalls` is above zero: Jarvis cannot rule out that a call is still open and charging. A possibility, not a charge. */
  mayStillBeCharging: boolean;
  /** Newest first, at most 20. */
  recent: LiveUsageCall[];
}

export interface UsageReport {
  pricing?: { basis: 'estimate'; historicalEstimates: 'may_include_full_rate_cached_input'; unverifiedCosts: 'excluded' };
  period: UsagePeriod;
  from: string | null;
  to: string;
  entries: UsageEntry[];
  totalEntries: string;
  healthToolUsage: { date: string; tools: { tool: string; count: string }[] };
  healthCostTotals: UsageCostTotal[];
  monthlyCostTotals: UsageCostTotal[];
  toolCalls: UsageToolCallCount[];
  roleCoverage: UsageRoleCoverage[];
  liveUsage?: LiveUsage;
  /**
   * Present, as `true`, only when the backend could not read the Live section for this report. Everything else in the body is intact and
   * correct. It is not "no Live calls" (`liveUsage` absent, this absent) and not zero: the Live figures are unknown, so show "Live usage
   * unavailable" and never an empty Live section or a 0. Never present together with `liveUsage`; never `false`. It carries no reason.
   */
  liveUsageUnavailable?: true;
  codexToolCallsToday: null;
  truncated: boolean;
}

export type JarvisActivitySource = 'chat' | 'voice';
export type JarvisActivityOutcome = 'ok' | 'refused' | 'error';

export type JarvisToolCallStatus = 'opened_unverified' | 'partial' | 'not_completed';
export const jarvisWorkActivityKinds: readonly [
  'vault_search', 'repo_read', 'repo_search', 'web_search', 'task', 'other',
];
export type JarvisWorkActivityKind = typeof jarvisWorkActivityKinds[number];
export interface JarvisWorkActivityDetail {
  activityId: string;
  kind: JarvisWorkActivityKind;
  text: string;
  target?: { label: string };
}
export const jarvisWorkActivityDetailSchema: Readonly<Record<string, unknown>>;
export function isJarvisWorkActivityDetail(value: unknown): value is JarvisWorkActivityDetail;
export type JarvisActivityEvent =
  | (JarvisWorkActivityDetail & { type: 'work-started'; source?: JarvisActivitySource })
  | { type: 'work-finished'; activityId: string; source?: JarvisActivitySource }
  | {
    type: 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'reconnecting' | 'failed' | 'ended';
    activityId: string;
    source: JarvisActivitySource;
  }
  | {
    type: 'tool-call-started';
    activityId: string;
    source: JarvisActivitySource;
    toolName: string;
    messageId?: string;
  }
  | {
    type: 'tool-call-finished';
    activityId: string;
    source: JarvisActivitySource;
    toolName: string;
    messageId?: string;
    outcome: JarvisActivityOutcome;
    /** Owner-visible titles from this result only, never arguments or excerpts. */
    itemNames?: string[];
    incomplete?: true;
    status?: JarvisToolCallStatus;
    outcomeUnknown?: true;
  };

export function isJarvisActivityEvent(value: unknown): value is JarvisActivityEvent;

/** The PC bridge heard Dan's offline wake word; `at` is the detection time as an ISO 8601 UTC timestamp. */
export interface JarvisVoiceWakeEvent {
  type: 'voice.wake';
  at: string;
}

export const nativeResultVersion: 1;
export type NativeResultKind = 'task' | 'calendar' | 'calendar-schedule' | 'training' | 'cost';
export type NativeResultEligibleBlockType = 'view' | 'chart' | 'voice-window';
export type NativeResultCostSource = 'usage' | 'azure';
export type NativeResultCostUsagePeriod = UsagePeriod;
export type NativeResultCostAzurePeriod = '7d' | '30d' | '90d' | 'current_month' | 'last_month';
export const nativeResultKinds: readonly NativeResultKind[];
export const nativeResultEligibleBlockTypes: readonly NativeResultEligibleBlockType[];
export const nativeResultCostSources: readonly NativeResultCostSource[];
export const nativeResultCostUsagePeriods: readonly NativeResultCostUsagePeriod[];
export const nativeResultCostAzurePeriods: readonly NativeResultCostAzurePeriod[];
export const nativeResultLimits: Readonly<{
  resultsPerMessage: 8;
  calendarEventsPerResult: 50;
  maxTrainingDays: 366;
  maxEventIdLength: 1024;
  maxCalendarIdLength: 512;
  maxScheduleTitleLength: 200;
  maxScheduleLocationLength: 200;
  maxScheduleTimeZoneLength: 64;
}>;
export interface NativeResultCalendarEvent {
  eventId: string;
  calendarId: string;
  readOnly: boolean;
}
export interface NativeResultScheduleEvent extends NativeResultCalendarEvent {
  title: string;
  allDay: boolean;
  /** Timed: UTC instant (YYYY-MM-DDTHH:mm:ss.sssZ). All-day: YYYY-MM-DD. */
  start: string;
  /** Timed: UTC instant. All-day: exclusive YYYY-MM-DD end. */
  end: string;
  location?: string;
}
export interface NativeResultScheduleData {
  /**
   * Live link, same as the workspace window's viewId. Required in the live window's data (and equal to the command's
   * viewId); on an archived entry it is required for a `voice-window` block and forbidden for any other block.
   */
  viewId?: string;
  timeZone: string;
  /** Half-open UTC window. */
  range: { start: string; end: string };
  /** False when the week was cut off or the source was partial. */
  complete: boolean;
  /** In tool (chronological) order, 1 to 50, no duplicate identity. */
  events: NativeResultScheduleEvent[];
}
export type NativeResultPayload =
  | { kind: 'task'; taskId: string; taskVersion: string; done: boolean }
  | { kind: 'calendar'; events: NativeResultCalendarEvent[] }
  | ({ kind: 'calendar-schedule' } & NativeResultScheduleData)
  | { kind: 'training'; startDate: string; endDate: string }
  | { kind: 'cost'; source: 'usage'; period: NativeResultCostUsagePeriod }
  | { kind: 'cost'; source: 'azure'; period: NativeResultCostAzurePeriod };
export type NativeResult = NativeResultPayload & {
  version: 1;
  blockId: string;
};
export const nativeResultSchema: Readonly<Record<string, unknown>>;
export const nativeResultScheduleDataSchema: Readonly<Record<string, unknown>>;
export const nativeResultsSchema: Readonly<Record<string, unknown>>;
export function isNativeResultCalendarEvent(value: unknown): value is NativeResultCalendarEvent;
export function isNativeResultScheduleEvent(value: unknown): value is NativeResultScheduleEvent;
export function isNativeResultScheduleData(value: unknown): value is NativeResultScheduleData;
export function isNativeResult(value: unknown): value is NativeResult;
export type NativeResultBlockCandidate = Pick<ChatBlock, 'id' | 'type'> & {
  readonly data?: ChatBlock['data'];
  readonly artifactVersion?: number;
};
export function isNativeResults(
  value: unknown,
  blocks?: readonly NativeResultBlockCandidate[],
): value is NativeResult[];
export function filterNativeResultsForBlocks(
  value: unknown,
  blocks: readonly NativeResultBlockCandidate[],
): NativeResult[] | undefined;

export function isJarvisVoiceWakeEvent(value: unknown): value is JarvisVoiceWakeEvent;

export const generatedViewSchema: Readonly<Record<string, unknown>>;
export const generatedCodeDataSchema: Readonly<Record<string, unknown>>;
export function isGeneratedCodeData(value: unknown): value is GeneratedCodeData;
export const htmlArtifactSchema: Readonly<Record<string, unknown>>;
export const workspaceItemKinds: readonly WorkspaceItemKind[];
export const workspaceItemSchema: Readonly<Record<string, unknown>>;
export const workspaceItemsSearchSchema: Readonly<Record<string, unknown>>;
export const workspaceItemsSearchResponseSchema: Readonly<Record<string, unknown>>;
export const workspaceItemPatchSchema: Readonly<Record<string, unknown>>;
export const workspaceItemDeleteSchema: Readonly<Record<string, unknown>>;
export const workspaceItemsSearchToolSchema: Readonly<Record<string, unknown>>;
export const workspaceItemOpenToolSchema: Readonly<Record<string, unknown>>;
export const workspacesManageToolSchema: Readonly<Record<string, unknown>>;
export function isWorkspaceItem(value: unknown): value is WorkspaceItem;
export const folioKinds: readonly FolioKind[];
export const folioItemSchema: Readonly<Record<string, unknown>>;
export const folioSearchSchema: Readonly<Record<string, unknown>>;
export const folioSearchResponseSchema: Readonly<Record<string, unknown>>;
export const folioPatchSchema: Readonly<Record<string, unknown>>;
export const folioDeleteSchema: Readonly<Record<string, unknown>>;
export const folioSearchToolSchema: Readonly<Record<string, unknown>>;
export const folioOpenToolSchema: Readonly<Record<string, unknown>>;
export const folioManageToolSchema: Readonly<Record<string, unknown>>;
export function isFolioItem(value: unknown): value is FolioItem;
export const htmlArtifactFrameSchema: Readonly<Record<string, unknown>>;
export function isHtmlArtifact(value: unknown): value is HtmlArtifact;
export function isHtmlArtifactFrame(value: unknown): value is HtmlArtifactFrame;
export function isValidHtmlArtifactHtml(value: unknown): value is string;
export function isGeneratedView(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is GeneratedView;
export const chatBlockVersion: 1;
export const chatBlockTypes: readonly ['forecast', 'chart', 'view', 'voice-window'];
export const chatBlockForecastSymbols: readonly [
  'clear', 'partly-cloudy', 'cloudy', 'fog', 'drizzle', 'rain', 'snow', 'thunder', 'wind',
];
export const chatBlockChartKinds: readonly ['line', 'bar', 'area'];
export const chatBlockViewRenderers: readonly [
  'text', 'list', 'table', 'detail', 'timeline', 'task-card', 'status', 'image', 'map',
];
export const chatBlockLimits: Readonly<{
  blocksPerMessage: number; bytes: number; panels: number; seriesPerPanel: number; pointsPerSeries: number;
}>;
export type ChatBlockForecastSymbol = typeof chatBlockForecastSymbols[number];
export interface ChatBlockSource {
  /** Where the data came from, for example a weather provider. */
  label: string;
  url?: string;
  /** When the content was issued (RFC 3339). The server stamps it when a submitted block omits it. */
  issuedAt: string;
  status?: 'complete' | 'partial';
  reason?: string;
}
export interface ChatBlockChartPoint { x: number | string; y: number | null }
export interface ChatBlockChartSeries { name: string; points: ChatBlockChartPoint[] }
/** One panel has one unit and one value scale; units are never mixed on a scale. */
export interface ChatBlockChartPanel {
  title: string;
  unit: string;
  kind: 'line' | 'bar' | 'area';
  series: ChatBlockChartSeries[];
}
export interface ChatBlockForecastData {
  place: string;
  /** Calendar date, YYYY-MM-DD, in the place's own time zone. */
  date: string;
  conditions: string;
  symbol: ChatBlockForecastSymbol;
  highC?: number;
  lowC?: number;
  rainChancePercent?: number;
}
interface ChatBlockBase {
  version: 1;
  id: string;
  title: string;
  source: ChatBlockSource;
  /** Text alternative that states what the block shows. */
  summary: string;
}
export type ChatBlock =
  | (ChatBlockBase & { type: 'forecast'; data: ChatBlockForecastData })
  | (ChatBlockBase & { type: 'chart'; data: { xLabel: string; panels: ChatBlockChartPanel[] } })
  | (ChatBlockBase & { type: 'view'; windowId?: string; artifactVersion?: number; data: { view: GeneratedView } })
  | (ChatBlockBase & { type: 'view'; windowId: string; artifactVersion?: never; data: { imageArtifactId: string } })
  | (ChatBlockBase & { type: 'voice-window'; artifactVersion?: number; data: { view: GeneratedView } | { imageArtifactId: string } });
/** What a model submits: no id, and the issue time is optional. */
export type ChatBlockInput = ChatBlock extends infer Block
  ? Block extends Exclude<ChatBlock, { type: 'voice-window' } | { data: { imageArtifactId: string } }>
    ? Omit<Block, 'id' | 'source' | 'windowId' | 'artifactVersion'> & { source: Omit<ChatBlockSource, 'issuedAt'> & { issuedAt?: string } }
    : never
  : never;
export const chatBlockInputSchema: Readonly<Record<string, unknown>>;
export function isChatBlock(
  value: unknown,
  options?: { stored?: true; trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is ChatBlock;
export function isChatBlock(
  value: unknown,
  options: { stored: false; trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is ChatBlockInput;
export const workspaceCommandSchema: Readonly<Record<string, unknown>>;
export function isWorkspaceCommand(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is WorkspaceCommand;
/** Validates only commands permitted on the model-facing `workspace_command` tool surface. */
export function isWorkspaceModelCommand(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is WorkspaceModelCommand;
/** One concrete reason a workspace command is invalid: a property path and static, value-free text. */
export interface WorkspaceCommandProblem {
  readonly path: string;
  readonly problem: string;
}
/** Explains an invalid model-facing workspace command in up to three problems; `[]` when nothing concrete is found. */
export function workspaceCommandProblems(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): WorkspaceCommandProblem[];
/** Explains an invalid internal/wire workspace command (including server-only v2 operations and fields). */
export function workspaceWireCommandProblems(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): WorkspaceCommandProblem[];

export type BackgroundJobKind = 'image' | 'html_app' | 'embedding' | 'proactive';
export type BackgroundJobStatus = 'running' | 'done' | 'failed' | 'cancelled';
export type BackgroundJobResultDelivery = 'pending' | 'unknown' | 'failed' | 'delivered';
/** A slow Jarvis task running in the background; the shell shows it as a job chip until its window is ready. */
export interface BackgroundJob {
  jobId: string;
  kind: BackgroundJobKind | 'research'; // Read historical rows without making this a startable kind.
  /** Short title, 3-6 words, at most 80 characters. */
  title: string;
  status: BackgroundJobStatus;
  /** Completed steps, 0..steps. */
  step: number;
  steps: number;
  /** Current step or failure reason, at most 120 characters. */
  detail?: string;
  /** Workspace view that holds the result; present when status is done. */
  viewId?: string;
  /** Owner-authorized Folio entry for a saved result. */
  resultId?: string;
  /** Acknowledged Workspace delivery state for a saved result. */
  resultDelivery?: BackgroundJobResultDelivery;
  startedAt: string;
  updatedAt: string;
}
export interface BackgroundJobStep {
  status: BackgroundJobStatus;
  step: number;
  detail?: string;
  viewId?: string;
  updatedAt: string;
}
export interface BackgroundJobDetails {
  job: BackgroundJob;
  steps: BackgroundJobStep[];
  error?: string;
  resultWindow?: string;
  retryable: boolean;
}
export interface BackgroundJobEvent {
  type: 'job';
  job: BackgroundJob;
}
export const backgroundTurnAllowance: Readonly<{ minimum: 1; maximum: 30; defaultValue: 12 }>;
export const backgroundJobKinds: readonly BackgroundJobKind[];
export const backgroundJobStatuses: readonly BackgroundJobStatus[];
export function isBackgroundJob(value: unknown): value is BackgroundJob;
export function isBackgroundJobStep(value: unknown): value is BackgroundJobStep;
export function isBackgroundJobDetails(value: unknown): value is BackgroundJobDetails;
export function isBackgroundJobEvent(value: unknown): value is BackgroundJobEvent;

export const nowSseEventNames: readonly [
  'mode', 'now', 'settings_changed', 'mail_send_receipt', 'voice-wake', 'job', 'jarvis-activity', 'workspace-ready', 'workspace-command',
  'workspace-cancel', 'board', 'ui-navigation-command', 'ui-navigation-cancel',
];
export interface TaskEventRecord {
  id: string;
  type: string;
  summary: string | null;
  payload: unknown;
  payloadTruncated: boolean;
  source: 'runner' | 'backend' | 'github' | 'dan';
  at: string;
}
export interface TaskEventMessage extends TaskEventRecord {
  taskId: string;
}
export type NowSseEvent =
  | { event: 'mode'; data: Record<string, never> }
  | { event: 'now'; data: Record<string, never> }
  | { event: 'settings_changed'; data: Record<string, never> }
  | { event: 'mail_send_receipt'; data: MailSendEvent }
  | { event: 'board'; data: FactoryBoardUpdate }
  | { event: 'voice-wake'; data: JarvisVoiceWakeEvent }
  | { event: 'job'; data: BackgroundJob }
  | { event: 'jarvis-activity'; data: JarvisActivityEvent }
  | {
    event: 'workspace-ready';
    data: {
      sessionId: string;
      trustedBlobHost?: string;
      windowsControlVersion?: 2;
      windowsTurnOrigin?: true;
      windowsVoiceTab?: boolean;
      pcHost?: true;
      htmlDelivery?: true;
    };
  }
  | {
    event: 'workspace-command';
    data: {
      command: WorkspaceCommand;
      expiresAt: number;
      /** Sent only to a stream that asked with `x-jarvis-html-delivery: 1`: the saved Chat block id and exact version of this html-app window. */
      delivery?: { id: string; artifactVersion: number };
    };
  }
  | { event: 'workspace-cancel'; data: { commandId: string } };
export type WorkspaceSseEvent = Extract<NowSseEvent, { event: 'workspace-command' | 'workspace-cancel' }>;
export type TaskEventStreamEvent =
  | { event: 'task'; id: string; data: TaskEventMessage }
  | { event: 'ready'; data: Record<string, never> };
export type ServerSentEvent = NowSseEvent | TaskEventStreamEvent;

export const factoryBoardColumnIds: readonly [
  'backlog', 'needs_dan', 'ready', 'in_progress', 'in_review', 'done',
];
export type FactoryBoardColumnId = typeof factoryBoardColumnIds[number];
export interface BoardCardIssue {
  number: number;
  url: string;
  title: string;
  taskCode: string | null;
  labels: string[];
  worker: 'Jarvis' | 'Copilot' | 'Codex' | 'Dan' | null;
  state: 'open' | 'closed';
  updatedAt: string;
  closedAt: string | null;
  blockedBy: number[];
}
export interface BoardCardPullRequest {
  number: number;
  url: string;
  draft: boolean;
  checks: 'none' | 'pending' | 'passing' | 'failing';
}
export interface FactoryBoardTask {
  id: string;
  state: 'Ready' | 'Running' | 'PauseRequested' | 'Paused' | 'NeedsAttention' | 'Done' | 'Cancelled';
  agent: 'codex' | 'copilot';
  activity: string | null;
  attemptCount: number;
  branch: string | null;
  startedAt: string | null;
  latestSessionEndReason: 'done' | 'cancelled' | 'crashed' | 'idle' | 'idle_expired' | null;
}
export interface BoardCard {
  issue: BoardCardIssue;
  pr: BoardCardPullRequest | null;
  task: FactoryBoardTask | null;
}
export interface FactoryBoardColumn {
  id: FactoryBoardColumnId;
  cards: BoardCard[];
}
export interface FactoryBoard {
  project: { id: string; repo: string };
  fetchedAt: string;
  stale: boolean;
  columns: FactoryBoardColumn[];
}
export interface FactoryBoardUpdate {
  projectId: string;
  version: number;
}
export const factoryOverviewTones: readonly ['needs_dan', 'working', 'queued', 'done'];
export const factoryOverviewStepIds: readonly [
  'queued', 'coding', 'pull_request', 'checks', 'review', 'merged', 'released',
];
export type FactoryOverviewTone = typeof factoryOverviewTones[number];
export type FactoryOverviewStepId = typeof factoryOverviewStepIds[number];
export interface FactoryOverviewStep {
  id: FactoryOverviewStepId;
  state: 'complete' | 'current' | 'pending' | 'needs_dan' | 'unknown';
  detail: string | null;
}
export interface FactoryOverviewRollout {
  status: 'verified' | 'pending' | 'failed' | 'unknown' | 'not_required';
  basis: 'exact' | 'later_release' | 'no_deploy_run' | 'none';
  sha: string | null;
  detail: string;
}
export interface FactoryOverviewItem {
  issue: { number: number; url: string; title: string };
  taskId: string | null;
  worker: 'Jarvis' | 'Copilot' | 'CopilotLocal' | 'Codex' | 'Dan' | null;
  priority: 'high' | 'normal' | 'low' | null;
  area: { name: string; source: 'label' | 'branch' | 'title' } | null;
  milestone: string | null;
  phase: string | null;
  tone: FactoryOverviewTone;
  headline: string;
  action: string | null;
  steps: FactoryOverviewStep[];
  pr: { number: number; url: string; draft: boolean; checks: 'none' | 'pending' | 'passing' | 'failing' } | null;
  rollout: FactoryOverviewRollout | null;
  updatedAt: string;
  evidenceAt: string;
  stale: boolean;
  /** Ready for Dan's test: tone `needs_dan`, shown blue rather than as a red decision; sent with `include=tests`. */
  awaitingTest?: true;
  /** What to try and the revision a verdict applies to; only on a test item, with `verdicts=1`. */
  test?: { revision: string; try?: string; expect?: string; build?: string };
  /** Dan's current verdict on handled work, with `verdicts=1`. */
  testVerdict?: FactoryTestVerdict;
  /** What Dan wrote with his current failed verdict. Owner responses only; never part of a shared snapshot. */
  testFeedback?: { reasons: FactoryTestReason[]; note?: string };
  /** Every device this test has to be tried on; only on a test item, sent with `X-Jarvis-Test-Devices: 1`. */
  testDeviceKeys?: FactoryTestDeviceKey[];
  /** The board column of unanswered queued work in Ready or Backlog, with `verdicts=1`. */
  queueSection?: 'ready' | 'backlog';
}
export const factoryTestVerdicts: readonly ['approved', 'failed'];
export const factoryTestReasons: readonly ['not_there', 'doesnt_work', 'looks_wrong', 'crashes', 'too_slow'];
export const factoryTestDeviceKeys: readonly ['iphone', 'windows', 'watch', 'backend', 'other'];
export const factoryWorkingStageKeys: readonly ['coding', 'checks', 'review', 'release', 'other'];
export type FactoryTestVerdict = typeof factoryTestVerdicts[number];
export type FactoryTestReason = typeof factoryTestReasons[number];
export type FactoryTestDeviceKey = typeof factoryTestDeviceKeys[number];
export type FactoryTestDeviceCounts = Record<FactoryTestDeviceKey, number>;
export function factoryTestDeviceOf(area: string | undefined): FactoryTestDeviceKey;
export type FactoryWorkingStageCounts = Record<typeof factoryWorkingStageKeys[number], number>;
export interface FactoryTestVerdictRequest {
  project: string;
  revision: string;
  requestId: string;
  verdict: FactoryTestVerdict;
  reasons: FactoryTestReason[];
  note?: string;
}
export interface FactoryTestVerdictReceipt {
  requestId: string;
  verdict: FactoryTestVerdict;
  issue: number;
  project: string;
}
export function isFactoryTestVerdictRequest(value: unknown): value is FactoryTestVerdictRequest;
export function isFactoryTestVerdictReceipt(value: unknown): value is FactoryTestVerdictReceipt;
export interface FactoryOverviewDrift {
  kind: 'task_issue' | 'task_pull_request' | 'missed_event';
  issue: number | null;
  detail: string;
}
export interface FactoryOverview {
  project: { id: string; repo: string };
  generatedAt: string;
  reconciledAt: string | null;
  reason: 'request' | 'event' | 'reconcile';
  stale: boolean;
  doneWindowHours: number;
  /** `awaitingTest` is the part of `needsDan` that only waits for his test; sent with `include=tests`. */
  counts: { needsDan: number; working: number; queued: number; done: number; total: number; awaitingTest?: number };
  /**
   * Test items by device, counted before truncation; with `verdicts=1`. With `testDeviceKeys` a test counts on each of its
   * devices, so these may add up to more than the tests.
   */
  testDevices?: FactoryTestDeviceCounts;
  /** Working items by stage, counted before truncation; with `verdicts=1`. */
  workingStages?: FactoryWorkingStageCounts;
  /** Working items with failing checks by stage, each item once; with `verdicts=1`. */
  workingFailing?: FactoryWorkingStageCounts;
  /** Queued items per board queue section, counted before truncation; with `verdicts=1`. */
  queueCounts?: { ready: number; backlog: number };
  items: FactoryOverviewItem[];
  truncated: boolean;
  drift: FactoryOverviewDrift[];
}

// `GET /factory/projects/:id/release-timeline` and `/:pointId` (#3005). Ids are opaque strings, times ISO UTC.
/** The four totals, classified exactly as the Overview: `toTest` is `awaitingTest`, decisions are in none of them. */
export type FactoryTimelineGroup = 'queued' | 'working' | 'toTest' | 'done';
/** `decision` is an Overview needs-you that is not a test; `expired` left the 48 h Done window. */
export type FactoryTimelinePlace = FactoryTimelineGroup | 'decision' | 'new' | 'expired' | 'left';
export type FactoryTimelineCounts = Record<FactoryTimelineGroup, number>;
export interface FactoryTimelineGroupChange {
  before: number;
  after: number;
  addedCount: number;
  removedCount: number;
  /** Issue numbers; capped at 100 in the list response (`truncated`), complete in a detail response. */
  added: number[];
  removed: number[];
  truncated: boolean;
}
export interface FactoryTimelineChange {
  since: {
    /** When the baseline picture was actually seen. */
    at: string;
    pointId: string | null;
    /** Releases between the baseline and this one that have no picture. */
    skippedPoints: number;
    /** Only on `today` and day changes: the baseline was seen within 30 minutes of local midnight. */
    atMidnight?: boolean;
  };
  /** Part of either picture was not confirmed, or nothing was observed for a while in between. */
  incomplete: boolean;
  groups: Record<FactoryTimelineGroup, FactoryTimelineGroupChange>;
}
export interface FactoryTimelinePoint {
  id: string;
  kind: 'testflight' | 'server';
  /** `TestFlight`, `Deploy`, `Runner deploy` or `production`. */
  target: string;
  at: string;
  outcome: 'success' | 'failure' | 'cancelled';
  /** `uploaded` never means installable; `live` means an application was deployed; `unconfirmed` is not proven either way. */
  delivery: 'uploaded' | 'live' | 'none' | 'unconfirmed';
  deliveryDetail: string;
  /** TestFlight build number. */
  build: number | null;
  attempt: number;
  sha: string;
  url: string | null;
  /** Unique issues the release is known to contain; null when that is not fully known. */
  issueCount: number | null;
  observation: 'observed' | 'missed' | 'pending';
  /** When the picture was actually taken, which can be after `at`. */
  observedAt: string | null;
  counts: FactoryTimelineCounts | null;
  incomplete: boolean;
  /** Against the nearest older observed release; null without a picture here or before. */
  changes: FactoryTimelineChange | null;
  sincePreviousMs: number | null;
}
export interface FactoryTimelineNow {
  /** Names this exact picture and baseline for the detail route; null when it cannot be kept. */
  id: string | null;
  status: 'ready' | 'pending' | 'unavailable';
  observedAt: string | null;
  stale: boolean;
  incomplete: boolean;
  counts: FactoryTimelineCounts | null;
  changes: FactoryTimelineChange | null;
}
export interface FactoryTimelineDaySummary {
  /** Europe/Copenhagen date, `YYYY-MM-DD`. */
  date: string;
  /** At the end of that day, or now for today; null when the day was never observed. */
  counts: FactoryTimelineCounts | null;
  incomplete: boolean;
  changes: FactoryTimelineChange | null;
}
export interface FactoryTimelineDay extends FactoryTimelineDaySummary {
  /** Newest first. A day can continue on the next page with the same summary: merge by date, dedupe by id. */
  points: FactoryTimelinePoint[];
}
export interface FactoryReleaseTimeline {
  project: { id: string; repo: string };
  generatedAt: string;
  timeZone: 'Europe/Copenhagen';
  doneWindowHours: number;
  /** The first recorded picture; nothing before it is reconstructed. */
  historySince: string | null;
  now: FactoryTimelineNow;
  today: FactoryTimelineDaySummary;
  days: FactoryTimelineDay[];
  /** Periods on this page with no observation at all. */
  gaps: { from: string; to: string }[];
  /** Pass as `before` for older releases. */
  nextBefore: string | null;
}
export interface FactoryTimelineContents {
  status: 'complete' | 'partial' | 'unknown' | 'pending';
  reason: string | null;
  base: string | null;
  head: string;
  /** What is in the release since the previous delivered one of the same target; `issues` null is an unknown link. */
  commits: { sha: string; title: string; url: string; pr: number | null; issues: number[] | null }[];
}
export interface FactoryTimelineItemRelease {
  pointId: string;
  at: string;
  outcome: FactoryTimelinePoint['outcome'];
  delivery: FactoryTimelinePoint['delivery'];
}
export interface FactoryTimelineItem {
  number: number;
  title: string | null;
  url: string;
  /** Where Overview lists it: now for a release, in that same picture for Now; null when it is not listed. */
  current: { group: FactoryTimelineGroup | 'decision'; headline: string; stale: boolean } | null;
  /** From the issue's labels; absent when nothing says. */
  devices?: FactoryTestDeviceKey[];
  openedAt: string | null;
  builds: (FactoryTimelineItemRelease & { build: number | null })[];
  servers: (FactoryTimelineItemRelease & { target: string })[];
}
export interface FactoryReleaseTimelineDetail {
  project: { id: string; repo: string };
  generatedAt: string;
  /** Null for a Now id. */
  point: FactoryTimelinePoint | null;
  /** Only for a Now id: the picture that id names. */
  now: FactoryTimelineNow | null;
  changes: FactoryTimelineChange | null;
  /** How items moved between the two pictures; separate from what the release contains. */
  movements: { from: FactoryTimelinePlace; to: FactoryTimelinePlace; count: number; issues: number[] }[];
  /** Null for a Now id. */
  contents: FactoryTimelineContents | null;
  /** Whether `items[].current` could be read; when `unavailable` a null `current` says nothing about the item. */
  itemsCurrent: 'ready' | 'stale' | 'unavailable';
  /** Items in movements and contents, 100 per page (`?offset=`). */
  items: FactoryTimelineItem[];
  itemsPage: { offset: number; limit: number; total: number; nextOffset: number | null };
}
export function isFactoryBoard(value: unknown): value is FactoryBoard;
export function isFactoryBoardUpdate(value: unknown): value is FactoryBoardUpdate;
export function isFactoryOverview(value: unknown): value is FactoryOverview;
export function isTaskEventRecord(value: unknown): value is TaskEventRecord;
export function isTaskEventMessage(value: unknown): value is TaskEventMessage;
export function isNowSseEvent(
  value: unknown,
  options?: { trustedBlobHost?: string; registeredTools?: readonly string[] },
): value is NowSseEvent;
export function isTaskEventStreamEvent(value: unknown): value is TaskEventStreamEvent;

export type PhoneCallOutcome = 'in_progress' | 'ended' | 'failed';
export interface PhoneCallHistoryEntry {
  startedAt: string;
  durationSeconds: number;
  outcome: PhoneCallOutcome;
}
export type ConversationSearchSource = 'chat' | 'voice' | 'phone';
/** Speech without a verified link to an action. History text and search snippets already include the localized label. */
export type ConversationProvenance = 'live_transcript';
export interface ConversationSearchHit {
  provenance?: ConversationProvenance;
  messageId: string;
  sessionId: string;
  source: ConversationSearchSource;
  role: 'dan' | 'jarvis';
  at: string;
  snippet: string;
}
export interface ConversationSearchPage {
  results: ConversationSearchHit[];
  hasMore: boolean;
}
export interface PhoneStatus {
  configured: boolean;
  historyAvailable: boolean;
  recentCalls: readonly PhoneCallHistoryEntry[];
}

export const systemSmokeCheckIds: readonly [
  'google', 'github_app', 'vault', 'foundry.embeddings', 'pc_bridge', 'agent_contract',
  'chat_canary', 'chat_identity', 'chat_capabilities', 'chat_github_read', 'chat_jobs',
  'chat_navigation', 'chat_no_timestamp', 'chat_plain_approval',
];
export type SystemSmokeCheckId = typeof systemSmokeCheckIds[number];
export interface ManagedProviderCause {
  readonly httpStatus?: number;
  readonly code?: string;
  readonly param?: string;
  readonly exceptionType?: string;
}
export interface SystemSmokeEntry {
  id: SystemSmokeCheckId;
  status: SystemStatusValue;
  checkedAt: string;
  reason?: string;
  providerCause?: ManagedProviderCause;
}
export interface SystemSmokeStatus {
  checkedAt: string;
  entries: readonly SystemSmokeEntry[];
}
export function isSystemSmokeStatus(value: unknown): value is SystemSmokeStatus;

export type SystemStatusValue = 'ok' | 'degraded' | 'down' | 'unknown';
export type SystemStatusSubsystem =
  | 'database'
  | 'foundry.chat'
  | 'foundry.voice'
  | 'foundry.embeddings'
  | 'vault_index'
  | 'github_app'
  | 'google'
  | 'pc_bridge'
  | 'runner'
  | 'deployed_commit'
  | 'last_error';
export interface SystemStatusEntry {
  id: SystemStatusSubsystem;
  status: SystemStatusValue;
  checkedAt: string;
  details?: Readonly<Record<string, string | number | boolean | null>>;
}
export interface SystemStatus {
  checkedAt: string;
  entries: readonly SystemStatusEntry[];
  smoke?: SystemSmokeStatus;
  vaultMirror?: VaultMirrorStatusView;
}
export interface SystemHealthComponent {
  id: string;
  status: SystemStatusValue;
  detail: string;
  checkedAt: string | null;
  recovery: { tool: 'renew_credential' | 'get_deployment_status' | 'get_work_status';
    description: string }[];
}
export interface SystemHealth {
  components: SystemHealthComponent[];
}
export interface WorkStatusInput {
  issueNumber?: number;
  taskId?: string;
  query?: string;
  project?: string;
}
export interface FactoryDeliveryCheck {
  name: string;
  state: 'pending' | 'passed' | 'failed';
  conclusion: string | null;
  url: string | null;
  runId: number | null;
}

export type FactoryFlowStep = 'queued' | 'working' | 'pull_request' | 'checks' | 'review' | 'merge_queue' | 'merged';

export interface FactoryFlowStage {
  id: FactoryFlowStep;
  label: string;
  state: 'complete' | 'current' | 'pending' | 'blocked' | 'unknown';
  detail?: string;
  url?: string;
}

export type FactoryGitHubActionKind =
  | 'close_issue_done'
  | 'close_issue_not_planned'
  | 'reopen_issue'
  | 'close_pull_request'
  | 'reopen_pull_request'
  | 'delete_branch';

export interface FactoryDeliverySummary {
  flowStep: FactoryFlowStep;
  flowStages?: FactoryFlowStage[];
  baseBranch?: string;
  rulesVerified?: boolean;
  taskId: string;
  projectName: string;
  workerState: string;
  headline: string;
  explanation: string | null;
  checkedAt: string;
  issue?: {
    number: number;
    url: string;
    state: 'open' | 'closed' | null;
    stateReason?: 'completed' | 'not_planned' | 'reopened' | null;
  } | null;
  branch?: {
    name: string;
    exists: boolean | null;
    isDefault: boolean;
    hasOpenPullRequest: boolean | null;
  } | null;
  pullRequest: {
    number: number;
    url: string;
    state: 'open' | 'closed' | 'merged' | null;
    headSha: string | null;
    checks: 'pending' | 'passed' | 'failed' | null;
    checkRuns: FactoryDeliveryCheck[];
    requiredChecks?: string[];
    checksRequired?: boolean;
  } | null;
  deployment: { status: 'verified' | 'failed' | 'pending' | 'unknown'; url: string | null } | null;
  canMerge: boolean;
  canRerun: boolean;
  canStartAgain?: boolean;
  githubActions?: FactoryGitHubActionKind[];
}

export interface FactoryCleanupItem {
  taskId: string;
  projectId: string;
  projectName: string;
  repo: string;
  title: string;
  state: string;
  stoppedReason: string;
  stoppedAt: string;
  issueOpen: boolean;
  pullRequestOpen: boolean;
  branchExists: boolean;
  issue: {
    number: number;
    url: string;
  } | null;
  pullRequest: {
    number: number;
    url: string;
    state: 'open' | 'closed' | 'merged' | null;
  } | null;
  branch: string | null;
  githubActions: FactoryGitHubActionKind[];
}

export interface FactoryCleanupProjectError {
  projectId: string;
  projectName: string;
  repo: string;
  reason: string;
}

export interface FactoryCleanupResponse {
  fetchedAt: string;
  stale: boolean;
  partial: boolean;
  incompleteProjects: FactoryCleanupProjectError[];
  items: FactoryCleanupItem[];
}

export interface WorkStatus {
  /**
   * `needs_attention` is reserved for an explicit decision Dan has to make: an open issue with the `needs-decision` label, whatever else is true
   * of it. `ready_for_test` is an open issue with the `awaiting-test` label, which wins over `needs-decision`: only Dan's test is left (the
   * Factory board's Needs Dan column counts both). A failure, a stopped agent, a missing deployment record or a verified merge with the issue
   * still open never use either on their own: those are `waiting`, `unconfirmed`, `in_progress` or `delivered`, and the failure itself stays in
   * `pullRequests`, `deployments` and `warnings`.
   *
   * `completed` is an issue GitHub closed as completed after Dan approved it, with nothing against its release, but whose release is
   * not itself proven (an app, or no merged change naming it). `delivered` is that proof.
   */
  verdict: 'delivered' | 'completed' | 'in_progress' | 'waiting' | 'unconfirmed' | 'needs_attention' | 'ready_for_test' |
    'not_started';
  project: { id: string; name: string; repo: string } | null;
  issue: { number: number; url: string; title: string; state: 'open' | 'closed'; labels: string[] } | null;
  tasks: { id: string; issueNumber: number | null; title: string; state: string; activity: string | null;
    attemptCount: number; linked: boolean }[];
  pullRequests: { number: number; url: string; state: 'open' | 'closed' | 'merged'; draft: boolean;
    merged: boolean;
    checks: 'pending' | 'passed' | 'failed'; mergeSha: string | null;
    checkRuns?: FactoryDeliveryCheck[]; requiredChecks?: string[]; checksRequired?: boolean; deliveryHeadline?: string; flowStep?: FactoryFlowStep;
    flowStages?: FactoryFlowStage[]; baseBranch?: string; rulesVerified?: boolean }[];
  deployments: { sha: string; status: 'verified' | 'failed' | 'pending' | 'unknown' | 'not_required';
    source: 'release' | 'actions'; url: string | null }[];
  warnings: string[];
  partial: boolean;
}
export type IssueAttachmentInput = {
  attachmentIds?: string[];
  publish?: 'description' | 'public';
};
export const issueAttachmentFields: Readonly<Record<'attachmentIds' | 'publish', object>>;

/** The plain words Dan reads (`chat`) and hears (`voice`) for each way a turn fails: the same sentence for both. See `failure-copy.js`. */
export type FailureKind =
  | 'not_set_up' | 'allowance_used' | 'sign_in_failed' | 'agent_missing' | 'service_busy' | 'service_problem'
  | 'unreachable' | 'no_answer_in_time' | 'no_conversation' | 'no_reply_stream' | 'cut_off' | 'cut_off_clean' | 'reply_not_written'
  | 'took_too_long' | 'took_too_long_clean' | 'still_answering' | 'cannot_see_frame' | 'no_reply' | 'stopped'
  | 'reply_too_long' | 'did_not_catch';
export const failureCopy: Readonly<Record<FailureKind, Readonly<{ chat: string; voice: string }>>>;
/** What Dan reads and hears when a tool ran and no answer was written, or an ordinary turn failure, in his language. See `failure-copy.js`. */
export type RecoveryKind = 'generic' | 'unsure' | 'done' | 'replyNotWritten' | 'earlier';
export const recoveryCopy: Readonly<Record<RecoveryKind, Readonly<{ en: string; da: string }>>>;
/** The words the web client itself uses when it cannot finish a turn; the server never sends these. */
export type ClientFailureKind = 'lost_connection' | 'lost_track' | 'unreadable_reply' | 'not_sent' | 'not_saved';
export const clientFailureCopy: Readonly<Record<ClientFailureKind, Readonly<{ chat: string }>>>;

export const piBudgetBounds: Readonly<{ minimumDkk: 10; maximumDkk: 1000; currency: 'DKK' }>;
export interface PiBudgetUpdate {
  monthlyCapDkk: number | null;
  expectedRevision: string;
}
export function isPiBudgetUpdate(value: unknown): value is PiBudgetUpdate;

export interface ProactiveBriefingTimes {
  morning: string;
  evening: string;
}
export interface ProactiveSchedule {
  timeZone: 'Europe/Copenhagen';
  briefingTimes: ProactiveBriefingTimes;
  digestTimes: readonly string[];
}
export const proactiveScheduleDefaults: Readonly<{
  timeZone: 'Europe/Copenhagen';
  briefingTimes: Readonly<ProactiveBriefingTimes>;
  digestTimes: readonly ['10:00', '14:00', '20:00'];
}>;
export function isLocalTimeHhMm(value: unknown): value is string;
export function isProactiveBriefingTimes(value: unknown): value is ProactiveBriefingTimes;
export function isProactiveDigestTimes(value: unknown): value is string[];

export const xDailyPostCapBounds: Readonly<{ minimum: 0; maximum: 1000; resetPeriod: 'utc_day' }>;

export const proactiveDailyLimitBounds: Readonly<{
  resetTimeZone: 'Europe/Copenhagen';
  dailyOutreachLimit: Readonly<{ minimum: 0; maximum: 24; defaultValue: 8 }>;
  dailyXWatchChecksLimit: Readonly<{ minimum: 0; maximum: 24; defaultValue: 6 }>;
}>;

export type UrgentSpacingBypassReason = 'imminent_owner_event' | 'critical_time_sensitive_development';
export const urgentSpacingBypassReasons: readonly UrgentSpacingBypassReason[];

export type JarvisQuietReason =
  | 'intentional_silence'
  | 'no_new_evidence'
  | 'delayed'
  | 'filtered'
  | 'budget'
  | 'paused'
  | 'missing_source'
  | 'stale_source'
  | 'failed_source'
  | 'failed_delivery'
  | 'unknown';
export const jarvisQuietReasons: readonly JarvisQuietReason[];
export function isJarvisQuietReason(value: unknown): value is JarvisQuietReason;

export type ReminderCancelScope = 'single' | 'series';
export const reminderCancelScopes: readonly ReminderCancelScope[];
export interface ReminderCancelRequest {
  expectedRevision: string;
  scope?: ReminderCancelScope;
  confirmSeries?: boolean;
}
export function isReminderCancelRequest(value: unknown): value is ReminderCancelRequest;

export interface FactoryProjectDefaultChoice<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly costImplication: string;
}
export const factoryProjectDefaultsOptions: Readonly<{
  defaultAgents: readonly FactoryProjectDefaultChoice<'codex' | 'copilot'>[];
  policies: readonly FactoryProjectDefaultChoice<'deliver_pr' | 'complete_without_deployment'>[];
  sandboxSizes: readonly FactoryProjectDefaultChoice<'1x2' | '2x4'>[];
  maxParallelTasks: Readonly<{ minimum: number; maximum: number; recommendedMaximum: number; costImplication: string }>;
  mergeRules: Readonly<{ maxLength: number; nullable: true; costImplication: string }>;
}>;

export const uiNavigationProtocolVersion: 1;
export const uiNavigationHeaders: Readonly<{
  session: 'x-jarvis-ui-session';
  device: 'x-jarvis-ui-device';
  binding: 'x-jarvis-ui-binding';
  draftRevision: 'x-jarvis-ui-draft-revision';
  targetRef: 'x-jarvis-ui-target-ref';
}>;
export function isUiNavigationBindingToken(value: unknown): value is string;
export type UiNavigationPlatform = 'ios' | 'windows';
export const uiNavigationPlatforms: readonly UiNavigationPlatform[];
export type UiNavigationRoute =
  | 'home' | 'chat' | 'voice' | 'agenda' | 'calendar' | 'notes' | 'tasks' | 'health' | 'inbox' | 'factory' | 'status'
  | 'settings' | 'settings/voice' | 'settings/calendar' | 'settings/proactive' | 'settings/priority'
  | 'settings/pi-budget' | 'settings/briefings' | 'settings/x-allowance' | 'settings/factory'
  | 'pi/watches' | 'pi/spending' | 'pi/quiet' | 'memory/summary' | 'reminders' | 'usage/azure' | 'usage/github' | 'outreach';
export const uiNavigationRoutes: readonly UiNavigationRoute[];
export type UiNavigationCommandAction =
  | 'navigate' | 'back' | 'select_item' | 'open_item' | 'filter' | 'set_range' | 'sort' | 'set_view' | 'fill_draft' | 'undo_draft';
export const uiNavigationCommands: readonly UiNavigationCommandAction[];
export type UiNavigationEditableField =
  | 'priority_text'
  | 'note_title'
  | 'note_body'
  | 'task_title'
  | 'task_notes'
  | 'calendar_title'
  | 'calendar_location'
  | 'calendar_notes'
  | 'reminder_title'
  | 'reminder_notes'
  | 'outreach_feedback_note'
  | 'factory_merge_rules'
  | 'reply_draft';
export const uiNavigationEditableFields: readonly UiNavigationEditableField[];
export type UiNavigationDraftStatus = 'draft_filled' | 'draft_undone' | 'unchanged';
export const uiNavigationDraftStatuses: readonly UiNavigationDraftStatus[];
export type UiNavigationDraftSaveOutcome =
  | 'ready_for_pi' | 'stale_revision' | 'target_mismatch' | 'duplicate_write_blocked' | 'no_staged_draft';
export const uiNavigationDraftSaveOutcomes: readonly UiNavigationDraftSaveOutcome[];
export type UiNavigationReceiptOutcome = 'applied' | 'stale' | 'ambiguous' | 'unsupported' | 'cancelled' | 'unverified';
export const uiNavigationReceiptOutcomes: readonly UiNavigationReceiptOutcome[];
export type UiNavigationCancelReason = 'barge_in' | 'manual_navigation' | 'superseded' | 'expired' | 'disconnected';
export const uiNavigationCancelReasons: readonly UiNavigationCancelReason[];
export const uiNavigationLimits: Readonly<{
  maxRowRefs: 40;
  maxHintChars: 120;
  maxDraftChars: 4000;
  maxTokenChars: 64;
  maxFilterChars: 120;
  maxDraftFields: 10;
  maxCommandTtlMs: 30000;
}>;
export interface UiNavigationCapability {
  version: 1;
  platform: UiNavigationPlatform;
  deviceInstanceId: string;
  supportedRoutes: readonly UiNavigationRoute[];
  supportedCommands: readonly UiNavigationCommandAction[];
  /** Required non-empty allowlist when `fill_draft` is advertised; forbidden otherwise. */
  supportedEditableFields?: readonly UiNavigationEditableField[];
}
export interface UiNavigationRowRef {
  ref: string;
  ordinal: number;
  hint: string;
  kind?: string;
}
export interface UiNavigationDraftState {
  field: UiNavigationEditableField;
  targetRef?: string;
  revision: string;
  hasUnsavedEdits: boolean;
  canUndo?: boolean;
  charCount: number;
}
export interface UiNavigationContextSnapshot {
  version: 1;
  sessionId: string;
  deviceInstanceId: string;
  sequence: number;
  activeRoute: UiNavigationRoute;
  allowedCommands: readonly UiNavigationCommandAction[];
  rowRefs: readonly UiNavigationRowRef[];
  activeSelection?: { ref: string; hint?: string } | null;
  editableFields?: readonly UiNavigationEditableField[];
  draftState?: UiNavigationDraftState | null;
  activeFilters?: readonly string[];
  activeRange?: string | null;
  activeSort?: string | null;
  activeView?: string | null;
  /** Optional explicit foreground indicator; when false the server withholds UI navigation authority. */
  foreground?: boolean;
  capturedAt: string;
}
export interface UiNavigationDraftPayload {
  field: UiNavigationEditableField;
  targetRef?: string;
  text: string;
  mode: 'stage_only';
  preserveUnsavedEdits: true;
  undoable: true;
  expectedDraftRevision?: string;
}
export interface UiNavigationUndoDraftPayload {
  field: UiNavigationEditableField;
  targetRef?: string;
  expectedDraftRevision: string;
}
interface UiNavigationCommandBase {
  version: 1;
  commandId: string;
  turnId: string;
  sessionId: string;
  deviceInstanceId: string;
  revision: string;
  expiresAt: number;
}
export type UiNavigationCommand =
  | (UiNavigationCommandBase & { action: 'navigate'; route: UiNavigationRoute })
  | (UiNavigationCommandBase & { action: 'back' })
  | (UiNavigationCommandBase & { action: 'select_item' | 'open_item'; targetRef: string; ordinal?: number })
  | (UiNavigationCommandBase & { action: 'filter'; filter: string })
  | (UiNavigationCommandBase & { action: 'set_range'; range: string })
  | (UiNavigationCommandBase & { action: 'sort'; sort: string })
  | (UiNavigationCommandBase & { action: 'set_view'; view: string })
  | (UiNavigationCommandBase & { action: 'fill_draft'; draft: UiNavigationDraftPayload })
  | (UiNavigationCommandBase & { action: 'undo_draft'; draftUndo: UiNavigationUndoDraftPayload });
export interface UiNavigationCancelFrame {
  version: 1;
  commandId: string;
  sessionId: string;
  deviceInstanceId: string;
  reason: UiNavigationCancelReason;
}
export interface UiNavigationReceipt {
  version: 1;
  commandId: string;
  sessionId: string;
  deviceInstanceId: string;
  outcome: UiNavigationReceiptOutcome;
  nextRevision?: string;
  appliedRoute?: UiNavigationRoute;
  draftStatus?: UiNavigationDraftStatus;
  draftRevision?: string;
  canUndo?: boolean;
  reason?: string;
  receivedAt: string;
}
export interface UiNavigationReviewedDraftRef {
  version: 1;
  sessionId: string;
  deviceInstanceId: string;
  route: UiNavigationRoute;
  field: UiNavigationEditableField;
  targetRef?: string;
  viewRevision: string;
  draftRevision: string;
}
export function isUiNavigationEditableField(value: unknown): value is UiNavigationEditableField;
export function isUiNavigationCapability(value: unknown): value is UiNavigationCapability;
export function isUiNavigationContextSnapshot(value: unknown): value is UiNavigationContextSnapshot;
export function isUiNavigationCommand(value: unknown): value is UiNavigationCommand;
export function isUiNavigationCancelFrame(value: unknown): value is UiNavigationCancelFrame;
export function isUiNavigationReceipt(value: unknown): value is UiNavigationReceipt;
export function isUiNavigationReviewedDraftRef(value: unknown): value is UiNavigationReviewedDraftRef;
export const uiNavigationFixtures: Readonly<{
  capability: Readonly<UiNavigationCapability>;
  contextSnapshot: Readonly<UiNavigationContextSnapshot>;
  navigateCommand: Readonly<Extract<UiNavigationCommand, { action: 'navigate' }>>;
  ordinalOpenCommand: Readonly<Extract<UiNavigationCommand, { action: 'open_item' }>>;
  filterCommand: Readonly<Extract<UiNavigationCommand, { action: 'filter' }>>;
  fillDraftCommand: Readonly<Extract<UiNavigationCommand, { action: 'fill_draft' }>>;
  undoDraftCommand: Readonly<Extract<UiNavigationCommand, { action: 'undo_draft' }>>;
  reviewedDraftSaveRef: Readonly<UiNavigationReviewedDraftRef>;
  cancelFrame: Readonly<UiNavigationCancelFrame>;
  receipts: Readonly<{
    applied: Readonly<UiNavigationReceipt>;
    draftFilled: Readonly<UiNavigationReceipt>;
    draftUndone: Readonly<UiNavigationReceipt>;
    stale: Readonly<UiNavigationReceipt>;
    ambiguous: Readonly<UiNavigationReceipt>;
    unsupported: Readonly<UiNavigationReceipt>;
    cancelled: Readonly<UiNavigationReceipt>;
    unverified: Readonly<UiNavigationReceipt>;
  }>;
}>;

export interface MailAddress { email: string; name?: string }
/** A sender without a verified address. Never use it as a recipient; `name` is display text only. */
export interface MailUnknownSender { email: ''; unknown: true; name?: string }
export type MailSender = MailAddress | MailUnknownSender;
export interface MailSelection { accountId: string; threadId: string; messageId: string; revision: string }
export interface MailStatus {
  accountId: string | null;
  state: 'ready' | 'reconnect' | 'unavailable' | 'not_connected';
  capabilities: Record<'read' | 'modify' | 'labels' | 'drafts' | 'send' | 'attachments' | 'assist', boolean>;
  undoSeconds: number;
  syncCursor: string | null;
}
export interface MailLabelInput { name: string }
export interface MailLabel extends MailLabelInput { id: string; type: 'system' | 'user'; unread: number | null; revision: string }
export interface MailAttachment { id: string; name: string; mimeType: string; size: number }
export interface MailUpload { name: string; mimeType: string; base64: string }
interface MailEnvelope extends Omit<MailSelection, 'accountId'> {
  subject: string; from: MailSender; at: string; labelIds: string[];
}
export interface MailThread extends MailEnvelope {
  snippet: string; unread: boolean; starred: boolean; important: boolean;
  hasAttachments: boolean; count: number; draftId?: string;
}
/** Present only when part of a body could not be proven complete; absent means `text` is whole. */
export interface MailContentGap {
  status: 'alternative' | 'partial' | 'unavailable';
  parts: { part: 'text' | 'html'; reason: 'incomplete' | 'invalid' | 'unsupported_encoding' | 'too_large' | 'missing' }[];
}
export interface MailMessage extends MailEnvelope {
  to: MailAddress[]; cc: MailAddress[]; replyTo: MailAddress[]; text: string; html?: string; attachments: MailAttachment[];
  contentGap?: MailContentGap;
}
export interface MailDetail { thread: MailThread; messages: MailMessage[] }
export interface MailThreadsQuery {
  folder: 'inbox'|'starred'|'sent'|'drafts'|'archive'|'spam'|'trash'|'label'|'needs_reply'|'waiting';
  labelId?: string; q?: string; cursor?: string; limit: number;
}
export interface MailHomeQuery { filter: 'needs_reply'|'all'|'unread'|'waiting'; cursor?: string; limit: number }
export interface MailPage { items: MailThread[]; nextCursor: string | null; syncCursor: string | null; stale: boolean; fetchedAt: string }
export interface MailChanges { changedThreadIds: string[]; removedThreadIds: string[]; syncCursor: string; resetRequired: boolean }
interface MailTarget { threadId: string; messageId?: string }
export interface MailActions {
  items: (MailTarget & { expectedRevision: string })[];
  action: 'read'|'unread'|'star'|'unstar'|'important'|'unimportant'|'archive'|'inbox'|'spam'|'unspam'|'trash'|'restore'|'add_label'|'remove_label';
  labelId?: string;
}
export interface MailActionResults {
  results: (MailTarget & {status: 'applied'|'unchanged'|'conflict'|'failed'|'uncertain'; error?: string; revision?: string})[];
}
interface MailSource { mode: 'compose'|'reply'|'reply_all'|'forward'; threadId?: string; messageId?: string }
export interface MailDraft extends MailSource {
  /** The saved Gmail draft message. The top-level messageId and threadId identify its source. */
  mailSelection?: MailSelection;
  draftId: string; revision: string; to: MailAddress[]; cc: MailAddress[]; bcc: MailAddress[];
  subject: string; text: string; html?: string; attachments: MailAttachment[]; recipientReviewRequired?: true;
}
export type MailAttachmentRef = {uploadId: string} | {attachmentId: string};
export interface MailDraftPatch {
  to?: MailAddress[]; cc?: MailAddress[]; bcc?: MailAddress[]; subject?: string;
  text?: string; html?: string | null; attachments?: MailAttachmentRef[];
}
export interface MailDraftCreate extends MailSource, MailDraftPatch { html?: string }
export interface MailReceipt {
  sendId: string; status: 'queued'|'cancelled'|'sending'|'sent'|'failed'|'uncertain'; cancelUntil: string; messageId?: string;
}
export interface MailDeleted { id: string; deleted: true }
export interface MailReplySuggestionRequest { threadId: string; messageId: string; expectedRevision: string }
/** Plain editable body for the normal Reply editor: no recipients, subject, quote or signature. */
export interface MailReplySuggestion { text: string }
export interface MailError {
  error: string; message: string; retryAfterSeconds?: number; outcomeUnknown?: boolean;
  /** false: the same request fails the same way (damaged or unreadable content). Never retry it. */
  retryable?: false;
}
export const mailIdSchema: ZodType<string>;
export const mailDraftIdSchema: ZodType<string>;
export const mailAddressSchema: ZodType<MailAddress>;
export const mailUnknownSenderSchema: ZodType<MailUnknownSender>;
export const mailSenderSchema: ZodType<MailSender>;
export const mailSelectionSchema: ZodType<MailSelection>;
export const mailStatusSchema: ZodType<MailStatus>;
export const mailLabelInputSchema: ZodType<MailLabelInput>;
export const mailLabelSchema: ZodType<MailLabel>;
export const mailAttachmentSchema: ZodType<MailAttachment>;
export const mailContentGapSchema: ZodType<MailContentGap>;
export const mailUploadSchema: ZodType<MailUpload>;
export const mailThreadSchema: ZodType<MailThread>;
export const mailMessageSchema: ZodType<MailMessage>;
export const mailDetailSchema: ZodType<MailDetail>;
export const mailThreadsQuerySchema: ZodType<MailThreadsQuery>;
export const mailHomeQuerySchema: ZodType<MailHomeQuery>;
export const mailPageSchema: ZodType<MailPage>;
export const mailChangesSchema: ZodType<MailChanges>;
export const mailActionsSchema: ZodType<MailActions>;
export const mailActionResultsSchema: ZodType<MailActionResults>;
export const mailDraftCreateSchema: ZodType<MailDraftCreate>;
export const mailDraftPatchSchema: ZodType<MailDraftPatch>;
export const mailDraftSchema: ZodType<MailDraft>;
export const mailReceiptSchema: ZodType<MailReceipt>;
export const mailDeletedSchema: ZodType<MailDeleted>;
export const mailDraftDeletedSchema: ZodType<MailDeleted>;
export const mailReplySuggestionRequestSchema: ZodType<MailReplySuggestionRequest>;
export const mailReplySuggestionSchema: ZodType<MailReplySuggestion>;
export const mailErrorSchema: ZodType<MailError>;
export type MailSyncPhase = 'idle'|'recent'|'history'|'recovering'|'paused'|'reconnect'|'error';
export interface MailSyncState {
  accountId: string; phase: MailSyncPhase; recentReady: boolean; historyComplete: boolean;
  counts: Record<'threads'|'messages'|'bodiesPending'|'bodiesUnavailable'|'files', number>;
  syncCursor: string | null; lastSyncedAt: string | null; nextAttemptAt: string | null;
  notifications: { state: 'off'|'watching'|'expired'; expiresAt: string | null }; error: string | null;
}
export interface MailSyncRefresh { scope: 'changes'|'recent'|'full'|'bodies'; threadId?: string }
export interface MailSyncBodies { threadId: string; result: 'refreshed'|'still_incomplete'|'deferred'|'complete'; retryAfterSeconds?: number }
export interface MailSyncRefreshed { state: MailSyncState; bodies?: MailSyncBodies }
export interface MailSyncPage extends MailPage { source: 'mirror'; complete: boolean; unsupported: string[] }
export interface MailSyncDetail extends MailDetail {
  source: 'mirror'; fetchedAt: string; bodyStates: { messageId: string; state: 'ready'|'pending'|'unavailable' }[];
}
export interface MailSyncChangesQuery { cursor: string; limit: number }
export interface MailSyncChanges extends MailChanges { hasMore: boolean; phase: MailSyncPhase }
export interface MailSyncLabels { labels: MailLabel[]; fetchedAt: string }
export interface MailSyncNotification { emailAddress: string; historyId: string | number }
export const mailSyncPhaseSchema: ZodType<MailSyncPhase>;
export const mailSyncStateSchema: ZodType<MailSyncState>;
export const mailSyncRefreshSchema: ZodType<MailSyncRefresh>;
export const mailSyncRefreshedSchema: ZodType<MailSyncRefreshed>;
export const mailSyncBodiesSchema: ZodType<MailSyncBodies>;
export const mailSyncThreadsQuerySchema: ZodType<MailThreadsQuery>;
export const mailSyncPageSchema: ZodType<MailSyncPage>;
export const mailSyncDetailSchema: ZodType<MailSyncDetail>;
export const mailSyncChangesQuerySchema: ZodType<MailSyncChangesQuery>;
export const mailSyncChangesSchema: ZodType<MailSyncChanges>;
export const mailSyncLabelsSchema: ZodType<MailSyncLabels>;
export const mailSyncNotificationSchema: ZodType<MailSyncNotification>;
export interface MailSendEvent { accountId: string; receipt: MailReceipt }
export const mailSendEventSchema: ZodType<MailSendEvent>;
export const mailQueuedSchema: ZodType<{receipts: MailReceipt[]}>;
export const mailSendLookupSchema: ZodType<{receipt: MailReceipt | null}>;

export interface HomeBriefingRef { id: string; revision: string }
export interface HomeBriefingItem extends HomeBriefingRef {
  headline: string; body: string; highlights: string[]; expiresAt: string; feedback: 'up' | 'down' | null;
}
export interface HomeBriefing {
  state: 'ready' | 'empty' | 'unavailable'; generatedAt: string | null; items: HomeBriefingItem[];
}
export interface HomeBriefingWithSeen extends Omit<HomeBriefing, 'items'> {
  items: (HomeBriefingItem & { seen?: boolean })[];
}
export interface HomeBriefingFeedback { expectedRevision: string; action: 'up' | 'down' | 'dismiss' }
export interface HomeBriefingSeen { expectedRevision: string }
export interface HomeBriefingRefresh {
  outcome: 'queued' | 'coalesced' | 'cooldown' | 'paused' | 'budget' | 'unavailable';
  retryAfterSeconds: number | null; current: HomeBriefing;
}
export interface HomeBriefingConflict { error: 'stale_briefing'; current: HomeBriefing }
export interface HomeBriefingVoiceStatus { type: 'jarvis.voice.home_briefing'; status: 'bound' | 'stale' | 'unavailable' }
export interface HomeBriefingStatus {
  assessment: 'never' | 'ready' | 'empty' | 'expired' | 'dismissed';
  run: 'idle' | 'queued' | 'running' | 'failed' | 'paused' | 'budget' | 'unavailable';
  generatedAt: string | null;
  retryAfterSeconds: number | null;
  /** Identifies the saved Home settings only; it never changes when an assessment is generated. */
  revision: string;
  monthlyCeilingDkk: number | null;
  spentDkk: number | null;
  reservedDkk: number | null;
}
export interface HomeBriefingSettingsPatch { expectedRevision: string; monthlyCeilingDkk: number | null }
export interface HomeBriefingSettingsConflict { error: 'stale_settings'; current: HomeBriefingStatus }
export declare const homeBriefingStatusSchema: ZodType<HomeBriefingStatus>;
export declare const homeBriefingSettingsPatchSchema: ZodType<HomeBriefingSettingsPatch>;
export declare const homeBriefingSettingsConflictSchema: ZodType<HomeBriefingSettingsConflict>;
export declare const homeBriefingSchema: ZodType<HomeBriefing>;
export declare const homeBriefingWithSeenSchema: ZodType<HomeBriefingWithSeen>;
export declare const homeBriefingRefSchema: ZodType<HomeBriefingRef>;
export declare const homeBriefingItemSchema: ZodType<HomeBriefingItem>;
export declare const homeBriefingFeedbackSchema: ZodType<HomeBriefingFeedback>;
export declare const homeBriefingSeenSchema: ZodType<HomeBriefingSeen>;
export declare const homeBriefingRefreshSchema: ZodType<HomeBriefingRefresh>;
export declare const homeBriefingConflictSchema: ZodType<HomeBriefingConflict>;
export declare const homeBriefingVoiceStatusSchema: ZodType<HomeBriefingVoiceStatus>;

export declare const voiceInputTextMaxChars: 4000;
export type VoiceInputTextRejectionReason = 'invalid' | 'not_ready' | 'busy' | 'unavailable' | 'conflict';
export declare const voiceInputTextRejectionReasons: readonly VoiceInputTextRejectionReason[];
export interface VoiceInputTextReady {
  type: 'jarvis.voice.input_text.ready';
  maxChars: 4000;
  interruptResponse?: boolean;
  acceptsMicrophoneSuspended?: boolean;
  acceptsVisualFrame?: true;
}
export interface VoiceInputVisual {
  source: 'camera' | 'screen';
  turnId: string;
  frameId: string;
  capturedAt: string;
}
export declare const voiceInputVisualSchema: ZodType<VoiceInputVisual>;
export interface VoiceInputText {
  type: 'jarvis.voice.input_text';
  clientMessageId: string;
  text: string;
  microphoneSuspended?: boolean;
  windowsOrigin?: Record<string, unknown>;
  windowsTabGrant?: string;
  mailSelection?: MailSelection;
  visual?: VoiceInputVisual;
}
export type VoiceInputTextReceipt =
  | { type: 'jarvis.voice.input_text.receipt'; clientMessageId: string; status: 'accepted'; messageId: string }
  | {
    type: 'jarvis.voice.input_text.receipt';
    clientMessageId: string;
    status: 'rejected';
    reason: VoiceInputTextRejectionReason;
  };
export declare const voiceInputTextReadySchema: ZodType<VoiceInputTextReady>;
export declare const voiceInputTextSchema: ZodType<VoiceInputText>;
export declare const voiceInputTextIphoneSchema: ZodType<Pick<VoiceInputText, 'type' | 'clientMessageId' | 'text' | 'microphoneSuspended' | 'visual'>>;
export declare const voiceInputTextReceiptSchema: ZodType<VoiceInputTextReceipt>;
export type VoiceReplyUnavailableReason = 'timeout' | 'ambiguous';
export declare const voiceReplyUnavailableReasons: readonly VoiceReplyUnavailableReason[];
export interface VoiceReplyUnavailable {
  type: 'jarvis.voice.reply.unavailable';
  messageId: string;
  reason: VoiceReplyUnavailableReason;
}
export declare const voiceReplyUnavailableSchema: ZodType<VoiceReplyUnavailable>;
export interface VoiceControlReady {
  type: 'jarvis.voice.control.ready';
  workStop: true;
  joins?: true;
}
export declare const voiceControlReadySchema: ZodType<VoiceControlReady>;
export declare function voiceInputTextSchemaFor(
  control?: Pick<VoiceControlReady, 'joins'>,
  options?: { iphone?: boolean },
): ZodType<VoiceInputText & { joins?: string }>;
export interface VoiceWorkActive {
  type: 'jarvis.voice.work.active';
  work: Array<{ callId: string; responseId: string }>;
}
export interface VoiceWorkStop {
  type: 'jarvis.voice.work.stop';
  callId: string;
  responseId?: string;
}
export type VoiceWorkStopStatus = 'stopped' | 'not_running' | 'rejected';
export type VoiceWorkStopRejectionReason = 'invalid' | 'not_ready';
export declare const voiceWorkStopStatuses: readonly VoiceWorkStopStatus[];
export declare const voiceWorkStopRejectionReasons: readonly VoiceWorkStopRejectionReason[];
export type VoiceWorkStopResult =
  | { type: 'jarvis.voice.work.stop.result'; status: 'stopped' | 'not_running'; callId: string; responseId?: string }
  | { type: 'jarvis.voice.work.stop.result'; status: 'rejected'; reason: 'not_ready'; callId: string; responseId?: string }
  | { type: 'jarvis.voice.work.stop.result'; status: 'rejected'; reason: 'invalid' };
export declare const voiceWorkActiveSchema: ZodType<VoiceWorkActive>;
export declare const voiceWorkStopSchema: ZodType<VoiceWorkStop>;
export declare const voiceWorkStopResultSchema: ZodType<VoiceWorkStopResult>;

/** Device receipt evidence for a Windows scroll motion. Field meanings are in `windows-device-receipt.js`. */
export interface WindowsDocumentSource { documentId: string; revision: string }
export interface WindowsStoppedPassage {
  motionId: string;
  tabId: string;
  load: string;
  anchor: { id: string };
  digest: string;
  source?: WindowsDocumentSource;
}
export interface WindowsScrollStartReceipt {
  sessionId: string;
  tabId: string;
  success: true;
  result: { acted: true; action: 'scroll'; scrollState: 'running' };
}
export interface WindowsScrollStopReceipt {
  sessionId: string;
  tabId: string;
  success: true;
  result: { acted: true; action: 'scroll'; scrollState: 'stopped'; stoppedPassage?: WindowsStoppedPassage };
}
/** What the server hands the original Windows session to read a stopped passage again. No address, no text. */
export interface WindowsPassageReference {
  sessionId: string;
  stopId: string;
  motionId: string;
  tabId: string;
  load: string;
  anchor: { id: string };
  digest: string;
  source?: WindowsDocumentSource;
}
export type WindowsPassageResolution = { status: 'resolved'; text: string } | { status: 'unavailable' };
/** The owner's request to carry a stopped passage out of Windows: a `windows-browser` frame answered by one receipt. */
export interface WindowsPassageRequest {
  id: string;
  kind: 'passage';
  tabId: string;
  expiresAt: number;
  grant: string;
  reference: Omit<WindowsPassageReference, 'source'>;
}
export interface WindowsPassageReceipt {
  sessionId: string;
  tabId: string;
  success: true;
  result: WindowsPassageResolution;
}
export type WindowsSourcePassage = {
  status: 'resolved';
  source: WindowsDocumentSource;
  anchor: { id: string };
  text: string;
};
export declare const WINDOWS_PASSAGE_TEXT_LIMIT: 4000;
export declare const windowsStoppedPassageSchema: ZodType<WindowsStoppedPassage>;
export declare const windowsScrollStartReceiptSchema: ZodType<WindowsScrollStartReceipt>;
export declare const windowsScrollStopReceiptSchema: ZodType<WindowsScrollStopReceipt>;
export declare const windowsPassageReferenceSchema: ZodType<WindowsPassageReference>;
export declare const windowsPassageResolutionSchema: ZodType<WindowsPassageResolution>;
export declare const windowsPassageRequestSchema: ZodType<WindowsPassageRequest>;
export declare const windowsPassageReceiptSchema: ZodType<WindowsPassageReceipt>;
export declare const windowsSourcePassageSchema: ZodType<WindowsSourcePassage>;
export declare function readWindowsStoppedPassage(
  value: unknown,
  expected: { sessionId: string; stopId: string; tabId: string; motionId?: string; source?: WindowsDocumentSource },
): WindowsPassageReference | undefined;
