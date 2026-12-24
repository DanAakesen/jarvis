import {
  isWorkoutHistoryDays, isWorkoutMuscleGroup, workoutHistoryDays, workoutHistoryDefaultLimit, workoutHistoryMaxLimit,
  workoutMuscleGroups, workoutSessionTypes,
  type WorkoutHistoryDays, type WorkoutMuscleGroup, type WorkoutSessionType,
} from '@jarvis/contracts';

export {
  isWorkoutHistoryDays, isWorkoutMuscleGroup, workoutHistoryDays, workoutHistoryDefaultLimit, workoutHistoryMaxLimit,
  workoutMuscleGroups, workoutSessionTypes,
};
export type { WorkoutHistoryDays, WorkoutMuscleGroup, WorkoutSessionType };
export type VaultState = 'synced' | 'pending';

export interface WorkoutEntry {
  readonly id: string;
  readonly sessionType: WorkoutSessionType;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly title: string | null;
  readonly startedAt: string;
  readonly gymDay: string;
  readonly durationMinutes: number | null;
  readonly note: string | null;
  readonly deletedAt: string | null;
  readonly updatedAt: string;
  readonly revision: number;
  readonly vaultSyncedRevision: number | null;
  /** Apple Watch workout the owner linked to this entry, if any. */
  readonly appleWorkoutId?: string | null;
}

export interface WorkoutCreate {
  readonly idempotencyKey: string;
  readonly sessionType: WorkoutSessionType;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly title: string | null;
  readonly startedAt: string;
  readonly durationMinutes: number | null;
  readonly note: string | null;
}

export interface WorkoutPatch {
  readonly sessionType?: WorkoutSessionType;
  readonly muscleGroups?: readonly WorkoutMuscleGroup[];
  readonly title?: string | null;
  readonly durationMinutes?: number | null;
  readonly note?: string | null;
}

export type WorkoutParse =
  | { readonly ok: true; readonly value: WorkoutCreate }
  | { readonly ok: false; readonly reason: string };
export type WorkoutPatchParse =
  | { readonly ok: true; readonly patch: WorkoutPatch }
  | { readonly ok: false; readonly reason: string };
export type MuscleGroupsParse =
  | { readonly ok: true; readonly groups: readonly WorkoutMuscleGroup[] }
  | { readonly ok: false; readonly reason: string };

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const createKeys = ['idempotencyKey', 'muscleGroups', 'sessionType', 'title', 'startedAt', 'durationMinutes', 'note'];
const patchKeys = ['muscleGroups', 'sessionType', 'title', 'durationMinutes', 'note'];
const noteReason = 'Note must be one line of at most 500 characters.';
const titleReason = 'Title must contain 1 to 80 characters and is only used for the Other session type.';

const muscleGroupOrder = new Map<WorkoutMuscleGroup, number>(
  workoutMuscleGroups.map((group, index) => [group, index]),
);

const legacySessionMuscleGroups: Readonly<Record<WorkoutSessionType, readonly WorkoutMuscleGroup[]>> = {
  chest_triceps_core: ['Chest', 'Triceps', 'Core'],
  back_biceps_core: ['Back', 'Biceps', 'Core'],
  arms_shoulders: ['Shoulders', 'Biceps', 'Triceps'],
  legs_core: ['Core', 'Glutes', 'Quads', 'Hamstrings', 'Calves'],
  cardio: ['Cardio'],
  other: [],
};

const legGroups = new Set<WorkoutMuscleGroup>(['Glutes', 'Quads', 'Hamstrings', 'Calves']);
const armShoulderGroups = new Set<WorkoutMuscleGroup>(['Shoulders', 'Biceps', 'Triceps', 'Forearms']);

/** Order muscle groups according to the fixed canonical list. */
export function canonicalizeMuscleGroups(groups: readonly WorkoutMuscleGroup[]): WorkoutMuscleGroup[] {
  return [...new Set(groups)].sort((left, right) => (muscleGroupOrder.get(left) ?? 99) - (muscleGroupOrder.get(right) ?? 99));
}

/** Map a legacy session_type value to its muscle groups when a row has no stored muscle group rows. */
export function muscleGroupsFromLegacySessionType(sessionType: WorkoutSessionType): WorkoutMuscleGroup[] {
  return [...legacySessionMuscleGroups[sessionType]];
}

/** Return replacement muscle groups for a PATCH, or undefined to preserve stored groups. */
export function patchedMuscleGroups(
  patch: WorkoutPatch,
  previousSessionType: WorkoutSessionType,
): WorkoutMuscleGroup[] | undefined {
  if (patch.muscleGroups !== undefined) return canonicalizeMuscleGroups(patch.muscleGroups);
  if (patch.sessionType !== undefined && patch.sessionType !== previousSessionType) {
    return muscleGroupsFromLegacySessionType(patch.sessionType);
  }
  return undefined;
}

/** Return legacy session_type values that imply the given muscle group on older rows without muscle group rows. */
export function legacySessionTypesForMuscleGroup(group: WorkoutMuscleGroup): WorkoutSessionType[] {
  return workoutSessionTypes.filter(type => legacySessionMuscleGroups[type].includes(group));
}

/** Derive a legacy session_type for old clients and SQL compatibility from a workout's muscle groups. */
export function deriveSessionTypeFromMuscleGroups(groups: readonly WorkoutMuscleGroup[]): WorkoutSessionType {
  if (groups.length === 1 && groups[0] === 'Cardio') return 'cardio';
  if (groups.includes('Chest')) return 'chest_triceps_core';
  if (groups.includes('Back')) return 'back_biceps_core';
  if (groups.some(group => legGroups.has(group))) return 'legs_core';
  if (groups.some(group => armShoulderGroups.has(group))) return 'arms_shoulders';
  return 'other';
}

export function parseMuscleGroups(value: unknown): MuscleGroupsParse {
  if (!Array.isArray(value) || value.length < 1 || value.length > workoutMuscleGroups.length) {
    return { ok: false, reason: 'Choose at least one muscle group.' };
  }
  const seen = new Set<WorkoutMuscleGroup>();
  const parsed: WorkoutMuscleGroup[] = [];
  for (const item of value) {
    if (!isWorkoutMuscleGroup(item)) {
      return { ok: false, reason: 'Muscle group is not supported.' };
    }
    if (seen.has(item)) {
      return { ok: false, reason: 'Muscle groups must not contain duplicates.' };
    }
    seen.add(item);
    parsed.push(item);
  }
  return { ok: true, groups: canonicalizeMuscleGroups(parsed) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasControlCharacters(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseText(value: unknown, max: number): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string' || hasControlCharacters(value)) return undefined;
  const text = value.trim();
  if (text.length > max) return undefined;
  return text.length === 0 ? null : text;
}

function parseDuration(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 1440 ? value : undefined;
}

export function isSessionType(value: unknown): value is WorkoutSessionType {
  return typeof value === 'string' && (workoutSessionTypes as readonly string[]).includes(value);
}

function parseStartedAt(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64 || !timestamp.test(value)) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const day = value.slice(0, 10);
  if (day.startsWith('0000-') || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) return null;
  return new Date(time).toISOString();
}

export function parseWorkoutCreate(value: unknown, now: () => number = Date.now): WorkoutParse {
  if (!isRecord(value) || Object.keys(value).some(key => !createKeys.includes(key)) ||
      !uuid.test(String(value.idempotencyKey ?? ''))) {
    return { ok: false, reason: 'Send an idempotency key and valid workout values.' };
  }
  let sessionType: WorkoutSessionType;
  let muscleGroups: readonly WorkoutMuscleGroup[];
  if ('muscleGroups' in value && value.muscleGroups !== undefined) {
    const checkedGroups = parseMuscleGroups(value.muscleGroups);
    if (!checkedGroups.ok) return checkedGroups;
    muscleGroups = checkedGroups.groups;
    if ('sessionType' in value && value.sessionType !== undefined) {
      if (!isSessionType(value.sessionType)) return { ok: false, reason: 'Session type is not supported.' };
      sessionType = value.sessionType;
    } else {
      sessionType = deriveSessionTypeFromMuscleGroups(muscleGroups);
    }
  } else if ('sessionType' in value && value.sessionType !== undefined) {
    if (!isSessionType(value.sessionType)) return { ok: false, reason: 'Session type is not supported.' };
    sessionType = value.sessionType;
    muscleGroups = muscleGroupsFromLegacySessionType(sessionType);
  } else {
    return { ok: false, reason: 'Choose at least one muscle group.' };
  }
  const title = value.title === undefined ? null : parseText(value.title, 80);
  if (title === undefined || title !== null && sessionType !== 'other') return { ok: false, reason: titleReason };
  const note = value.note === undefined ? null : parseText(value.note, 500);
  if (note === undefined) return { ok: false, reason: noteReason };
  const durationMinutes = value.durationMinutes === undefined ? null : parseDuration(value.durationMinutes);
  if (durationMinutes === undefined) return { ok: false, reason: 'Duration must be a whole number of minutes from 1 to 1440.' };
  const startedAt = value.startedAt === undefined ? new Date(now()).toISOString() : parseStartedAt(value.startedAt);
  if (!startedAt) return { ok: false, reason: 'Start time must be a valid ISO timestamp.' };
  return {
    ok: true,
    value: {
      idempotencyKey: String(value.idempotencyKey).toLowerCase(), sessionType, muscleGroups,
      title, startedAt, durationMinutes, note,
    },
  };
}

export function parseWorkoutPatch(value: unknown): WorkoutPatchParse {
  if (!isRecord(value) || Object.keys(value).length === 0 || Object.keys(value).some(key => !patchKeys.includes(key))) {
    return { ok: false, reason: 'Send one or more valid workout fields to update.' };
  }
  const patch: { -readonly [Key in keyof WorkoutPatch]?: WorkoutPatch[Key] } = {};
  if ('muscleGroups' in value) {
    const checkedGroups = parseMuscleGroups(value.muscleGroups);
    if (!checkedGroups.ok) return checkedGroups;
    patch.muscleGroups = checkedGroups.groups;
    if (!('sessionType' in value)) {
      patch.sessionType = deriveSessionTypeFromMuscleGroups(checkedGroups.groups);
    }
  }
  if ('sessionType' in value) {
    if (!isSessionType(value.sessionType)) return { ok: false, reason: 'Session type is not supported.' };
    patch.sessionType = value.sessionType;
  }
  if ('title' in value) {
    const title = parseText(value.title, 80);
    if (title === undefined || title !== null && patch.sessionType !== undefined && patch.sessionType !== 'other') {
      return { ok: false, reason: titleReason };
    }
    patch.title = title;
  }
  if ('durationMinutes' in value) {
    const duration = parseDuration(value.durationMinutes);
    if (duration === undefined) return { ok: false, reason: 'Duration must be a whole number of minutes from 1 to 1440.' };
    patch.durationMinutes = duration;
  }
  if ('note' in value) {
    const note = parseText(value.note, 500);
    if (note === undefined) return { ok: false, reason: noteReason };
    patch.note = note;
  }
  return { ok: true, patch };
}

export function presentWorkoutEntry(entry: WorkoutEntry) {
  return {
    id: entry.id,
    sessionType: entry.sessionType,
    muscleGroups: [...entry.muscleGroups],
    title: entry.title,
    startedAt: entry.startedAt,
    durationMinutes: entry.durationMinutes,
    note: entry.note,
    deletedAt: entry.deletedAt,
    updatedAt: entry.updatedAt,
    revision: entry.revision,
    appleWorkoutId: entry.appleWorkoutId ?? null,
    // The database is the sole training store; keep the legacy field as 'synced' for installed clients.
    vault: 'synced' as const,
  };
}
