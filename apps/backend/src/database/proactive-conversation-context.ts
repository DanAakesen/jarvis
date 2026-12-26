import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import { proactiveEvidence } from './pi-store.js';
import type { ConversationSelectionStore, SelectedDelivery } from '../proactive/conversation-context.js';

export function createSqlConversationSelectionStore(
  pool: sql.ConnectionPool, ownerObjectId: string,
): ConversationSelectionStore {
  return {
    async message({ messageId, sessionId, outreachId }) {
      // The push supplies the session pair. Outreach supplies the row pair. Neither
      // supplies text, source data, an owner, or a proposed follow-up.
      const result = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('message', sql.BigInt, BigInt(messageId))
        .input('session', sql.BigInt, sessionId ? BigInt(sessionId) : null)
        .input('outreach', sql.UniqueIdentifier, outreachId ?? null)
        .query<{
          session_id: string; run_id: string; text_hash: string; message_text: string; at: Date;
          evidence_json: string; follow_up_ids_json: string; actions: string;
        }>(`SELECT TOP (2) CONVERT(varchar(19), p.session_id) AS session_id, p.run_id, p.text_hash,
            p.message_text, p.at, p.evidence_json, p.follow_up_ids_json,
            (SELECT LOWER(CONVERT(varchar(36), r.id)) AS receiptId,
              LOWER(CONVERT(varchar(36), r.source_event_id)) AS sourceEventId,
              JSON_VALUE(e.detail_json, '$.ref') AS ref, JSON_VALUE(e.detail_json, '$.threadId') AS threadId,
              JSON_VALUE(e.detail_json, '$.eventId') AS eventId
             FROM dbo.pi_action_receipts r LEFT JOIN dbo.proactive_events e
               ON e.owner_object_id = r.owner_object_id AND e.id = r.source_event_id
             WHERE r.owner_object_id = @owner AND r.message_id = p.message_id
             ORDER BY r.id FOR JSON PATH) AS actions
          FROM dbo.pi_message p INNER JOIN dbo.messages m
            ON m.id = p.message_id AND m.jarvis_session_id = p.session_id AND m.role = N'jarvis'
          WHERE p.owner_object_id = @owner AND p.message_id = @message
            AND CONVERT(varbinary(max), m.text) = CONVERT(varbinary(max), p.message_text)
            AND (p.session_id = @session OR EXISTS (
              SELECT 1 FROM dbo.proactive_outreach o WHERE o.owner_object_id = @owner
                AND o.id = @outreach AND o.message_id = p.message_id
                AND CONVERT(varbinary(max), o.body) = CONVERT(varbinary(max), p.message_text)
            ));`);
      const row = result.recordset[0];
      if (!row || result.recordset.length !== 1) return undefined;
      const evidence: unknown = JSON.parse(row.evidence_json);
      const followUpIds: unknown = JSON.parse(row.follow_up_ids_json);
      if (!Array.isArray(evidence) || !evidence.every(proactiveEvidence) ||
          !Array.isArray(followUpIds) || !followUpIds.every(id => typeof id === 'string')) return undefined;
      return {
        ownerObjectId, messageId, sessionId: row.session_id, text: row.message_text,
        runId: row.run_id.trim(), textHash: row.text_hash.trim(), at: row.at,
        evidence, followUpIds, actions: JSON.parse(row.actions),
      } satisfies SelectedDelivery;
    },
    async read() {
      const result = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .query<{ item_id: string | null; message_id: string | null; session_id: string | null; material: string | null; selected_at: Date }>(
          `SELECT item_id, selected_at, CONVERT(varchar(19), message_id) AS message_id,
            CONVERT(varchar(19), session_id) AS session_id, material
          FROM dbo.proactive_conversation_context WHERE owner_object_id = @owner;`,
        );
      const row = result.recordset[0];
      if (!row) return undefined;
      if (row.item_id) return { itemId: row.item_id.toLowerCase(), selectedAt: row.selected_at,
        ...(row.material ? { snapshot: row.material } : {}) };
      if (!row.message_id || !row.session_id || !row.material) throw new Error('Invalid PI selection');
      return { messageId: row.message_id, sessionId: row.session_id, material: row.material, selectedAt: row.selected_at };
    },
    async select(selection, findingSnapshot) {
      const { recordset } = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('item', sql.UniqueIdentifier, 'itemId' in selection ? selection.itemId : null)
        .input('message', sql.BigInt, 'messageId' in selection ? BigInt(selection.messageId) : null)
        .input('session', sql.BigInt, 'sessionId' in selection ? BigInt(selection.sessionId) : null)
        .input('material', sql.Char(64), 'material' in selection ? selection.material : findingSnapshot ?? null)
        .input('at', sql.DateTime2, selection.selectedAt)
        .query<{ selected: boolean }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          IF EXISTS (SELECT 1 FROM dbo.proactive_conversation_context WITH (UPDLOCK, HOLDLOCK)
              WHERE owner_object_id = @owner AND selected_at > @at) BEGIN
            ROLLBACK TRANSACTION;
            SELECT CAST(0 AS bit) AS selected;
            RETURN;
          END;
          IF @item IS NOT NULL BEGIN
            UPDATE dbo.proactive_items SET asked_in_chat_at = COALESCE(asked_in_chat_at, @at)
              WHERE owner_object_id = @owner AND id = @item AND kind = N'finding';
            IF @@ROWCOUNT = 0 BEGIN
              ROLLBACK TRANSACTION;
              SELECT CAST(0 AS bit) AS selected;
              RETURN;
            END;
          END;
          MERGE dbo.proactive_conversation_context WITH (HOLDLOCK) AS target
          USING (SELECT @owner AS owner_object_id) AS source
          ON target.owner_object_id = source.owner_object_id
          WHEN MATCHED THEN UPDATE SET item_id = @item, selected_at = @at,
            message_id = @message, session_id = @session, material = @material
          WHEN NOT MATCHED THEN INSERT (owner_object_id, item_id, selected_at, message_id, session_id, material)
            VALUES (@owner, @item, @at, @message, @session, @material);
          COMMIT TRANSACTION;
          SELECT CAST(1 AS bit) AS selected;`);
      return recordset[0]?.selected === true;
    },
  };
}
