import sql from 'mssql';
import type { GithubWebhookMapping } from '../github/webhook-mapping.js';
import { safeReplyNotificationPreview } from '../push/reply-notifications.js';
import { insertReplyNotificationDeliveries } from './reply-notification-outbox.js';

export type TaskNotificationState = 'Done' | 'NeedsAttention' | 'Cancelled' | 'pull_request_opened' |
  'queued' | 'working' | 'checks' | 'review' | 'merge_queue' | 'merged';
const deliveryOrder: readonly TaskNotificationState[] = ['queued', 'working', 'pull_request_opened', 'checks', 'review', 'merge_queue', 'merged'];

export interface TaskStatusNotificationMessage { sessionId: string; text: string; language: 'en' }
export interface TaskStatusNotificationStore {
  deliver(taskId: string, state: TaskNotificationState, message: TaskStatusNotificationMessage): Promise<boolean>;
  linkedTasks?(mapping: GithubWebhookMapping): Promise<string[]>;
}

export async function insertFactoryChatMessage(
  transaction: sql.Transaction, message: TaskStatusNotificationMessage, pushOwner?: string,
): Promise<void> {
  const request = new sql.Request(transaction)
    .input('sessionId', sql.BigInt, BigInt(message.sessionId))
    .input('text', sql.NVarChar(sql.MAX), message.text)
    .input('language', sql.NVarChar(8), message.language);
  if (pushOwner) request.input('owner', sql.UniqueIdentifier, pushOwner)
    .input('preview', sql.NVarChar(160), safeReplyNotificationPreview(message.text));
  await request.query(`INSERT dbo.messages (jarvis_session_id, role, text, model, language)
    VALUES (@sessionId, N'jarvis', @text, NULL, @language);
    ${pushOwner ? `DECLARE @messageId bigint = SCOPE_IDENTITY(), @turnMessageId bigint = NULL,
      @evidence nvarchar(max) = N'{"notificationKind":"factory"}';
      ${insertReplyNotificationDeliveries}` : ''}`);
}

export function createTaskStatusNotificationStore(pool: sql.ConnectionPool, pushOwner?: string): TaskStatusNotificationStore {
  return {
    async linkedTasks(mapping) {
      if (mapping.kind !== 'pull_request' && mapping.kind !== 'workflow_run' && mapping.kind !== 'check_run') return [];
      if (mapping.kind === 'workflow_run' && mapping.event !== 'pull_request') return [];
      const numbers = mapping.kind === 'pull_request' ? [mapping.number] : mapping.pullRequestNumbers;
      const { recordset } = await pool.request()
        .input('repo', sql.NVarChar(140), mapping.repository).input('head', sql.Char(40), mapping.headSha)
        .input('numbers', sql.NVarChar(sql.MAX), JSON.stringify(numbers))
        .query<{ id: string }>(`SELECT DISTINCT CONVERT(varchar(20), pr.task_id) AS id
          FROM dbo.pull_requests pr JOIN dbo.projects project ON project.id = pr.project_id
          WHERE project.repo = @repo AND project.active = 1 AND pr.task_id IS NOT NULL AND pr.head_sha = @head
            AND (@numbers = N'[]' OR pr.number IN (SELECT value FROM OPENJSON(@numbers)))`);
      return recordset.map(row => row.id);
    },
    async deliver(taskId, state, message) {
      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        // Concurrent webhook deliveries can complete their live GitHub reads out of order.
        const position = deliveryOrder.indexOf(state);
        const superseding = position < 0 ? [state] : [...deliveryOrder.slice(position), 'Cancelled'];
        const { rowsAffected } = await new sql.Request(transaction)
          .input('taskId', sql.BigInt, BigInt(taskId)).input('state', sql.NVarChar(32), state)
          .input('superseding', sql.NVarChar(256), JSON.stringify(superseding))
          .query(`INSERT dbo.task_status_notifications (task_id, state)
            SELECT @taskId, @state WHERE NOT EXISTS (
              SELECT 1 FROM dbo.task_status_notifications WITH (UPDLOCK, HOLDLOCK)
              WHERE task_id = @taskId AND state IN (SELECT value FROM OPENJSON(@superseding)));`);
        const inserted = rowsAffected[0] === 1;
        if (inserted) await insertFactoryChatMessage(transaction, message, pushOwner);
        await transaction.commit();
        return inserted;
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
  };
}
