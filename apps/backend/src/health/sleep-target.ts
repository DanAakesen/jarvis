import sql from 'mssql';
import type { FastifyRequest } from 'fastify';
import { ToolFailure } from '../core/tool-registry.js';
import { databaseReadRequest } from '../database/wake-retry.js';
import { resolveHealthOwner } from './owner.js';

/** The Settings sleep goal, shared by Settings, Chat and Health progress. */
export const sleepTargetBound = Object.freeze({ label: 'Sleep per night', unit: 'h', min: 0, max: 24 });

export interface StoredSleepTarget {
  readonly sleepHours: number | null;
  readonly updatedAt: string | null;
}

export function parseSleepHours(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= sleepTargetBound.min && value <= sleepTargetBound.max
    ? value : null;
}

// Saved like the nutrition targets, so it needs no coach profile. An older coach profile value counts until the first save.
const selectTarget = `SELECT
  (SELECT value FROM dbo.settings WHERE scope=N'global' AND [key]=@key) AS saved_hours,
  (SELECT updated_at FROM dbo.settings WHERE scope=N'global' AND [key]=@key) AS saved_at,
  (SELECT sleep_target_hours FROM daily.coach_profiles WHERE owner_object_id=@owner) AS coach_hours,
  (SELECT updated_at FROM daily.coach_profiles WHERE owner_object_id=@owner) AS coach_at;`;
const saveTarget = `MERGE dbo.settings WITH (HOLDLOCK) AS target
  USING (SELECT N'global' AS scope, @key AS [key], @value AS value) AS source
  ON target.scope = source.scope AND target.[key] = source.[key]
  WHEN MATCHED THEN UPDATE SET value = source.value, updated_at = SYSUTCDATETIME()
  WHEN NOT MATCHED THEN INSERT (scope, [key], value) VALUES (source.scope, source.[key], source.value);
${selectTarget}`;

interface Row { saved_hours: unknown; saved_at: unknown; coach_hours: unknown; coach_at: unknown }

function savedHours(value: string): number | null {
  try { return parseSleepHours(JSON.parse(value)); } catch { return null; }
}

function stored(row: Row | undefined): StoredSleepTarget {
  const saved = row?.saved_hours;
  const sleepHours = typeof saved === 'string' ? savedHours(saved) : parseSleepHours(row?.coach_hours);
  const at = typeof saved === 'string' ? row?.saved_at : row?.coach_at;
  const stamp = at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : Number.NaN;
  return { sleepHours, updatedAt: sleepHours !== null && Number.isFinite(stamp) ? new Date(stamp).toISOString() : null };
}

export class SleepTargetStore {
  private constructor(private readonly pool: sql.ConnectionPool, private readonly owner: string) {}

  static forOwner(pool: sql.ConnectionPool, owner: string): SleepTargetStore {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(owner)) throw new TypeError('Invalid Health owner');
    return new SleepTargetStore(pool, owner.toLowerCase());
  }

  static forRequest(pool: sql.ConnectionPool, request: FastifyRequest): SleepTargetStore {
    return SleepTargetStore.forOwner(pool, resolveHealthOwner(request));
  }

  private async run(request: sql.Request, command: string, signal: AbortSignal): Promise<StoredSleepTarget> {
    const cancel = () => { request.cancel(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = await request.input('owner', sql.UniqueIdentifier, this.owner)
        .input('key', sql.NVarChar(128), `daily.sleep.${this.owner}.target-hours`).query<Row>(command);
      return stored(result.recordset[0]);
    } finally { signal.removeEventListener('abort', cancel); }
  }

  async read(signal: AbortSignal): Promise<StoredSleepTarget> {
    try {
      return await this.run(databaseReadRequest(this.pool), selectTarget, signal);
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('The sleep goal is unavailable.');
    }
  }

  async write(sleepHours: number, signal: AbortSignal): Promise<StoredSleepTarget> {
    if (parseSleepHours(sleepHours) === null) throw new TypeError('Invalid sleep goal');
    try {
      return await this.run(this.pool.request().input('value', sql.NVarChar(sql.MAX), JSON.stringify(sleepHours)), saveTarget, signal);
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('The sleep goal could not be saved. Read it to check the current value before retrying.');
    }
  }
}

export type SleepTargetAccess = (request: FastifyRequest) => Pick<SleepTargetStore, 'read' | 'write'>;
