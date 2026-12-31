import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { situationMarkFromRows, situationMarkSelect } from './pi-situation-store.js';
import type { BriefingStore } from '../home/briefing.js';

// Cancel pool acquisition and active requests, but await driver settlement. An abort can race an autocommit.
async function query<T>(request: sql.Request, statement: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const cancel = () => request.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try { return await request.query<T>(statement); }
  finally { signal?.removeEventListener('abort', cancel); }
}

/** One bounded document per owner. A competing writer must re-read feedback and the assessment generation. */
export function sqlBriefingStore(pool: sql.ConnectionPool, owner: string): BriefingStore {
  const request = (read = false) => (read ? databaseReadRequest(pool) : pool.request()).input('owner', sql.UniqueIdentifier, owner);
  return {
    async read(signal) {
      // The later statements run after the row is read, so the mark is never older than the cards it is compared for.
      const result = await query<{ revision: string; state_json: string }>(request(true),
        `SELECT revision, state_json FROM dbo.home_briefing WITH (READCOMMITTEDLOCK) WHERE owner_object_id = @owner;
        ${situationMarkSelect}`, signal);
      const [rows, ...authority] = result.recordsets as unknown as [{ revision: string; state_json: string }[], ...unknown[][]];
      const row = rows[0];
      return row ? { revision: row.revision, state: JSON.parse(row.state_json), mark: situationMarkFromRows(authority) } : null;
    },
    async save(expected, state, signal) {
      const write = request().input('expected', sql.UniqueIdentifier, expected)
        .input('state', sql.NVarChar(sql.MAX), JSON.stringify(state));
      const result = await query(write, `
          IF @expected IS NULL
            INSERT INTO dbo.home_briefing(owner_object_id, revision, state_json)
              SELECT @owner, NEWID(), @state
              WHERE NOT EXISTS (SELECT 1 FROM dbo.home_briefing WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner);
          ELSE
            UPDATE dbo.home_briefing SET revision = NEWID(), state_json = @state
              WHERE owner_object_id = @owner AND revision = @expected;
        `, signal);
      return result.rowsAffected[0] === 1;
    },
  };
}
