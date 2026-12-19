import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import type { BriefingStore } from '../home/briefing.js';

/** One bounded document per owner. A competing writer must re-read feedback and the assessment generation. */
export function sqlBriefingStore(pool: sql.ConnectionPool, owner: string): BriefingStore {
  const request = (read = false) => (read ? databaseReadRequest(pool) : pool.request()).input('owner', sql.UniqueIdentifier, owner);
  return {
    async read() {
      const row = (await request(true).query<{ revision: string; state_json: string }>(
        'SELECT revision, state_json FROM dbo.home_briefing WHERE owner_object_id = @owner',
      )).recordset[0];
      return row ? { revision: row.revision, state: JSON.parse(row.state_json) } : null;
    },
    async save(expected, state) {
      const result = await request().input('expected', sql.UniqueIdentifier, expected)
        .input('state', sql.NVarChar(sql.MAX), JSON.stringify(state)).query(`
          IF @expected IS NULL
            INSERT INTO dbo.home_briefing(owner_object_id, revision, state_json)
              SELECT @owner, NEWID(), @state
              WHERE NOT EXISTS (SELECT 1 FROM dbo.home_briefing WITH (UPDLOCK, HOLDLOCK) WHERE owner_object_id = @owner);
          ELSE
            UPDATE dbo.home_briefing SET revision = NEWID(), state_json = @state
              WHERE owner_object_id = @owner AND revision = @expected;
        `);
      return result.rowsAffected[0] === 1;
    },
  };
}
