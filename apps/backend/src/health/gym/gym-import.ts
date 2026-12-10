import { createHash } from 'node:crypto';
import type { GymNoteImportApplyResult, GymNoteImportDryRunResult, GymNoteImportResult, WorkoutMuscleGroup, WorkoutSessionType } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { parseLiftCreate, type LiftCreate } from '../lifts/lifts.js';
import type { LiftEntriesStore } from '../lifts/lifts-store.js';
import { muscleGroupsFromLegacySessionType, parseWorkoutCreate, type WorkoutCreate } from './workouts.js';
import type { WorkoutEntriesStore } from './workouts-store.js';

export const gymLogFolder = 'Personal/Health/Gym log';
const gymNotePathPattern = /^Personal\/Health\/Gym log\/(\d{4}-\d{2}-\d{2})-([01]\d|2[0-3])([0-5]\d)-(chest|back|arms|legs|cardio|strength|other)\.md$/u;
const liftPayloadPattern = /^(.+?)\s*·\s*(\d+(?:[.,]\d+)?)\s*kg\s*[×x]\s*(\d+)\s*[×x]\s*(\d+)$/iu;
const dateLinePattern = /^-\s*Date:\s*(\d{4}-\d{2}-\d{2})\s+([01]\d|2[0-3]):([0-5]\d)$/iu;
const sessionLinePattern = /^-\s*Session:\s*(.+)$/iu;
const liftLinePrefix = /^-\s*Lift:\s*(.*)$/iu;
const headingPattern = /^#+\s+\S/u;
const validationUuid = '00000000-0000-4000-8000-000000000000';
const readBatchSize = 8;

type NoteSessionSlug = 'chest' | 'back' | 'arms' | 'legs' | 'cardio' | 'strength' | 'other';

interface NoteSessionMapping {
  readonly sessionType: WorkoutSessionType;
  readonly muscleGroups: readonly WorkoutMuscleGroup[];
  readonly defaultTitle: string | null;
}

const sessionSlugMap: Record<NoteSessionSlug, NoteSessionMapping> = {
  chest: { sessionType: 'chest_triceps_core', muscleGroups: muscleGroupsFromLegacySessionType('chest_triceps_core'), defaultTitle: null },
  back: { sessionType: 'back_biceps_core', muscleGroups: muscleGroupsFromLegacySessionType('back_biceps_core'), defaultTitle: null },
  arms: { sessionType: 'arms_shoulders', muscleGroups: muscleGroupsFromLegacySessionType('arms_shoulders'), defaultTitle: null },
  legs: { sessionType: 'legs_core', muscleGroups: muscleGroupsFromLegacySessionType('legs_core'), defaultTitle: null },
  cardio: { sessionType: 'cardio', muscleGroups: muscleGroupsFromLegacySessionType('cardio'), defaultTitle: null },
  strength: { sessionType: 'other', muscleGroups: [], defaultTitle: 'Strength' },
  other: { sessionType: 'other', muscleGroups: [], defaultTitle: null },
};

const copenhagenFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Copenhagen',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function copenhagenOffsetMs(utcMs: number): number {
  const parts: Record<string, number> = {};
  for (const part of copenhagenFormatter.formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  const localAsUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  return localAsUtc - utcMs;
}

/** Convert an Europe/Copenhagen wall-clock timestamp into an exact UTC ISO-8601 instant. */
export function copenhagenLocalToUtcIso(day: string, hour: string, minute: string): string | null {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const hh = Number(hour);
  const mm = Number(minute);
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || !Number.isSafeInteger(date) ||
      !Number.isSafeInteger(hh) || !Number.isSafeInteger(mm)) {
    return null;
  }
  const naiveUtc = Date.UTC(year, month - 1, date, hh, mm, 0, 0);
  const check = new Date(naiveUtc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    return null;
  }
  const firstOffset = copenhagenOffsetMs(naiveUtc);
  const refinedOffset = copenhagenOffsetMs(naiveUtc - firstOffset);
  return new Date(naiveUtc - refinedOffset).toISOString();
}

export function gymImportKey(owner: string, notePath: string, kind: 'workout' | 'lift', liftIndex?: number): string {
  const payload = liftIndex === undefined
    ? ['gym-note-import', owner.toLowerCase(), notePath, kind]
    : ['gym-note-import', owner.toLowerCase(), notePath, kind, liftIndex];
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export interface ParsedGymNote {
  readonly path: string;
  readonly workout: WorkoutCreate;
  readonly lifts: readonly LiftCreate[];
  readonly unparsedLines: number;
}

export interface GymNoteImportRequest {
  readonly mode: 'dry-run' | 'apply';
  readonly confirm: boolean;
}

export function parseGymNoteImportRequest(body: unknown): { readonly ok: true; readonly value: GymNoteImportRequest } | { readonly ok: false; readonly reason: string } {
  if (body === undefined || body === null) return { ok: true, value: { mode: 'dry-run', confirm: false } };
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'Send a JSON object with mode ("dry-run" or "apply") and optional confirm.' };
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== 'mode' && key !== 'confirm')) {
    return { ok: false, reason: 'Only mode and confirm are accepted for Gym log import.' };
  }
  const mode = record.mode === undefined ? 'dry-run' : record.mode;
  if (mode !== 'dry-run' && mode !== 'apply') {
    return { ok: false, reason: 'Import mode must be "dry-run" or "apply".' };
  }
  const confirm = record.confirm === undefined ? false : record.confirm;
  if (typeof confirm !== 'boolean') {
    return { ok: false, reason: 'confirm must be a boolean.' };
  }
  if (mode === 'apply' && confirm !== true) {
    return { ok: false, reason: 'Applying the Gym log import requires confirm: true.' };
  }
  return { ok: true, value: { mode, confirm } };
}

export function isGymLogNotePath(path: string): boolean {
  return gymNotePathPattern.test(path);
}

/** Parse one Gym log note (`Personal/Health/Gym log/<yyyy-MM-dd>-<HHmm>-<session>.md`). */
export function parseGymLogNote(owner: string, path: string, content: string): ParsedGymNote | null {
  const pathMatch = gymNotePathPattern.exec(path);
  if (!pathMatch) return null;
  const [, day, hour, minute, slug] = pathMatch;
  const performedAt = copenhagenLocalToUtcIso(day!, hour!, minute!);
  if (!performedAt) return null;

  const mapping = sessionSlugMap[slug as NoteSessionSlug];
  const lines = content.replace(/\r\n/gu, '\n').split('\n');

  let index = 0;
  if (lines[0]?.trim() === '---') {
    const closeIndex = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    if (closeIndex !== -1) index = closeIndex + 1;
    else index = 1;
  }

  let unparsedLines = 0;
  let sessionTitleFromBody: string | null = null;
  const lifts: LiftCreate[] = [];

  for (; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    if (headingPattern.test(line)) continue;
    if (dateLinePattern.test(line)) continue;

    const sessionMatch = sessionLinePattern.exec(line);
    if (sessionMatch) {
      const value = sessionMatch[1]!.trim();
      if (!value) {
        unparsedLines += 1;
      } else {
        sessionTitleFromBody = value;
      }
      continue;
    }

    const liftPrefixMatch = liftLinePrefix.exec(line);
    if (liftPrefixMatch) {
      const payload = liftPrefixMatch[1]!.trim();
      const liftMatch = liftPayloadPattern.exec(payload);
      if (!liftMatch) {
        unparsedLines += 1;
        continue;
      }
      const [, exerciseRaw, weightRaw, repsRaw, setsRaw] = liftMatch;
      const weightKg = Number(weightRaw!.replace(',', '.'));
      const reps = Number(repsRaw);
      const sets = Number(setsRaw);
      const parsedLift = parseLiftCreate({
        idempotencyKey: gymImportKey(owner, path, 'lift', lifts.length),
        exerciseName: exerciseRaw!.trim(),
        weightKg,
        reps,
        sets,
        performedAt,
        workoutId: null,
      });
      if (!parsedLift.ok) {
        unparsedLines += 1;
        continue;
      }
      lifts.push(parsedLift.value);
      continue;
    }

    unparsedLines += 1;
  }

  const hasControl = (value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
  };
  const safeBodyTitle = sessionTitleFromBody && sessionTitleFromBody.toLowerCase() !== 'other' &&
    sessionTitleFromBody.length <= 80 && !hasControl(sessionTitleFromBody)
    ? sessionTitleFromBody : null;
  const title = mapping.sessionType === 'other'
    ? (mapping.defaultTitle ?? safeBodyTitle)
    : null;

  const workoutInput: Record<string, unknown> = {
    idempotencyKey: gymImportKey(owner, path, 'workout'),
    sessionType: mapping.sessionType,
    ...(mapping.muscleGroups.length > 0 ? { muscleGroups: [...mapping.muscleGroups] } : {}),
    ...(title ? { title } : {}),
    startedAt: performedAt,
    durationMinutes: null,
    note: null,
  };
  const parsedWorkout = parseWorkoutCreate({ ...workoutInput, idempotencyKey: validationUuid });
  if (!parsedWorkout.ok) return null;

  return {
    path,
    workout: { ...parsedWorkout.value, idempotencyKey: gymImportKey(owner, path, 'workout') },
    lifts,
    unparsedLines,
  };
}

export interface ReadOnlyGymVault {
  tree(signal: AbortSignal): Promise<readonly { path: string }[]>;
  read(path: string, signal: AbortSignal): Promise<{ path: string; content: string } | null>;
}

export interface GymNoteImportDeps {
  readonly owner: string;
  readonly vault: ReadOnlyGymVault;
  readonly workouts: Pick<WorkoutEntriesStore, 'create' | 'existingIdempotencyKeys'>;
  readonly lifts: Pick<LiftEntriesStore, 'create' | 'existingIdempotencyKeys'>;
}

/**
 * One-time idempotent importer from `Personal/Health/Gym log/<yyyy-MM-dd>-<HHmm>-<session>.md`.
 * Read-only on the vault: never modifies or deletes any note.
 */
export async function runGymNoteImport(
  deps: GymNoteImportDeps,
  request: GymNoteImportRequest,
  signal: AbortSignal,
): Promise<GymNoteImportResult> {
  signal.throwIfAborted();
  let paths: readonly { path: string }[];
  try {
    paths = await deps.vault.tree(signal);
  } catch {
    if (signal.aborted) throw signal.reason;
    throw new ToolFailure('Vault listing is unavailable for Gym log import.');
  }

  const matchingPaths = paths
    .map(entry => entry.path)
    .filter(isGymLogNotePath)
    .sort((left, right) => left.localeCompare(right));

  const parsedNotes: ParsedGymNote[] = [];
  let notesRead = 0;
  let unparsedLines = 0;

  for (let offset = 0; offset < matchingPaths.length; offset += readBatchSize) {
    signal.throwIfAborted();
    const batch = matchingPaths.slice(offset, offset + readBatchSize);
    const files = await Promise.all(batch.map(async notePath => {
      try {
        return await deps.vault.read(notePath, signal);
      } catch {
        if (signal.aborted) throw signal.reason;
        throw new ToolFailure('Reading a Gym log note failed during import.');
      }
    }));
    for (const file of files) {
      if (!file) continue;
      notesRead += 1;
      const parsed = parseGymLogNote(deps.owner, file.path, file.content);
      if (parsed) parsedNotes.push(parsed);
      else unparsedLines += 1;
    }
  }

  for (const note of parsedNotes) unparsedLines += note.unparsedLines;

  if (request.mode === 'dry-run') {
    const workoutKeys = parsedNotes.map(note => note.workout.idempotencyKey);
    const liftKeys = parsedNotes.flatMap(note => note.lifts.map(lift => lift.idempotencyKey));
    let existingWorkouts: Set<string>;
    let existingLifts: Set<string>;
    try {
      [existingWorkouts, existingLifts] = await Promise.all([
        deps.workouts.existingIdempotencyKeys(workoutKeys, signal),
        deps.lifts.existingIdempotencyKeys(liftKeys, signal),
      ]);
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Could not check existing training records for dry-run import.');
    }

    let workoutsToCreate = 0;
    let workoutsWithoutMuscleGroups = 0;
    let liftsToCreate = 0;
    let duplicatesSkipped = 0;
    for (const note of parsedNotes) {
      if (existingWorkouts.has(note.workout.idempotencyKey)) {
        duplicatesSkipped += 1;
      } else {
        workoutsToCreate += 1;
        if (note.workout.muscleGroups.length === 0) workoutsWithoutMuscleGroups += 1;
      }
      for (const lift of note.lifts) {
        if (existingLifts.has(lift.idempotencyKey)) duplicatesSkipped += 1;
        else liftsToCreate += 1;
      }
    }

    const dryRun: GymNoteImportDryRunResult = {
      mode: 'dry-run',
      notesRead,
      workoutsToCreate,
      workoutsWithoutMuscleGroups,
      liftsToCreate,
      unparsedLines,
      duplicatesSkipped,
    };
    return dryRun;
  }

  if (request.confirm !== true) {
    throw new ToolRefusal('Applying the Gym log import requires confirm: true.');
  }

  let workoutsCreated = 0;
  let liftsCreated = 0;
  let duplicatesSkipped = 0;

  for (const note of parsedNotes) {
    signal.throwIfAborted();
    const workoutResult = await deps.workouts.create(note.workout, signal);
    if (workoutResult.replayed) duplicatesSkipped += 1;
    else workoutsCreated += 1;

    const workoutId = workoutResult.entry.deletedAt === null ? workoutResult.entry.id : null;
    for (const lift of note.lifts) {
      signal.throwIfAborted();
      const liftResult = await deps.lifts.create({ ...lift, workoutId }, signal);
      if (liftResult.replayed) duplicatesSkipped += 1;
      else liftsCreated += 1;
    }
  }

  const applied: GymNoteImportApplyResult = {
    mode: 'apply',
    notesRead,
    workoutsCreated,
    liftsCreated,
    unparsedLines,
    duplicatesSkipped,
  };
  return applied;
}
