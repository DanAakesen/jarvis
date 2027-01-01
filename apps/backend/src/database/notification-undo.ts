import sql from 'mssql';
import type { NotificationUndoStore, UndoState } from '../push/notification-undo.js';

/** Claim once before the Vault write. A lost result cannot authorize a second inverse, even after restart. */
export function createNotificationUndoStore(pool: sql.ConnectionPool, owner: string): NotificationUndoStore {
  const request = (id: string) => pool.request().input('owner', sql.UniqueIdentifier, owner).input('id', sql.UniqueIdentifier, id);
  return {
    async lookup(id, sessionId, messageId, claim) {
      const { recordset } = await request(id)
        .input('claim', sql.Bit, claim)
        .input('session', sql.BigInt, BigInt(sessionId)).input('message', sql.BigInt, BigInt(messageId))
        .query<{ target: string; status: UndoState | 'running' | null }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @target char(64), @status varchar(12);
          SELECT @target=a.undo_target, @status=CASE WHEN a.undo_state='running'
            AND a.updated_at<DATEADD(minute,-2,SYSUTCDATETIME()) THEN 'unverified' ELSE a.undo_state END
          FROM dbo.pi_action_receipts a WITH (UPDLOCK,HOLDLOCK)
          INNER JOIN dbo.pi_message p ON p.owner_object_id=@owner AND p.session_id=@session AND p.message_id=a.message_id
          WHERE a.id=@id AND a.owner_object_id=@owner AND a.message_id=@message AND a.tool='vault_task_create'
            AND a.certainty='confirmed' AND a.undo_target IS NOT NULL AND p.question_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM dbo.pi_action_receipts other
              WHERE other.owner_object_id=@owner AND other.message_id=@message AND other.id<>@id);
          IF @claim=1 AND @target IS NOT NULL AND @status IS NULL
            UPDATE dbo.pi_action_receipts SET undo_state='running',updated_at=SYSUTCDATETIME()
            WHERE owner_object_id=@owner AND id=@id;
          COMMIT TRANSACTION;
          IF @target IS NOT NULL SELECT @target AS target,@status AS status;`);
      const row = recordset?.[0];
      if (!row) return { status: 'gone' };
      return row.status ? { status: row.status } : { target: row.target };
    },
    async finish(id, status) {
      const result = await request(id).input('state', sql.VarChar(12), status)
        .query(`UPDATE dbo.pi_action_receipts SET undo_state=@state,updated_at=SYSUTCDATETIME()
          WHERE owner_object_id=@owner AND id=@id AND undo_state='running';`);
      if (result.rowsAffected[0] !== 1) throw new Error('Missing notification undo receipt');
    },
  };
}
