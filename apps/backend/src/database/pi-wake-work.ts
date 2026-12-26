import sql from 'mssql';
import type { WakeWorkStore, WorkReference } from '../pi/brain/work.js';
import { fencePiCommit } from './pi-worker.js';

export function createWakeWorkStore(pool: sql.ConnectionPool, owner: string): WakeWorkStore {
  async function write(writer: string, change: (request: sql.Request) => Promise<unknown>) {
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
      await change(new sql.Request(tx).input('owner', sql.UniqueIdentifier, owner).input('writer', sql.UniqueIdentifier, writer));
      await fencePiCommit(tx, owner);
      await tx.commit();
    } catch (error) {
      await tx.rollback().catch(() => undefined);
      throw error;
    }
  }
  return {
    async read(keys) {
      const result = await pool.request().input('owner', sql.UniqueIdentifier, owner)
        .input('keys', sql.NVarChar(sql.MAX), JSON.stringify(keys)).query<WorkReference>(`
        SELECT w.work_key AS [key], w.operation_key AS operation, LOWER(CONVERT(char(36), w.original_run)) AS run,
          w.judgment_finished AS finished, a.id AS receipt, a.certainty, m.message_id AS message
        FROM dbo.pi_wake_work w
        LEFT JOIN dbo.pi_action_receipts a ON a.owner_object_id = w.owner_object_id AND a.run_id = LOWER(CONVERT(char(36), w.original_run))
          AND a.operation_key = w.operation_key
        LEFT JOIN dbo.pi_message m ON m.owner_object_id = w.owner_object_id AND m.run_id = w.delivery_run
          AND m.text_hash = w.delivery_hash
        WHERE w.owner_object_id = @owner AND w.work_key IN (SELECT value FROM OPENJSON(@keys));`);
      return result.recordset;
    },
    plan: (keys, run, writer, operations) => write(writer, request => request
      .input('keys', sql.NVarChar(sql.MAX), JSON.stringify(keys))
      .input('operations', sql.NVarChar(sql.MAX), JSON.stringify(operations))
      .input('run', sql.UniqueIdentifier, run).query(`
        IF EXISTS (SELECT 1 FROM dbo.pi_wake_work WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner AND work_key IN (SELECT value FROM OPENJSON(@keys)) AND writer <> @writer)
          THROW 51001, 'PI work already started', 1;
        INSERT dbo.pi_wake_work (owner_object_id, work_key, operation_key, original_run, writer)
        SELECT @owner, k.value, op.value, @run, @writer FROM OPENJSON(@keys) k CROSS JOIN OPENJSON(@operations) op
        WHERE NOT EXISTS (SELECT 1 FROM dbo.pi_wake_work WHERE owner_object_id = @owner
          AND work_key = k.value AND operation_key = op.value);`)),
    delivery: (writer, operation, run, hash) => write(writer, request => request
      .input('operation', sql.Char(64), operation).input('run', sql.Char(36), run).input('hash', sql.Char(64), hash)
      .query(`UPDATE dbo.pi_wake_work SET delivery_run = @run, delivery_hash = @hash
        WHERE owner_object_id = @owner AND writer = @writer AND operation_key = @operation
          AND (delivery_hash IS NULL OR (delivery_run = @run AND delivery_hash = @hash));
        IF @@ROWCOUNT = 0 THROW 51001, 'PI delivery changed', 1;`)),
    finish: writer => write(writer, request => request.query(`UPDATE dbo.pi_wake_work SET judgment_finished = 1
      WHERE owner_object_id = @owner AND writer = @writer;
      IF @@ROWCOUNT = 0 THROW 51001, 'PI work changed', 1;`)),
  };
}
