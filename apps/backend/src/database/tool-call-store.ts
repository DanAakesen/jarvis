import sql from 'mssql';
import type { ToolCallStore } from '../core/tool-calls.js';

function serialize(value: unknown): string {
  try {
    const result = JSON.stringify(value);
    if (result !== undefined) return result;
  } catch { /* Report a stable, sanitized persistence error. */ }
  throw new Error('Tool call data is not JSON serializable');
}

export function createToolCallStore(pool: sql.ConnectionPool): ToolCallStore {
  return {
    async settleMessageDraft(messageId, binding, outcome) {
      // One transition on the original redacted tool call. A lost HTTP reply can be retried
      // with the same result, but a second callback cannot change the first terminal outcome.
      const request = pool.request()
        .input('messageId', sql.BigInt, BigInt(messageId))
        .input('binding', sql.VarChar(64), binding)
        .input('outcome', sql.NVarChar(16), outcome);
      const timer = setTimeout(() => request.cancel(), 5000);
      try {
        const result = await request.query(`
          UPDATE dbo.tool_calls
          SET result = JSON_MODIFY(result, '$.messageDraft', @outcome)
          WHERE message_id = @messageId AND tool = N'draft_message' AND outcome = N'ok'
            AND JSON_VALUE(CASE WHEN ISJSON(result) = 1 THEN result END, '$.draftBinding') = @binding
            AND JSON_VALUE(CASE WHEN ISJSON(result) = 1 THEN result END, '$.messageDraft') IN (N'prepared', @outcome);`);
        return result.rowsAffected[0] === 1;
      } finally { clearTimeout(timer); }
    },
    async recordHealthMcp(call) {
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(call.requestId) ||
          !['read_nutrition', 'lookup_food', 'log_food', 'correct_food', 'delete_food', 'read_food_preferences', 'manage_saved_food'].includes(call.tool) ||
          !['awaiting_confirmation', 'ok', 'refused', 'error'].includes(call.phase) ||
          !['ok', 'refused', 'error'].includes(call.outcome)) throw new TypeError('Invalid Health connector audit metadata');
      const request = pool.request()
        .input('requestId', sql.UniqueIdentifier, call.requestId)
        .input('tool', sql.NVarChar(64), `daily_mcp_${call.tool}`)
        .input('arguments', sql.NVarChar(sql.MAX), '{"redacted":true}')
        .input('result', sql.NVarChar(sql.MAX), JSON.stringify({ redacted: true, phase: call.phase }))
        .input('outcome', sql.NVarChar(16), call.outcome);
      const signal = AbortSignal.timeout(5000);
      const cancel = () => request.cancel();
      signal.addEventListener('abort', cancel, { once: true });
      try {
        signal.throwIfAborted();
        await request.query(`INSERT INTO dbo.tool_calls (message_id, connector_request_id, tool, [arguments], result, outcome, at)
          VALUES (NULL, @requestId, @tool, @arguments, @result, @outcome, SYSUTCDATETIME());`);
      } finally { signal.removeEventListener('abort', cancel); }
    },
    async record(call, work) {
      const argumentsJson = serialize(call.arguments);
      const resultJson = serialize(call.result);
      const inserted = await pool.request()
        .input('messageId', sql.BigInt, BigInt(call.messageId))
        .input('tool', sql.NVarChar(64), call.tool)
        .input('arguments', sql.NVarChar(sql.MAX), argumentsJson)
        .input('result', sql.NVarChar(sql.MAX), resultJson)
        .input('outcome', sql.NVarChar(16), call.outcome)
        .query<{ id: string }>(`INSERT INTO dbo.tool_calls (message_id, tool, [arguments], result, outcome, at)
          VALUES (@messageId, @tool, @arguments, @result, @outcome, SYSUTCDATETIME());
          SELECT CONVERT(varchar(20), SCOPE_IDENTITY()) AS id;`);
      if (!work) return;
      // The action and receipt have already succeeded. Decoration must never invite a retry,
      // including a timeout, lost connection or a full message (the owner limit in migration 0104).
      try {
        const id = inserted.recordset[0]?.id;
        if (!id || !/^[1-9]\d{0,18}$/u.test(id)) return;
        const request = pool.request()
          .input('messageId', sql.BigInt, BigInt(call.messageId))
          .input('path', sql.NVarChar(40), '$.work_' + id)
          .input('work', sql.NVarChar(sql.MAX), serialize(work));
        const timer = setTimeout(() => request.cancel(), 1500);
        try {
          await request.query(`UPDATE dbo.messages
            SET metadata = JSON_MODIFY(COALESCE(metadata, N'{}'), @path, JSON_QUERY(@work))
            WHERE id = @messageId AND role = N'dan' AND (metadata IS NULL OR ISJSON(metadata) = 1)
              AND DATALENGTH(JSON_MODIFY(COALESCE(metadata, N'{}'), @path, JSON_QUERY(@work))) <= 64000;`);
        } finally { clearTimeout(timer); }
      } catch { /* History still has the recorded outcome. Never log the presentation. */ }
    },
  };
}
