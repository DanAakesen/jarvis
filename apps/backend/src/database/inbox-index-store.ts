import { fencedPiStatement } from './pi-worker.js';
import sql from 'mssql';
import type { InboxFeedback, InboxIndexRow, InboxIndexStore } from '../inbox/item-index.js';
import { databaseReadRequest } from './wake-retry.js';

interface Row {
  item_id: string;
  path: string | null;
  sha: string | null;
  last_nudged_at: Date | null;
  last_nudge_item_id: string | null;
  last_feedback: InboxFeedback | null;
  last_feedback_at: Date | null;
  created_at: Date;
}

const projection = 'item_id, path, sha, last_nudged_at, last_nudge_item_id, last_feedback, last_feedback_at, created_at';
const maxRows = 5_000;

function row(value: Row): InboxIndexRow {
  return {
    itemId: value.item_id,
    path: value.path,
    sha: value.sha,
    lastNudgedAt: value.last_nudged_at,
    lastNudgeItemId: value.last_nudge_item_id?.toLowerCase() ?? null,
    lastFeedback: value.last_feedback,
    lastFeedbackAt: value.last_feedback_at,
    createdAt: value.created_at,
  };
}

/** SQL reservations, nudge state and feedback keyed by the stable Inbox item ID. */
export function createInboxIndexStore(pool: sql.ConnectionPool, owner?: string): InboxIndexStore & Required<Pick<InboxIndexStore, 'removeIfUnchanged' | 'releaseReservation'>> {
  async function query<T>(request: sql.Request, statement: string, signal: AbortSignal, mode: 'read' | 'write'): Promise<sql.IResult<T>> {
    signal.throwIfAborted();
    const cancel = () => { request.cancel(); };
    signal.addEventListener('abort', cancel, { once: true });
    try { return await request.query<T>(mode === 'write' ? fencedPiStatement(request, statement, owner) : statement); }
    finally { signal.removeEventListener('abort', cancel); }
  }
  return {
    async all(signal) {
      const result = await query<Row>(databaseReadRequest(pool),
        `SELECT TOP (${maxRows}) ${projection} FROM dbo.inbox_items ORDER BY created_at, item_id;`, signal, 'read');
      return result.recordset.map(row);
    },
    async get(itemId, signal) {
      const result = await query<Row>(databaseReadRequest(pool).input('id', sql.VarChar(32), itemId),
        `SELECT ${projection} FROM dbo.inbox_items WHERE item_id=@id;`, signal, 'read');
      return result.recordset[0] ? row(result.recordset[0]) : null;
    },
    async reserve(itemId, signal) {
      const result = await query<Row & { inserted: boolean }>(pool.request().input('id', sql.VarChar(32), itemId), `
        SET XACT_ABORT ON;
        BEGIN TRY
          BEGIN TRANSACTION;
          DECLARE @inserted bit = 0;
          IF NOT EXISTS (SELECT 1 FROM dbo.inbox_items WITH (UPDLOCK, HOLDLOCK) WHERE item_id=@id)
          BEGIN
            INSERT dbo.inbox_items (item_id) VALUES (@id);
            SET @inserted = 1;
          END;
          SELECT ${projection}, @inserted AS inserted FROM dbo.inbox_items WHERE item_id=@id;
          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;`, signal, 'write');
      const value = result.recordset[0];
      if (!value) throw new Error('Inbox item was not reserved');
      return { row: row(value), inserted: Boolean(value.inserted) };
    },
    async upsert(value, signal) {
      await query(pool.request()
        .input('id', sql.VarChar(32), value.itemId)
        .input('path', sql.NVarChar(260), value.path)
        .input('sha', sql.Char(40), value.sha)
        .input('nudged', sql.DateTime2(7), value.lastNudgedAt ?? null), `
        SET XACT_ABORT ON;
        BEGIN TRY
          BEGIN TRANSACTION;
          UPDATE dbo.inbox_items WITH (UPDLOCK, HOLDLOCK)
            SET path=@path, sha=@sha, updated_at=SYSUTCDATETIME() WHERE item_id=@id;
          IF @@ROWCOUNT = 0
            INSERT dbo.inbox_items (item_id, path, sha, last_nudged_at) VALUES (@id, @path, @sha, @nudged);
          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;`, signal, 'write');
    },
    async upsertMany(values, signal) {
      if (values.length === 0) return;
      const rows = JSON.stringify(values.map((value) => ({
        item_id: value.itemId, path: value.path, sha: value.sha, last_nudged_at: value.lastNudgedAt?.toISOString() ?? null,
      })));
      await query(pool.request().input('rows', sql.NVarChar(sql.MAX), rows), `
        SET XACT_ABORT ON;
        BEGIN TRY
          BEGIN TRANSACTION;
          UPDATE target SET path = incoming.path, sha = incoming.sha, updated_at = SYSUTCDATETIME()
            FROM dbo.inbox_items AS target WITH (UPDLOCK, HOLDLOCK)
            JOIN OPENJSON(@rows) WITH (item_id varchar(32), path nvarchar(260), sha char(40)) AS incoming
              ON incoming.item_id = target.item_id;
          INSERT dbo.inbox_items (item_id, path, sha, last_nudged_at)
            SELECT incoming.item_id, incoming.path, incoming.sha, incoming.last_nudged_at
            FROM OPENJSON(@rows) WITH (item_id varchar(32), path nvarchar(260), sha char(40), last_nudged_at datetime2(7)) AS incoming
            WHERE NOT EXISTS (SELECT 1 FROM dbo.inbox_items WITH (UPDLOCK, HOLDLOCK) WHERE item_id = incoming.item_id);
          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;`, signal, 'write');
    },
    async remove(itemIds, signal) {
      if (itemIds.length === 0) return;
      await query(pool.request().input('ids', sql.NVarChar(sql.MAX), JSON.stringify(itemIds)),
        `DELETE FROM dbo.inbox_items WHERE item_id IN (SELECT value FROM OPENJSON(@ids));`, signal, 'write');
    },
    async removeIfUnchanged(itemId, match, signal) {
      const result = await query(pool.request()
        .input('id', sql.VarChar(32), itemId)
        .input('path', sql.NVarChar(260), match.path)
        .input('sha', sql.Char(40), match.sha)
        .input('feedback', sql.VarChar(4), match.lastFeedback)
        .input('at', sql.DateTime2(7), match.lastFeedbackAt), `
        DELETE FROM dbo.inbox_items WITH (UPDLOCK, HOLDLOCK)
          WHERE item_id=@id
            AND path=@path
            AND sha=@sha
            AND last_nudged_at IS NULL
            AND last_nudge_item_id IS NULL
            AND last_feedback=@feedback
            AND last_feedback_at=@at;`, signal, 'write');
      return result.rowsAffected[0] === 1;
    },
    async releaseReservation(itemId, createdAt, signal) {
      // created_at is finer than a JavaScript Date, which holds it cut off at the millisecond.
      const result = await query(pool.request()
        .input('id', sql.VarChar(32), itemId)
        .input('created', sql.DateTime2(7), createdAt), `
        DELETE FROM dbo.inbox_items WITH (UPDLOCK, HOLDLOCK)
          WHERE item_id=@id
            AND path IS NULL
            AND last_nudged_at IS NULL
            AND last_nudge_item_id IS NULL
            AND last_feedback IS NULL
            AND created_at >= @created
            AND created_at < DATEADD(millisecond, 1, @created);`, signal, 'write');
      return result.rowsAffected[0] === 1;
    },
    async markNudged(itemId, at, signal, nudgeItemId) {
      const result = await query(pool.request()
        .input('id', sql.VarChar(32), itemId).input('at', sql.DateTime2(7), at)
        .input('nudge', sql.UniqueIdentifier, nudgeItemId ?? null),
      `UPDATE dbo.inbox_items SET last_nudged_at=@at, last_nudge_item_id=@nudge, updated_at=SYSUTCDATETIME() WHERE item_id=@id;`, signal, 'write');
      return result.rowsAffected[0] === 1;
    },
    async setFeedback(itemId, feedback, at, signal, options) {
      const checkExpectedFeedback = options?.expectedFeedback !== undefined;
      const checkExpectedFeedbackAt = options?.expectedFeedbackAt !== undefined;
      const checkExpectedNudgeItemId = options?.expectedNudgeItemId !== undefined;
      const createIfMissing = options?.createIfMissing === true && Boolean(options.path) && Boolean(options.sha);
      const result = await query<{ updated: number }>(pool.request()
        .input('id', sql.VarChar(32), itemId)
        .input('feedback', sql.VarChar(4), feedback)
        .input('at', sql.DateTime2(7), at)
        .input('detach', sql.Bit, options?.detachNudgeCard === true)
        .input('path', sql.NVarChar(260), options?.path ?? null)
        .input('sha', sql.Char(40), options?.sha ?? null)
        .input('checkExpectedFeedback', sql.Bit, checkExpectedFeedback)
        .input('expectedFeedback', sql.VarChar(4), options?.expectedFeedback ?? null)
        .input('checkExpectedFeedbackAt', sql.Bit, checkExpectedFeedbackAt)
        .input('expectedFeedbackAt', sql.DateTime2(7), options?.expectedFeedbackAt ?? null)
        .input('checkExpectedNudgeItemId', sql.Bit, checkExpectedNudgeItemId)
        .input('expectedNudgeItemId', sql.UniqueIdentifier, options?.expectedNudgeItemId ?? null)
        .input('createIfMissing', sql.Bit, createIfMissing), `
        SET XACT_ABORT ON;
        BEGIN TRY
          BEGIN TRANSACTION;
          UPDATE dbo.inbox_items WITH (UPDLOCK, HOLDLOCK)
            SET last_feedback=@feedback,
              last_feedback_at=@at,
              path=COALESCE(@path, path),
              sha=COALESCE(@sha, sha),
              last_nudge_item_id=CASE WHEN @detach=1 THEN NULL ELSE last_nudge_item_id END,
              updated_at=SYSUTCDATETIME()
            WHERE item_id=@id
              AND (last_feedback_at IS NULL OR last_feedback_at <= @at)
              AND (@checkExpectedFeedback = 0 OR (@expectedFeedback IS NULL AND last_feedback IS NULL) OR last_feedback = @expectedFeedback)
              AND (@checkExpectedFeedbackAt = 0 OR (@expectedFeedbackAt IS NULL AND last_feedback_at IS NULL) OR last_feedback_at = @expectedFeedbackAt)
              AND (@checkExpectedNudgeItemId = 0 OR last_nudge_item_id = @expectedNudgeItemId);
          DECLARE @updated int = @@ROWCOUNT;
          IF @updated = 0 AND @createIfMissing = 1
            AND NOT EXISTS (SELECT 1 FROM dbo.inbox_items WITH (UPDLOCK, HOLDLOCK) WHERE item_id=@id)
          BEGIN
            INSERT dbo.inbox_items (item_id, path, sha, last_feedback, last_feedback_at)
              VALUES (@id, @path, @sha, @feedback, @at);
            SET @updated = 1;
          END;
          SELECT @updated AS updated;
          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;`, signal, 'write');
      return result.recordset[0]?.updated === 1;
    },
  };
}
