import { setTimeout as delay } from 'node:timers/promises';

/**
 * What a log may say about a SQL Server error: its number, class (severity), state and line, each an integer. Never a string of any
 * kind, so neither the message, the SQL text, a procedure name nor a parameter value can reach a log, whatever object is passed in.
 * `mssql` copies these from Tedious onto its `RequestError`; a wrapped error keeps them on `originalError` or `cause`.
 */
export interface SqlErrorFields {
  readonly sqlNumber?: number;
  readonly sqlClass?: number;
  readonly sqlState?: number;
  readonly sqlLine?: number;
}

const smallInteger = (value: unknown, max: number): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;

function sqlSource(error: unknown): Record<string, unknown> | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth++) {
    const item = current as Record<string, unknown>;
    if (smallInteger(item.number, 2_147_483_647) !== undefined) return item;
    const info = item.info as Record<string, unknown> | undefined;
    if (info && typeof info === 'object' && smallInteger(info.number, 2_147_483_647) !== undefined) return info;
    current = item.originalError ?? item.cause;
  }
  return undefined;
}

export function sqlErrorFields(error: unknown): SqlErrorFields {
  const source = sqlSource(error);
  if (!source) return {};
  const sqlNumber = smallInteger(source.number, 2_147_483_647);
  const sqlClass = smallInteger(source.class, 25);
  const sqlState = smallInteger(source.state, 255);
  const sqlLine = smallInteger(source.lineNumber, 1_000_000);
  return {
    ...(sqlNumber === undefined ? {} : { sqlNumber }),
    ...(sqlClass === undefined ? {} : { sqlClass }),
    ...(sqlState === undefined ? {} : { sqlState }),
    ...(sqlLine === undefined ? {} : { sqlLine }),
  };
}

// A deadlock victim or a lock not had in time: the server kept nothing of the transaction. 51178 is a busy release history.
const lockFailureNumbers = new Set([1205, 1222, 51178]);

/** Runs a whole transaction again when a lock made the database roll it back, a few times at most. */
export async function retryLockFailure<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= attempts || !lockFailureNumbers.has(sqlErrorFields(error).sqlNumber ?? 0)) throw error;
      await delay(25 * attempt + Math.floor(Math.random() * 25));
    }
  }
}

// The server rolled the whole transaction back and nothing of it was kept: a deadlock victim, a lock wait that ran out, or an Azure
// SQL database that was briefly unavailable or busy.
const rolledBackNumbers = new Set([1205, 1222, 40197, 40501, 40613]);
// The connection ended under the transaction. The server rolls an uncommitted transaction back; a commit that did land is found by
// the caller's own receipt on the next attempt.
const droppedCodes = new Set(['ECONNCLOSED', 'ECONNRESET', 'ESOCKET']);

/**
 * True for a failure of a whole SQL transaction that may pass when the same transaction runs again. Only a caller whose transaction
 * finds its own earlier commit (a receipt) may retry on it, because a dropped connection can hide a commit that landed.
 */
export function isTransientSqlTransactionError(error: unknown): boolean {
  const number = sqlErrorFields(error).sqlNumber;
  if (number !== undefined) return rolledBackNumbers.has(number);
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && droppedCodes.has(code)) return true;
    current = (current as { originalError?: unknown; cause?: unknown }).originalError ?? (current as { cause?: unknown }).cause;
  }
  return false;
}
