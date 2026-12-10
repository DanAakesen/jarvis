import sql from 'mssql';
import type { FastifyRequest } from 'fastify';
import { healthQuerySources, workoutHistoryDays, workoutHistoryMaxLimit } from '@jarvis/contracts';
import { ToolFailure } from '../../core/tool-registry.js';
import { databaseReadRequest } from '../../database/wake-retry.js';
import { dayKey } from '../../proactive/time.js';
import { resolveHealthBrowserOwner, resolveHealthConversationOwner } from '../owner.js';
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
}

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;
const maxWorkoutHistoryDays = Math.max(...workoutHistoryDays);
const rowFields = 'w.id, w.session_type, w.title, w.started_at, w.gym_day, w.duration_minutes, w.note, w.deleted_at, w.updated_at, w.revision, w.vault_synced_revision';
const muscleGroupsSubquery = `(SELECT STRING_AGG(mg.muscle_group, ',') FROM daily.workout_entry_muscle_groups mg WHERE mg.workout_id = w.id) AS muscle_groups_csv`;
const bareRowFields = 'id, session_type, title, started_at, gym_day, duration_minutes, note, deleted_at, updated_at, revision, vault_synced_revision';
const insertedFields = bareRowFields.split(', ').map(field => `INSERTED.${field}`).join(', ');
const selectIdempotent = `SELECT ${rowFields}, ${muscleGroupsSubquery} FROM daily.workout_entries w WITH (UPDLOCK, HOLDLOCK)
  WHERE w.owner_object_id = @owner AND w.idempotency_key = @idempotencyKey;`;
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
    vaultSyncedRevision: synced,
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
    const command = `SELECT TOP (@take) ${rowFields}, ${muscleGroupsSubquery} FROM daily.workout_entries w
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
