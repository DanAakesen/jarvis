import sql from 'mssql';
import { deliveryCovers, type WakeWorkStore, type WorkReference } from '../pi/brain/work.js';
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
    async read(keys, versions = []) {
      const result = await pool.request().input('owner', sql.UniqueIdentifier, owner)
        .input('keys', sql.NVarChar(sql.MAX), JSON.stringify(keys))
        .query<WorkReference & { cited: boolean; evidence: string | null }>(`
        SELECT w.work_key AS [key], w.operation_key AS operation, LOWER(CONVERT(char(36), w.original_run)) AS run,
          w.judgment_finished AS finished, w.writer, w.is_message AS isMessage, w.notified,
          w.assessment, w.cited, CASE WHEN w.cited = 1 THEN m.evidence_json END AS evidence,
          a.id AS receipt, a.certainty, m.message_id AS message,
          -- Only a matching operation proves dispatch. Reporting also needs outcomes
          -- of non-additive actions that never acquired an operation in this journal.
          CAST(CASE WHEN EXISTS (
            SELECT 1 FROM dbo.pi_action_receipts r
            WHERE r.owner_object_id = w.owner_object_id AND r.run_id = LOWER(CONVERT(char(36), w.original_run))
            HAVING COUNT(*) > 1 AND MAX(CASE WHEN r.certainty IN ('failed', 'unconfirmed') THEN 1 ELSE 0 END) = 1
          ) THEN 1 ELSE 0 END AS bit) AS mixedActions
        FROM dbo.pi_wake_work w
        LEFT JOIN dbo.pi_action_receipts a ON a.owner_object_id = w.owner_object_id AND a.run_id = LOWER(CONVERT(char(36), w.original_run))
          AND a.operation_key = w.operation_key
        LEFT JOIN dbo.pi_message m ON m.owner_object_id = w.owner_object_id AND m.run_id = w.delivery_run
          AND m.text_hash = w.delivery_hash
        WHERE w.owner_object_id = @owner AND w.work_key IN (SELECT value FROM OPENJSON(@keys));`);
      return result.recordset.map(({ cited, evidence, ...row }) => {
        if (cited && row.message) {
          if (deliveryCovers(row.key, evidence, versions)) row.assessment = 'sent';
          else delete row.message;
        }
        return row;
      });
    },
    async unsettled(runs, sources) {
      const result = await pool.request().input('owner', sql.UniqueIdentifier, owner)
        .input('runs', sql.NVarChar(sql.MAX), JSON.stringify(runs))
        .input('sources', sql.NVarChar(sql.MAX), JSON.stringify(sources))
        .query<{ run: string; sources: string | null; receipts: number }>(`
        SELECT r.run_id AS run, r.source_events AS sources, (SELECT COUNT(*) FROM dbo.pi_action_receipts c
            WHERE c.owner_object_id = @owner AND c.run_id = r.run_id) AS receipts
        FROM dbo.pi_action_receipts r
        WHERE r.owner_object_id = @owner AND r.certainty IN ('failed', 'unconfirmed')
          -- A later success of the same operation settles it.
          AND NOT EXISTS (SELECT 1 FROM dbo.pi_action_receipts s WHERE s.owner_object_id = @owner
            AND s.operation_key = r.operation_key AND s.certainty IN ('confirmed', 'reported') AND s.created_at >= r.created_at)
          AND (r.run_id IN (SELECT value COLLATE Latin1_General_100_BIN2 FROM OPENJSON(@runs))
            OR EXISTS (SELECT 1 FROM OPENJSON(r.source_events) e INNER JOIN OPENJSON(@sources) w ON w.value = e.value));`);
      return result.recordset.map(row => ({ run: row.run.trim().toLowerCase(), receipts: row.receipts,
        sources: JSON.parse(row.sources ?? '[]') as string[] }));
    },
    plan: (keys, run, writer, operations, options) => write(writer, request => request
      .input('messages', sql.NVarChar(sql.MAX), JSON.stringify(options?.messages ?? []))
      .input('prior', sql.NVarChar(sql.MAX), JSON.stringify(options?.prior ?? []))
      .input('keys', sql.NVarChar(sql.MAX), JSON.stringify(keys))
      .input('operations', sql.NVarChar(sql.MAX), JSON.stringify(operations))
      .input('run', sql.UniqueIdentifier, run).query(`
        -- Compare the whole observed set, including the writer, before extending an unjudged version.
        IF EXISTS (SELECT 1 FROM dbo.pi_wake_work w WITH (UPDLOCK, HOLDLOCK)
          WHERE owner_object_id = @owner AND work_key IN (SELECT value FROM OPENJSON(@keys)) AND writer <> @writer
            AND (assessment IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM OPENJSON(@prior) WITH ([key] char(64), operation char(64), writer uniqueidentifier) p
              WHERE p.[key] = w.work_key AND p.operation = w.operation_key AND p.writer = w.writer)))
          THROW 51001, 'PI work already started', 1;
        -- A failed admission may reuse its exact operation only if its transaction did not commit.
        UPDATE w SET writer = @writer, original_run = @run, delivery_run = NULL, delivery_hash = NULL,
          cited = 0, judgment_finished = 0
        FROM dbo.pi_wake_work w WHERE owner_object_id = @owner AND writer <> @writer AND is_message = 1
          AND work_key IN (SELECT value FROM OPENJSON(@keys))
          AND operation_key IN (SELECT value FROM OPENJSON(@messages))
          AND NOT EXISTS (SELECT 1 FROM dbo.pi_message m WITH (UPDLOCK, HOLDLOCK)
            WHERE m.owner_object_id = @owner AND m.run_id = w.delivery_run AND m.text_hash = w.delivery_hash);
        IF EXISTS (SELECT 1 FROM dbo.pi_wake_work WHERE owner_object_id = @owner AND writer <> @writer
          AND work_key IN (SELECT value FROM OPENJSON(@keys)) AND operation_key IN (SELECT value FROM OPENJSON(@operations)))
          THROW 51001, 'PI operation already started', 1;
        INSERT dbo.pi_wake_work (owner_object_id, work_key, operation_key, original_run, writer, is_message)
        SELECT @owner, k.value, op.value, @run, @writer,
          CASE WHEN op.value IN (SELECT value FROM OPENJSON(@messages)) THEN 1 ELSE 0 END
        FROM OPENJSON(@keys) k CROSS JOIN OPENJSON(@operations) op
        WHERE NOT EXISTS (SELECT 1 FROM dbo.pi_wake_work WHERE owner_object_id = @owner
          AND work_key = k.value AND operation_key = op.value);`)),
    delivery: (writer, operation, run, hash, cited) => write(writer, request => request
      .input('cited', sql.NVarChar(sql.MAX), JSON.stringify(cited ?? []))
      .input('operation', sql.Char(64), operation).input('run', sql.Char(36), run).input('hash', sql.Char(64), hash)
      .query(`UPDATE dbo.pi_wake_work SET delivery_run = @run, delivery_hash = @hash,
          cited = CASE WHEN work_key IN (SELECT value FROM OPENJSON(@cited)) THEN 1 ELSE 0 END
        WHERE owner_object_id = @owner AND writer = @writer AND operation_key = @operation
          AND (delivery_hash IS NULL OR (delivery_run = @run AND delivery_hash = @hash));
        IF @@ROWCOUNT = 0 THROW 51001, 'PI delivery changed', 1;`)),
    finish: (writer, assessments) => write(writer, request => request
      .input('assessed', sql.NVarChar(sql.MAX), JSON.stringify(assessments ?? {}))
      .query(`UPDATE w SET judgment_finished = 1, assessment = a.value
        FROM dbo.pi_wake_work w LEFT JOIN OPENJSON(@assessed) a ON a.[key] = w.work_key COLLATE Latin1_General_100_BIN2
        WHERE owner_object_id = @owner AND writer = @writer;
        IF @@ROWCOUNT = 0 THROW 51001, 'PI work changed', 1;`)),
    notified: (key, run) => write(run, request => request.input('key', sql.Char(64), key)
      .query(`UPDATE dbo.pi_wake_work SET notified = 1
        WHERE owner_object_id = @owner AND work_key = @key AND original_run = @writer;`)),
  };
}
