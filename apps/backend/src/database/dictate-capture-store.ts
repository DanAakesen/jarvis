import sql from 'mssql';
import { DictateLockBusy, type DictateUndoState, type DictateCaptureStore, type DictateDecision, type DictateIntent, type DictateReceipt, type DictateResult } from '../vault/dictate-capture.js';
import { databaseReadRequest } from './wake-retry.js';

interface Row {
  request_hash: string;
  received_at: Date;
  decision_json: string;
  intent_json: string | null;
  result_json: string | null;
  undo_state: DictateUndoState | null;
}
const projection = 'request_hash, received_at, decision_json, intent_json, result_json, undo_state';

function receipt(row: Row): DictateReceipt {
  return {
    requestHash: row.request_hash,
    receivedAt: row.received_at.toISOString(),
    decision: JSON.parse(row.decision_json) as DictateDecision,
    intent: row.intent_json ? JSON.parse(row.intent_json) as DictateIntent : null,
    result: row.result_json ? JSON.parse(row.result_json) as DictateResult : null,
    undo: row.undo_state,
  };
}

async function query<T>(request: sql.Request, statement: string, signal: AbortSignal): Promise<sql.IResult<T>> {
  signal.throwIfAborted();
  const cancel = () => { request.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try { return await request.query<T>(statement); }
  finally { signal.removeEventListener('abort', cancel); }
}

const where = 'owner_object_id=@owner AND submission_id=@submission';
/** Owner text written after retention has run is dropped at once, so a late write never brings it back. */
const unlessForgotten = (value: string) => `CASE WHEN details_forgotten = 1 THEN JSON_MODIFY(${value}, '$.detail', NULL) ELSE ${value} END`;
const lockTimeoutMs = 20_000;

export function createDictateCaptureStore(pool: sql.ConnectionPool): DictateCaptureStore {
  const request = (owner: string, submissionId: string, read = false) => (read ? databaseReadRequest(pool) : pool.request())
    .input('owner', sql.UniqueIdentifier, owner).input('submission', sql.UniqueIdentifier, submissionId);
  const stored = (result: sql.IResult<Row>, failure: string) => {
    if (!result.recordset[0]) throw new Error(failure);
    return receipt(result.recordset[0]);
  };
  return {
    async get(owner, submissionId, signal) {
      const result = await query<Row>(request(owner, submissionId, true),
        `SELECT ${projection} FROM dbo.dictate_captures WHERE ${where};`, signal);
      return result.recordset[0] ? receipt(result.recordset[0]) : null;
    },
    async reserve(owner, submissionId, value, signal) {
      const result = await query<Row>(request(owner, submissionId)
        .input('hash', sql.Char(64), value.requestHash)
        .input('received', sql.DateTime2(3), new Date(value.receivedAt))
        .input('decision', sql.NVarChar(sql.MAX), JSON.stringify(value.decision)), `
          SET XACT_ABORT ON;
          BEGIN TRY
            BEGIN TRANSACTION;
            IF NOT EXISTS (SELECT 1 FROM dbo.dictate_captures WITH (UPDLOCK, HOLDLOCK) WHERE ${where})
              INSERT dbo.dictate_captures (owner_object_id, submission_id, request_hash, received_at, decision_json)
                VALUES (@owner, @submission, @hash, @received, @decision);
            SELECT ${projection} FROM dbo.dictate_captures WHERE ${where};
            COMMIT TRANSACTION;
          END TRY
          BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
            THROW;
          END CATCH;`, signal);
      return stored(result, 'Dictate capture was not reserved');
    },
    async claimIntent(owner, submissionId, requestHash, intent, signal) {
      // One conditional UPDATE: concurrent attempts serialise on the row, and only the first finds intent_json NULL.
      const result = await query<Row & { claimed: number }>(request(owner, submissionId)
        .input('hash', sql.Char(64), requestHash)
        .input('intent', sql.NVarChar(sql.MAX), JSON.stringify(intent)), `
          UPDATE dbo.dictate_captures SET intent_json=${unlessForgotten('@intent')} WHERE ${where} AND request_hash=@hash AND intent_json IS NULL;
          DECLARE @claimed int = @@ROWCOUNT;
          SELECT ${projection}, @claimed AS claimed FROM dbo.dictate_captures WHERE ${where} AND request_hash=@hash;`, signal);
      const row = result.recordset[0];
      if (!row?.intent_json) throw new Error('Dictate intent was not stored');
      return { receipt: receipt(row), claimed: row.claimed === 1 };
    },
    async releaseOrder(owner, submissionId, requestHash, signal) {
      await query(request(owner, submissionId).input('hash', sql.Char(64), requestHash), `
        UPDATE dbo.dictate_captures SET intent_json=NULL
          WHERE ${where} AND request_hash=@hash AND result_json IS NULL AND JSON_VALUE(intent_json, '$.kind')='order';`, signal);
    },
    async complete(owner, submissionId, requestHash, value, signal) {
      const result = await query<Row>(request(owner, submissionId)
        .input('hash', sql.Char(64), requestHash)
        .input('result', sql.NVarChar(sql.MAX), JSON.stringify(value)), `
          UPDATE dbo.dictate_captures SET result_json=${unlessForgotten('@result')}
            WHERE ${where} AND request_hash=@hash AND intent_json IS NOT NULL AND result_json IS NULL;
          SELECT ${projection} FROM dbo.dictate_captures WHERE ${where} AND request_hash=@hash AND result_json IS NOT NULL;`, signal);
      return stored(result, 'Dictate capture result was not saved');
    },
    async setUndo(owner, submissionId, state, signal) {
      const saved = await query(request(owner, submissionId).input('state', sql.VarChar(10), state), `
        UPDATE dbo.dictate_captures SET undo_state=@state WHERE ${where};`, signal);
      if (saved.rowsAffected[0] !== 1) throw new Error('Dictate undo state was not saved');
    },
    async exclusive(owner, submissionId, signal, work) {
      // A transaction-owned application lock: commit, rollback or a dropped connection releases it, on any replica.
      signal.throwIfAborted();
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const lock = await query<{ result: number }>(new sql.Request(transaction)
          .input('resource', sql.NVarChar(255), `jarvis.dictate:${owner.toLowerCase()}:${submissionId.toLowerCase()}`)
          .input('timeout', sql.Int, lockTimeoutMs), `
            DECLARE @result int;
            EXEC @result = sys.sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=@timeout;
            SELECT @result AS result;`, signal);
        if ((lock.recordset[0]?.result ?? -999) < 0) throw new DictateLockBusy();
        return await work();
      } finally {
        // The work writes through other connections and is durable on its own; ending this transaction only releases the lock.
        await transaction.rollback().catch(() => undefined);
      }
    },
    async forgetDetails(before, signal) {
      const result = await query(pool.request().input('before', sql.DateTime2(3), before), `
        UPDATE TOP (500) dbo.dictate_captures SET
          decision_json = JSON_MODIFY(decision_json, '$.title', NULL),
          intent_json = CASE WHEN intent_json IS NULL THEN NULL ELSE JSON_MODIFY(intent_json, '$.detail', NULL) END,
          result_json = CASE WHEN result_json IS NULL THEN NULL ELSE JSON_MODIFY(result_json, '$.detail', NULL) END,
          details_forgotten = 1
        WHERE details_forgotten = 0 AND received_at < @before;`, signal);
      return result.rowsAffected[0] ?? 0;
    },
  };
}
