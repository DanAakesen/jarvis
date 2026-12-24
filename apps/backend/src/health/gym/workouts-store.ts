import sql from 'mssql';
import type { FastifyRequest } from 'fastify';
import { healthQuerySources, workoutHistoryDays, workoutHistoryMaxLimit, type WorkoutLinkCandidate } from '@jarvis/contracts';
import { ToolFailure, ToolRefusal } from '../../core/tool-registry.js';
import { databaseReadRequest } from '../../database/wake-retry.js';
import { dayKey } from '../../proactive/time.js';
import { resolveHealthBrowserOwner, resolveHealthConversationOwner } from '../owner.js';
import { addDays, appleName, workoutKcal } from '../progress/model.js';
import type { HealthChanges } from '../revisions.js';
import {
  canonicalizeMuscleGroups, isSessionType, isWorkoutMuscleGroup, legacySessionTypesForMuscleGroup,
  muscleGroupsFromLegacySessionType, parseWorkoutPatch, patchedMuscleGroups, presentWorkoutEntry,
  type WorkoutCreate, type WorkoutEntry, type WorkoutMuscleGroup, type WorkoutPatch,
} from './workouts.js';

interface StoredRow {
  id: string;
  session_type: string;
  title: string | null;
  started_at: Date | string;
  gym_day: string;
  duration_minutes: number | null;
  note: string | null;
  deleted_at: Date | string | null;
  updated_at: Date | string;
  revision: number | string;
  vault_synced_revision: number | string | null;
  muscle_groups_csv?: string | null;
  apple_workout_id?: string | null;
}

interface WatchRow {
  id: string;
  day: string;
  workout_type: string | null;
  activity_identifier: string | null;
  start_at: string | null;
  duration_seconds: number | null;
  active_energy_value: number | null;
  active_energy_unit: string | null;
  avg_heart_rate: number | null;
}

/** The Watch workout already belongs to another logged session. */
export class WorkoutLinkConflict extends ToolRefusal {}

const maxLinkCandidates = 20;

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const maxWorkoutHistoryDays = Math.max(...workoutHistoryDays);
const rowFields = 'w.id, w.session_type, w.title, w.started_at, w.gym_day, w.duration_minutes, w.note, w.deleted_at, w.updated_at, w.revision, w.vault_synced_revision';
const muscleGroupsSubquery = `(SELECT STRING_AGG(mg.muscle_group, ',') FROM daily.workout_entry_muscle_groups mg WHERE mg.workout_id = w.id) AS muscle_groups_csv`;
const bareRowFields = 'id, session_type, title, started_at, gym_day, duration_minutes, note, deleted_at, updated_at, revision, vault_synced_revision';
const insertedFields = bareRowFields.split(', ').map(field => `INSERTED.${field}`).join(', ');
const linkSubquery = `(SELECT l.apple_workout_id FROM daily.workout_links l WHERE l.workout_id = w.id AND l.owner_object_id = w.owner_object_id) AS apple_workout_id`;
const selectIdempotent = `SELECT ${rowFields}, ${muscleGroupsSubquery}, ${linkSubquery} FROM daily.workout_entries w WITH (UPDLOCK, HOLDLOCK)
  WHERE w.owner_object_id = @owner AND w.idempotency_key = @idempotencyKey;`;
const selectEntry = `SELECT ${rowFields}, ${muscleGroupsSubquery}, ${linkSubquery} FROM daily.workout_entries w
  WHERE w.owner_object_id = @owner AND w.id = @id AND w.deleted_at IS NULL;`;
const lockEntry = selectEntry.replace('FROM daily.workout_entries w', 'FROM daily.workout_entries w WITH (UPDLOCK, HOLDLOCK)');
const selectWatchWorkout = `SELECT id, CONVERT(char(10), workout_date, 23) AS day FROM daily.health_workouts
  WHERE owner_object_id = @owner AND id = @appleWorkoutId;`;
const selectWatchLink = `SELECT l.workout_id, e.deleted_at FROM daily.workout_links l WITH (UPDLOCK, HOLDLOCK)
  JOIN daily.workout_entries e ON e.id = l.workout_id
  WHERE l.owner_object_id = @owner AND l.apple_workout_id = @appleWorkoutId;`;
const selectCandidates = `SELECT h.id, CONVERT(char(10), h.workout_date, 23) AS day, h.workout_type, h.activity_identifier, h.start_at,
    h.duration_seconds, h.active_energy_value, h.active_energy_unit, h.avg_heart_rate
  FROM daily.health_workouts h
  WHERE h.owner_object_id = @owner AND h.workout_date BETWEEN @from AND @to
    AND NOT EXISTS (SELECT 1 FROM daily.workout_links l JOIN daily.workout_entries e ON e.id = l.workout_id
      WHERE l.owner_object_id = h.owner_object_id AND l.apple_workout_id = h.id AND e.deleted_at IS NULL AND e.id <> @id);`;
const deleteLink = `DELETE FROM daily.workout_links WHERE owner_object_id = @owner AND workout_id = @id;`;
const selectLinkedWorkout = `SELECT apple_workout_id FROM daily.workout_links WHERE owner_object_id = @owner AND workout_id = @id;`;
const insertLink = `INSERT INTO daily.workout_links (workout_id, owner_object_id, apple_workout_id) VALUES (@id, @owner, @appleWorkoutId);`;
const insertEntry = `INSERT INTO daily.workout_entries
  (owner_object_id, session_type, title, started_at, gym_day, duration_minutes, note, idempotency_key)
  OUTPUT ${insertedFields}
  VALUES (@owner, @type, @title, @startedAt, @gymDay, @duration, @note, @idempotencyKey);`;
const insertMuscleGroup = `INSERT INTO daily.workout_entry_muscle_groups (workout_id, muscle_group) VALUES (@workoutId, @muscleGroup);`;
const deleteMuscleGroups = `DELETE FROM daily.workout_entry_muscle_groups WHERE workout_id = @workoutId;`;
const selectMuscleGroups = `SELECT muscle_group FROM daily.workout_entry_muscle_groups WHERE workout_id = @workoutId;`;
const deleteEntry = `UPDATE daily.workout_entries
  SET deleted_at = SYSUTCDATETIME(), updated_at = SYSUTCDATETIME(), revision = revision + 1
  OUTPUT ${insertedFields}
  WHERE owner_object_id = @owner AND id = @id AND deleted_at IS NULL;`;

function stamp(value: Date | string | null): string | null {
  if (value === null) return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function decodeMuscleGroups(csv: string | null | undefined, sessionType: WorkoutEntry['sessionType']): WorkoutMuscleGroup[] {
  if (typeof csv === 'string' && csv.length > 0) {
    const parts = csv.split(',');
    if (parts.some(part => !isWorkoutMuscleGroup(part))) throw new Error('Stored workout muscle group is invalid');
    return canonicalizeMuscleGroups(parts as WorkoutMuscleGroup[]);
  }
  return muscleGroupsFromLegacySessionType(sessionType);
}

function decode(row: StoredRow, explicitGroups?: readonly WorkoutMuscleGroup[]): WorkoutEntry {
  const startedAt = stamp(row.started_at);
  const updatedAt = stamp(row.updated_at);
  const revision = Number(row.revision);
  const synced = row.vault_synced_revision === null || row.vault_synced_revision === undefined ? null : Number(row.vault_synced_revision);
  if (!uuidPattern.test(row.id) || !isSessionType(row.session_type) ||
      row.title !== null && (typeof row.title !== 'string' || row.title.length < 1 || row.title.length > 80 || row.session_type !== 'other') ||
      startedAt === null || !updatedAt || typeof row.gym_day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(row.gym_day) ||
      row.duration_minutes !== null && (!Number.isSafeInteger(row.duration_minutes) || row.duration_minutes < 1 || row.duration_minutes > 1440) ||
      row.note !== null && (typeof row.note !== 'string' || row.note.length > 500) ||
      !Number.isSafeInteger(revision) || revision < 1 || synced !== null && !Number.isSafeInteger(synced)) {
    throw new Error('Stored workout entry is invalid');
  }
  const muscleGroups = explicitGroups ? canonicalizeMuscleGroups(explicitGroups) : decodeMuscleGroups(row.muscle_groups_csv, row.session_type);
  return {
    id: row.id.toLowerCase(), sessionType: row.session_type, muscleGroups, title: row.title, startedAt, gymDay: row.gym_day,
    durationMinutes: row.duration_minutes, note: row.note, deletedAt: stamp(row.deleted_at), updatedAt, revision,
    vaultSyncedRevision: synced, appleWorkoutId: row.apple_workout_id ?? null,
  };
}

function bindOwner(request: sql.Request, owner: string): sql.Request {
  return request.input('owner', sql.UniqueIdentifier, owner);
}

async function run<Row = StoredRow>(request: sql.Request, command: string, signal: AbortSignal) {
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    return await request.query<Row>(command);
  } finally { signal.removeEventListener('abort', cancel); }
}

async function writeMuscleGroups(transaction: sql.Transaction, workoutId: string, groups: readonly WorkoutMuscleGroup[], signal: AbortSignal) {
  for (const group of groups) {
    await run(transaction.request()
      .input('workoutId', sql.UniqueIdentifier, workoutId)
      .input('muscleGroup', sql.VarChar(20), group), insertMuscleGroup, signal);
  }
}

export class WorkoutEntriesStore {
  private constructor(
    private readonly pool: sql.ConnectionPool,
    private readonly owner: string,
    private readonly changes: HealthChanges,
  ) {}

  static forRequest(pool: sql.ConnectionPool, request: FastifyRequest, changes: HealthChanges): WorkoutEntriesStore {
    const owner = resolveHealthBrowserOwner(request);
    if (!uuidPattern.test(owner)) throw new TypeError('Invalid Health owner');
    return new WorkoutEntriesStore(pool, owner.toLowerCase(), changes);
  }

  /** The tool handler verifies the current owner conversation before mutations. */
  static forConversation(pool: sql.ConnectionPool, request: FastifyRequest, changes: HealthChanges): WorkoutEntriesStore {
    const owner = resolveHealthConversationOwner(request);
    if (!uuidPattern.test(owner)) throw new TypeError('Invalid Health owner');
    return new WorkoutEntriesStore(pool, owner.toLowerCase(), changes);
  }

  /** Server-side jobs act for the configured owner only. */
  static forOwner(pool: sql.ConnectionPool, owner: string, changes: HealthChanges): WorkoutEntriesStore {
    if (!uuidPattern.test(owner)) throw new TypeError('Invalid Health owner');
    return new WorkoutEntriesStore(pool, owner.toLowerCase(), changes);
  }

  async history(options: { readonly limit: number; readonly days?: number; readonly muscleGroup?: WorkoutMuscleGroup }, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > workoutHistoryMaxLimit ||
        options.days !== undefined && (!Number.isSafeInteger(options.days) || options.days < 1 || options.days > maxWorkoutHistoryDays) ||
        options.muscleGroup !== undefined && !isWorkoutMuscleGroup(options.muscleGroup)) {
      throw new TypeError('Invalid workout history options');
    }
    const request = bindOwner(databaseReadRequest(this.pool), this.owner)
      .input('take', sql.Int, options.limit + 1);
    let sinceFilter = '';
    if (options.days !== undefined) {
      request.input('since', sql.DateTime2(3), new Date(Date.now() - options.days * 86_400_000));
      sinceFilter = ' AND w.started_at >= @since';
    }
    let groupFilter = '';
    if (options.muscleGroup !== undefined) {
      request.input('muscleGroup', sql.VarChar(20), options.muscleGroup);
      const legacyTypes = legacySessionTypesForMuscleGroup(options.muscleGroup);
      const legacyClause = legacyTypes.length > 0
        ? ` OR (w.session_type IN (${legacyTypes.map((_, i) => `@legacy${i}`).join(', ')}) AND NOT EXISTS (SELECT 1 FROM daily.workout_entry_muscle_groups any_mg WHERE any_mg.workout_id = w.id))`
        : '';
      legacyTypes.forEach((type, index) => request.input(`legacy${index}`, sql.VarChar(24), type));
      groupFilter = ` AND (EXISTS (SELECT 1 FROM daily.workout_entry_muscle_groups mg WHERE mg.workout_id = w.id AND mg.muscle_group = @muscleGroup)${legacyClause})`;
    }
    const command = `SELECT TOP (@take) ${rowFields}, ${muscleGroupsSubquery}, ${linkSubquery} FROM daily.workout_entries w
      WHERE w.owner_object_id = @owner AND w.deleted_at IS NULL${sinceFilter}${groupFilter}
      ORDER BY w.started_at DESC, w.id DESC;`;
    try {
      const rows = (await run(request, command, signal)).recordset;
      const hasMore = rows.length > options.limit;
      return {
        items: rows.slice(0, options.limit).map(row => decode(row)).map(presentWorkoutEntry),
        hasMore,
      };
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Workout history is unavailable.');
    }
  }

  async create(value: WorkoutCreate, signal: AbortSignal): Promise<{ entry: ReturnType<typeof presentWorkoutEntry>; replayed: boolean }> {
    signal.throwIfAborted();
    const transaction = new sql.Transaction(this.pool);
    let created = false;
    let entry: WorkoutEntry;
    try {
      await transaction.begin();
      const existing = (await run(bindOwner(transaction.request(), this.owner)
        .input('idempotencyKey', sql.UniqueIdentifier, value.idempotencyKey), selectIdempotent, signal)).recordset[0];
      if (existing) {
        entry = decode(existing);
      } else {
        const inserted = (await run(bindOwner(transaction.request(), this.owner)
          .input('idempotencyKey', sql.UniqueIdentifier, value.idempotencyKey)
          .input('type', sql.VarChar(24), value.sessionType)
          .input('title', sql.NVarChar(80), value.title)
          .input('startedAt', sql.DateTime2(3), new Date(value.startedAt))
          .input('gymDay', sql.Char(10), dayKey(new Date(value.startedAt)))
          .input('duration', sql.Int, value.durationMinutes)
          .input('note', sql.NVarChar(500), value.note), insertEntry, signal)).recordset[0];
        if (!inserted) throw new Error('Workout insert returned no row');
        const groups = canonicalizeMuscleGroups(value.muscleGroups);
        await writeMuscleGroups(transaction, inserted.id, groups, signal);
        entry = decode(inserted, groups);
        created = true;
      }
      signal.throwIfAborted();
      await transaction.commit();
    } catch {
      try { await transaction.rollback(); } catch { /* Preserve the sanitized failure. */ }
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Workout could not be saved. Check history before retrying.');
    }
    if (created) this.changes.publish({ owner: this.owner, sources: [healthQuerySources.lifts] });
    return { entry: presentWorkoutEntry(entry), replayed: !created };
  }

  async update(id: string, patch: WorkoutPatch, signal: AbortSignal) {
    signal.throwIfAborted();
    const checked = parseWorkoutPatch(patch);
    if (!checked.ok || !uuidPattern.test(id)) throw new TypeError('A workout update must include a valid entry and patch');
    const transaction = new sql.Transaction(this.pool);
    let entry: WorkoutEntry | null = null;
    try {
      await transaction.begin();
      const changes: string[] = [];
      const request = bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, id);
      const { sessionType, title, durationMinutes, note } = checked.patch;
      if (sessionType !== undefined) {
        changes.push('session_type = @type');
        request.input('type', sql.VarChar(24), sessionType);
      }
      if (sessionType !== undefined && sessionType !== 'other') changes.push('title = NULL');
      else if (title !== undefined) {
        changes.push(sessionType === 'other' ? 'title = @title' : `title = CASE WHEN session_type = 'other' THEN @title ELSE NULL END`);
        request.input('title', sql.NVarChar(80), title);
      }
      if (durationMinutes !== undefined) {
        changes.push('duration_minutes = @duration');
        request.input('duration', sql.Int, durationMinutes);
      }
      if (note !== undefined) {
        changes.push('note = @note');
        request.input('note', sql.NVarChar(500), note);
      }
      changes.push('updated_at = SYSUTCDATETIME()', 'revision = revision + 1');
      const command = `UPDATE daily.workout_entries SET ${changes.join(', ')}
        OUTPUT ${insertedFields}, DELETED.session_type AS previous_session_type
        WHERE owner_object_id = @owner AND id = @id AND deleted_at IS NULL;`;
      const row = (await run<StoredRow & { previous_session_type?: string }>(request, command, signal)).recordset[0];
      if (row) {
        if (!isSessionType(row.previous_session_type)) throw new Error('Stored workout entry is invalid');
        const nextGroups = patchedMuscleGroups(checked.patch, row.previous_session_type);
        row.apple_workout_id = (await run<{ apple_workout_id: string }>(
          bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, row.id), selectLinkedWorkout, signal,
        )).recordset[0]?.apple_workout_id ?? null;
        if (nextGroups !== undefined) {
          await run(transaction.request().input('workoutId', sql.UniqueIdentifier, row.id), deleteMuscleGroups, signal);
          await writeMuscleGroups(transaction, row.id, nextGroups, signal);
          entry = decode(row, nextGroups);
        } else {
          const groupRows = (await run<{ muscle_group: string }>(
            transaction.request().input('workoutId', sql.UniqueIdentifier, row.id), selectMuscleGroups, signal,
          )).recordset;
          const csv = groupRows.map(item => item.muscle_group).join(',');
          entry = decode({ ...row, muscle_groups_csv: csv || null });
        }
      }
      signal.throwIfAborted();
      await transaction.commit();
    } catch {
      try { await transaction.rollback(); } catch { /* Preserve the sanitized failure. */ }
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Workout could not be updated.');
    }
    if (!entry) return null;
    this.changes.publish({ owner: this.owner, sources: [healthQuerySources.lifts] });
    return presentWorkoutEntry(entry);
  }

  async delete(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!uuidPattern.test(id)) throw new TypeError('Invalid workout id');
    let entry: WorkoutEntry | null;
    try {
      const row = (await run(bindOwner(databaseReadRequest(this.pool), this.owner)
        .input('id', sql.UniqueIdentifier, id), deleteEntry, signal)).recordset[0];
      if (row) {
        const groupRows = (await run<{ muscle_group: string }>(
          databaseReadRequest(this.pool).input('workoutId', sql.UniqueIdentifier, row.id), selectMuscleGroups, signal,
        )).recordset;
        const csv = groupRows.map(item => item.muscle_group).join(',');
        entry = decode({ ...row, muscle_groups_csv: csv || null });
      } else {
        entry = null;
      }
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Workout could not be deleted.');
    }
    if (!entry) return null;
    this.changes.publish({ owner: this.owner, sources: [healthQuerySources.lifts] });
    return presentWorkoutEntry(entry);
  }

  /**
   * Explicitly link a logged session to one synced Apple Watch workout, replacing its current link. Sharing a day only
   * bounds what can be chosen; a link is never saved from time alone.
   */
  async link(id: string, appleWorkoutId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!uuidPattern.test(id) || !appleWorkoutId || appleWorkoutId.length > 256) throw new TypeError('Invalid workout link');
    const transaction = new sql.Transaction(this.pool);
    const request = () => bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, id)
      .input('appleWorkoutId', sql.NVarChar(256), appleWorkoutId);
    let entry: WorkoutEntry | null;
    let changed = false;
    try {
      await transaction.begin();
      const row = (await run(request(), lockEntry, signal)).recordset[0];
      // Reread under the lock: the locking statement's own link column can predate a relink it waited for.
      if (row) {
        row.apple_workout_id = (await run<{ apple_workout_id: string }>(request(), selectLinkedWorkout, signal))
          .recordset[0]?.apple_workout_id ?? null;
      }
      if (row && row.apple_workout_id !== appleWorkoutId) {
        const watch = (await run<{ id: string; day: string }>(request(), selectWatchWorkout, signal)).recordset[0];
        if (!watch) throw new ToolRefusal('That Watch workout is not synced yet. Sync Apple Health, then link it.');
        if (watch.day < addDays(row.gym_day, -1) || watch.day > addDays(row.gym_day, 1)) {
          throw new ToolRefusal('Only a Watch workout from the same day or the day next to it can be linked.');
        }
        const taken = (await run<{ workout_id: string; deleted_at: Date | null }>(request(), selectWatchLink, signal)).recordset[0];
        if (taken && taken.workout_id.toLowerCase() !== id.toLowerCase()) {
          if (taken.deleted_at === null) {
            throw new WorkoutLinkConflict('That Watch workout is linked to another session. Unlink it there first.');
          }
          await run(bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, taken.workout_id), deleteLink, signal);
        }
        await run(request(), deleteLink, signal);
        await run(bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, id)
          .input('appleWorkoutId', sql.NVarChar(256), watch.id), insertLink, signal);
        row.apple_workout_id = watch.id;
        changed = true;
      }
      entry = row ? decode(row) : null;
      signal.throwIfAborted();
      await transaction.commit();
    } catch (error) {
      try { await transaction.rollback(); } catch { /* Preserve the sanitized failure. */ }
      if (signal.aborted) throw signal.reason;
      if (error instanceof ToolRefusal) throw error;
      throw new ToolFailure('Workout could not be linked.');
    }
    if (changed) this.publishLink();
    return entry ? presentWorkoutEntry(entry) : null;
  }

  async unlink(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!uuidPattern.test(id)) throw new TypeError('Invalid workout id');
    const transaction = new sql.Transaction(this.pool);
    const request = () => bindOwner(transaction.request(), this.owner).input('id', sql.UniqueIdentifier, id);
    let entry: WorkoutEntry | null;
    let changed = false;
    try {
      await transaction.begin();
      const row = (await run(request(), lockEntry, signal)).recordset[0];
      if (row) {
        changed = (await run(request(), selectLinkedWorkout, signal)).recordset.length > 0;
        if (changed) await run(request(), deleteLink, signal);
        row.apple_workout_id = null;
      }
      entry = row ? decode(row) : null;
      signal.throwIfAborted();
      await transaction.commit();
    } catch {
      try { await transaction.rollback(); } catch { /* Preserve the sanitized failure. */ }
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Workout could not be unlinked.');
    }
    if (changed) this.publishLink();
    return entry ? presentWorkoutEntry(entry) : null;
  }

  /** Synced Watch workouts on the session's day or the days next to it that no other session holds, closest first. */
  async linkCandidates(id: string, signal: AbortSignal): Promise<WorkoutLinkCandidate[] | null> {
    signal.throwIfAborted();
    if (!uuidPattern.test(id)) throw new TypeError('Invalid workout id');
    const request = () => bindOwner(databaseReadRequest(this.pool), this.owner).input('id', sql.UniqueIdentifier, id);
    try {
      const row = (await run(request(), selectEntry, signal)).recordset[0];
      if (!row) return null;
      const entry = decode(row);
      const rows = (await run<WatchRow>(request()
        .input('from', sql.Char(10), addDays(entry.gymDay, -1))
        .input('to', sql.Char(10), addDays(entry.gymDay, 1)), selectCandidates, signal)).recordset;
      const distance = (startAt: string | null) => {
        const value = Math.abs(Date.parse(startAt ?? '') - Date.parse(entry.startedAt));
        return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
      };
      return rows.sort((a, b) => distance(a.start_at) - distance(b.start_at) || a.id.localeCompare(b.id))
        .slice(0, maxLinkCandidates)
        .map(watch => ({
          appleWorkoutId: watch.id,
          name: appleName(watch),
          date: watch.day,
          startedAt: stamp(watch.start_at),
          durationMinutes: typeof watch.duration_seconds === 'number' ? Math.round(watch.duration_seconds / 60) : null,
          activeKcal: workoutKcal(watch),
          averageHeartRate: typeof watch.avg_heart_rate === 'number' ? Math.round(watch.avg_heart_rate) : null,
          linked: watch.id === entry.appleWorkoutId,
        }));
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('Watch workouts are unavailable.');
    }
  }

  private publishLink() {
    this.changes.publish({ owner: this.owner, sources: [healthQuerySources.lifts, healthQuerySources.workouts] });
  }

  /** Read-only existence check used by the one-time Gym log note importer dry run. */
  async existingIdempotencyKeys(keys: readonly string[], signal: AbortSignal): Promise<Set<string>> {
    signal.throwIfAborted();
    const found = new Set<string>();
    const valid = [...new Set(keys.map(item => item.toLowerCase()).filter(item => uuidPattern.test(item)))];
    for (let offset = 0; offset < valid.length; offset += 100) {
      const batch = valid.slice(offset, offset + 100);
      const request = bindOwner(databaseReadRequest(this.pool), this.owner);
      const params = batch.map((key, index) => {
        request.input(`key${index}`, sql.UniqueIdentifier, key);
        return `@key${index}`;
      });
      const rows = (await run<{ idempotency_key: string }>(
        request,
        `SELECT idempotency_key FROM daily.workout_entries WHERE owner_object_id = @owner AND idempotency_key IN (${params.join(', ')});`,
        signal,
      )).recordset;
      for (const row of rows) found.add(row.idempotency_key.toLowerCase());
    }
    return found;
  }
}

export type WorkoutEntriesAccess = (request: FastifyRequest) => Pick<WorkoutEntriesStore, 'history' | 'create' | 'update' | 'delete'> &
  Partial<Pick<WorkoutEntriesStore, 'existingIdempotencyKeys'>>;

export type WorkoutRoutesAccess = (request: FastifyRequest) =>
  ReturnType<WorkoutEntriesAccess> & Pick<WorkoutEntriesStore, 'link' | 'unlink' | 'linkCandidates'>;
