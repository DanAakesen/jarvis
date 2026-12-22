import sql from 'mssql';
import { databaseReadRequest } from './wake-retry.js';
import type { ConversationSelectionStore, InboxSubjectBinding } from '../proactive/conversation-context.js';

export function createSqlConversationSelectionStore(
  pool: sql.ConnectionPool, ownerObjectId: string,
): ConversationSelectionStore {
  return {
    async read() {
      const result = await databaseReadRequest(pool)
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .query<{ item_id: string; selected_at: Date }>(
          'SELECT item_id, selected_at FROM dbo.proactive_conversation_context WHERE owner_object_id = @owner;',
        );
      const row = result.recordset[0];
      return row ? { itemId: row.item_id.toLowerCase(), selectedAt: row.selected_at } : undefined;
    },
    async select(selection) {
      const { recordset } = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('item', sql.UniqueIdentifier, selection.itemId)
        .input('at', sql.DateTime2, selection.selectedAt)
        .query<{ selected: boolean }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          UPDATE dbo.proactive_items SET asked_in_chat_at = COALESCE(asked_in_chat_at, @at)
            WHERE owner_object_id = @owner AND id = @item AND kind = N'finding';
          IF @@ROWCOUNT = 0 BEGIN
            ROLLBACK TRANSACTION;
            SELECT CAST(0 AS bit) AS selected;
            RETURN;
          END;
          MERGE dbo.proactive_conversation_context WITH (HOLDLOCK) AS target
          USING (SELECT @owner AS owner_object_id) AS source
          ON target.owner_object_id = source.owner_object_id
          WHEN MATCHED THEN UPDATE SET item_id = @item, selected_at = @at
          WHEN NOT MATCHED THEN INSERT (owner_object_id, item_id, selected_at)
            VALUES (@owner, @item, @at);
          COMMIT TRANSACTION;
          SELECT CAST(1 AS bit) AS selected;`);
      return recordset[0]?.selected === true;
    },
    async clear(itemId) {
      const { rowsAffected } = await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('item', sql.UniqueIdentifier, itemId)
        .query('DELETE FROM dbo.proactive_conversation_context WHERE owner_object_id = @owner AND item_id = @item;');
      return (rowsAffected[0] ?? 0) > 0;
    },
    async markAsked(itemId, at) {
      await pool.request()
        .input('owner', sql.UniqueIdentifier, ownerObjectId)
        .input('item', sql.UniqueIdentifier, itemId)
        .input('at', sql.DateTime2, at)
        .query(`UPDATE dbo.proactive_items SET asked_in_chat_at = COALESCE(asked_in_chat_at, @at)
          WHERE owner_object_id = @owner AND id = @item AND kind = N'finding';`);
    },
    async binding(messageId, since) {
      const result = await databaseReadRequest(pool)
        .input('message', sql.BigInt, BigInt(messageId))
        .input('since', sql.DateTime2, since)
        .query<{ at: Date; subject: string }>(`SELECT TOP (1) bound.at, JSON_QUERY(bound.metadata, '$.inboxSubject') AS subject
          FROM dbo.messages AS turn
          JOIN dbo.messages AS bound ON bound.jarvis_session_id = turn.jarvis_session_id AND bound.id <= turn.id
          WHERE turn.id = @message AND bound.role = N'dan' AND bound.at >= @since
            AND JSON_QUERY(bound.metadata, '$.inboxSubject') IS NOT NULL
          ORDER BY bound.id DESC;`);
      const row = result.recordset[0];
      return row ? { ...JSON.parse(row.subject) as InboxSubjectBinding, acceptedAt: row.at } : undefined;
    },
    async removeBindings(id, since) {
      await pool.request()
        .input('id', sql.NVarChar(36), id)
        .input('since', sql.DateTime2, since)
        .query(`UPDATE dbo.messages SET metadata = JSON_MODIFY(metadata, '$.inboxSubject.removed', CAST(1 AS bit))
          WHERE role = N'dan' AND at >= @since AND (JSON_VALUE(metadata, '$.inboxSubject.id') = @id
            OR JSON_VALUE(metadata, '$.inboxSubject.finding.itemId') = @id);`);
    },
  };
}
