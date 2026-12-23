import sql from 'mssql';
import type { FastifyRequest } from 'fastify';
import { ToolFailure, ToolRefusal } from '../core/tool-registry.js';
import { databaseReadRequest } from '../database/wake-retry.js';
import { resolveHealthOwner } from './owner.js';

/** The Settings sleep goal. It is the coach profile's value, so Settings, the coach and Health progress share one. */
export const sleepTargetBound = Object.freeze({ label: 'Sleep per night', unit: 'h', min: 0, max: 24 });

export interface StoredSleepTarget {
  readonly sleepHours: number | null;
  readonly updatedAt: string | null;
}

export function parseSleepHours(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= sleepTargetBound.min && value <= sleepTargetBound.max
    ? value : null;
}

const selectTarget = 'SELECT sleep_target_hours, updated_at FROM daily.coach_profiles WHERE owner_object_id=@owner;';
// The revision moves so a coach edit based on the old profile is refused; repeating a save leaves it alone.
const saveTarget = `UPDATE daily.coach_profiles SET sleep_target_hours=@hours, revision=revision+1, updated_at=@now
  WHERE owner_object_id=@owner AND sleep_target_hours<>@hours;
${selectTarget}`;

interface Row { sleep_target_hours: unknown; updated_at: unknown }

function stored(row: Row | undefined): StoredSleepTarget {
  const sleepHours = parseSleepHours(row?.sleep_target_hours);
  const stamp = typeof row?.updated_at === 'string' ? Date.parse(row.updated_at) : Number.NaN;
  return { sleepHours, updatedAt: sleepHours !== null && Number.isFinite(stamp) ? new Date(stamp).toISOString() : null };
}

export class SleepTargetStore {
  private constructor(private readonly pool: sql.ConnectionPool, private readonly owner: string) {}

  static forRequest(pool: sql.ConnectionPool, request: FastifyRequest): SleepTargetStore {
    return new SleepTargetStore(pool, resolveHealthOwner(request));
  }

  private async run(request: sql.Request, command: string, signal: AbortSignal): Promise<Row | undefined> {
    const cancel = () => { request.cancel(); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      return (await request.input('owner', sql.UniqueIdentifier, this.owner).query<Row>(command)).recordset[0];
    } finally { signal.removeEventListener('abort', cancel); }
  }

  async read(signal: AbortSignal): Promise<StoredSleepTarget> {
    try {
      return stored(await this.run(databaseReadRequest(this.pool), selectTarget, signal));
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('The sleep goal is unavailable.');
    }
  }

  async write(sleepHours: number, signal: AbortSignal): Promise<StoredSleepTarget> {
    if (parseSleepHours(sleepHours) === null) throw new TypeError('Invalid sleep goal');
    let row: Row | undefined;
    try {
      row = await this.run(this.pool.request().input('hours', sql.Float, sleepHours)
        .input('now', sql.NVarChar(64), new Date().toISOString()), saveTarget, signal);
    } catch {
      if (signal.aborted) throw signal.reason;
      throw new ToolFailure('The sleep goal could not be saved. Read it to check the current value before retrying.');
    }
    if (!row) throw new ToolRefusal('The sleep goal cannot be saved until the coach profile is configured.');
    return stored(row);
  }
}

export type SleepTargetAccess = (request: FastifyRequest) => Pick<SleepTargetStore, 'read' | 'write'>;
