import sql from 'mssql';
import { wakeLogEntry } from '../proactive/wake-log.js';
import { databaseReadRequest } from './wake-retry.js';

interface WakeRow {
  id: string; created_at: Date; event_count: number; activation_type: string; activation_source: string | null;
  activation_result: string | null; outcome: string | null; wake_log_json: string | null;
  actions: string; events: string; messages: string;
}

/** Start with the owner's bounded reservation window. A reflection has no pi_turn and a quiet look has no message. */
export async function readWakeLog(pool: sql.ConnectionPool, owner: string, limit: number) {
  const { recordset } = await databaseReadRequest(pool)
    .input('owner', sql.UniqueIdentifier, owner)
    .input('limit', sql.Int, limit)
    .query<WakeRow>(`WITH recent AS (
      SELECT TOP (@limit) id, created_at, activation_type, event_count, wake_log_json, digest_window,
        LOWER(CONVERT(char(36), id)) AS run_id
      FROM dbo.proactive_event_batches
      WHERE owner_object_id = @owner ORDER BY created_at DESC, id DESC
    )
    SELECT b.id, b.created_at, b.activation_type, b.event_count, b.wake_log_json,
      CASE WHEN b.activation_type = 'scheduled' AND RIGHT(b.digest_window, 6) = 'T21:00' THEN 'reflection'
        ELSE t.activation_source END AS activation_source, t.activation_result, t.outcome,
      COALESCE((SELECT TOP (64) a.tool, a.certainty FROM dbo.pi_action_receipts AS a
        WHERE a.owner_object_id = @owner AND a.run_id = b.run_id COLLATE Latin1_General_100_BIN2
        ORDER BY a.id FOR JSON PATH), N'[]') AS actions,
      COALESCE((SELECT TOP (30) e.outcome FROM dbo.proactive_events AS e
        WHERE e.owner_object_id = @owner AND e.batch_id = b.id AND e.outcome IS NOT NULL
        ORDER BY e.id FOR JSON PATH), N'[]') AS events,
      COALESCE((SELECT TOP (16) CONVERT(varchar(20), p.message_id) AS id, p.message_text AS [text]
        FROM (
          SELECT receipt.id FROM dbo.pi_message AS receipt
            WHERE receipt.owner_object_id = @owner AND receipt.run_id = b.run_id
          UNION
          SELECT receipt.id FROM OPENJSON(b.wake_log_json, '$.messages') WITH (id bigint '$.id') AS sent
            INNER JOIN dbo.pi_message AS receipt ON receipt.owner_object_id = @owner AND receipt.message_id = sent.id
          UNION
          SELECT receipt.id FROM dbo.proactive_events AS e
            INNER JOIN dbo.pi_message AS receipt ON receipt.owner_object_id = @owner AND receipt.run_id = LOWER(CONVERT(char(36), e.id))
            WHERE e.owner_object_id = @owner AND e.batch_id = b.id
        ) AS linked
        INNER JOIN dbo.pi_message AS p ON p.id = linked.id AND p.owner_object_id = @owner
        INNER JOIN dbo.messages AS m ON m.id = p.message_id AND m.jarvis_session_id = p.session_id AND m.role = N'jarvis'
        WHERE p.message_text IS NOT NULL ORDER BY p.id FOR JSON PATH), N'[]') AS messages
    FROM recent AS b
    LEFT JOIN dbo.pi_turn AS t ON t.activation_id = b.id AND t.kind = 'brain'
    ORDER BY b.created_at DESC, b.id DESC;`);
  return recordset.map(row => wakeLogEntry({
    id: row.id, at: row.created_at, eventCount: row.event_count, scheduled: row.activation_type === 'scheduled',
    source: row.activation_source, turnOutcome: row.outcome, result: row.activation_result,
    facts: row.wake_log_json ? JSON.parse(row.wake_log_json) : null,
    actions: JSON.parse(row.actions), events: JSON.parse(row.events), messages: JSON.parse(row.messages),
  }));
}
