import sql from 'mssql';
import type { DictateApplied, DictateCaptureStore, DictateDecision, DictateReceipt } from '../vault/dictate-capture.js';
import { databaseReadRequest } from './wake-retry.js';

interface Row {
  request_hash: string;
  received_at: Date;
  decision_json: string;
  applied_json: string | null;
  undo_state: 'undoing' | 'undone' | null;
}
const projection = 'request_hash, received_at, decision_json, applied_json, undo_state';

function receipt(row: Row): DictateReceipt {
  return {
    requestHash: row.request_hash,
    receivedAt: row.received_at.toISOString(),
    decision: JSON.parse(row.decision_json) as DictateDecision,
    applied: row.applied_json ? JSON.parse(row.applied_json) as DictateApplied : null,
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

export function createDictateCaptureStore(pool: sql.ConnectionPool): DictateCaptureStore {
  const request = (owner: string, submissionId: string, read = false) => (read ? databaseReadRequest(pool) : pool.request())
    .input('owner', sql.UniqueIdentifier, owner).input('submission', sql.UniqueIdentifier, submissionId);
  return {
    async get(owner, submissionId, signal) {
      const result = await query<Row>(request(owner, submissionId, true),
        `SELECT ${projection} FROM dbo.dictate_captures WHERE owner_object_id=@owner AND submission_id=@submission;`, signal);
      return result.recordset[0] ? receipt(result.recordset[0]) : null;
    },
    async reserve(owner, submissionId, value, signal) {
      const result = await query<Row>(request(owner, submissionId)
        .input('hash', sql.Char(64), value.requestHash)
        .input('received', sql.DateTime2(3), new Date(value.receivedAt))
        .input('decision', sql.NVarChar(4000), JSON.stringify(value.decision)), `
          SET XACT_ABORT ON;
          BEGIN TRY
            BEGIN TRANSACTION;
            IF NOT EXISTS (SELECT 1 FROM dbo.dictate_captures WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id=@owner AND submission_id=@submission)
              INSERT dbo.dictate_captures (owner_object_id, submission_id, request_hash, received_at, decision_json)
                VALUES (@owner, @submission, @hash, @received, @decision);
            SELECT ${projection} FROM dbo.dictate_captures WHERE owner_object_id=@owner AND submission_id=@submission;
            COMMIT TRANSACTION;
          END TRY
          BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
            THROW;
          END CATCH;`, signal);
      if (!result.recordset[0]) throw new Error('Dictate capture was not reserved');
      return receipt(result.recordset[0]);
    },
    async record(owner, submissionId, requestHash, applied, signal) {
      const saved = await query(request(owner, submissionId)
        .input('hash', sql.Char(64), requestHash)
        .input('applied', sql.NVarChar(4000), applied === null ? null : JSON.stringify(applied)), `
          UPDATE dbo.dictate_captures SET applied_json=@applied
            WHERE owner_object_id=@owner AND submission_id=@submission AND request_hash=@hash;`, signal);
      if (saved.rowsAffected[0] !== 1) throw new Error('Dictate capture receipt was not saved');
    },
    async claimOrder(owner, submissionId, requestHash, signal) {
      const claimed = await query(request(owner, submissionId)
        .input('hash', sql.Char(64), requestHash)
        .input('applied', sql.NVarChar(4000), JSON.stringify({ kind: 'order', state: 'starting' } satisfies DictateApplied)), `
          UPDATE dbo.dictate_captures SET applied_json=@applied
            WHERE owner_object_id=@owner AND submission_id=@submission AND request_hash=@hash AND applied_json IS NULL;`, signal);
      return claimed.rowsAffected[0] === 1;
    },
    async setUndo(owner, submissionId, state, signal) {
      const saved = await query(request(owner, submissionId).input('state', sql.VarChar(10), state), `
        UPDATE dbo.dictate_captures SET undo_state=@state
          WHERE owner_object_id=@owner AND submission_id=@submission AND applied_json IS NOT NULL;`, signal);
      if (saved.rowsAffected[0] !== 1) throw new Error('Dictate undo state was not saved');
    },
  };
}
