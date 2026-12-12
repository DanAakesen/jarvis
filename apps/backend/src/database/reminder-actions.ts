import { randomBytes } from 'node:crypto';
import sql from 'mssql';
import type { ReminderAction, ReminderActions } from '../proactive/reminder-actions.js';
import { localTimeLabel } from '../proactive/time.js';

// Check the delivered occurrence again under lock when consuming it. An edit clears last_delivery.
// An owner schedule normally advances its fire_at before the owner can answer.
const sources = (lock = '') => `FROM dbo.reminder_actions a
  LEFT JOIN dbo.owner_reminder_schedules s ${lock} ON a.occurrence_at IS NOT NULL AND s.id=a.reminder_id
    AND s.owner_object_id=a.owner_object_id AND s.kind=N'task'
  LEFT JOIN dbo.owner_reminder_schedules series ${lock} ON series.id=s.snooze_series_id
    AND series.owner_object_id=a.owner_object_id
  LEFT JOIN dbo.proactive_reminders p ${lock} ON a.occurrence_at IS NULL AND p.id=a.reminder_id
    AND p.owner_object_id=a.owner_object_id
  WHERE a.owner_object_id=@owner AND a.id=@id`;
const current = `((s.item_id=a.item_id AND (s.snooze_series_id IS NULL OR series.state<>N'cancelled') AND (
    (s.last_fire_at=a.occurrence_at AND s.state IN (N'completed',N'scheduled') AND s.last_delivery=N'provider_accepted')
    OR (s.fire_at=a.occurrence_at AND s.state=N'failed' AND s.accepted_recipient_count>0)))
  OR (p.item_id=a.item_id AND (p.state=N'sent' OR (p.state=N'failed' AND EXISTS (
    SELECT 1 FROM dbo.automatic_reminder_receipts r WHERE r.reminder_id=p.id AND r.accepted=1)))))`;

export function createReminderActions(pool: sql.ConnectionPool, owner: string): ReminderActions {
  const request = (id: string) => pool.request().input('owner', sql.UniqueIdentifier, owner)
    .input('id', sql.UniqueIdentifier, id);
  return {
    async prepare(reminderId, itemId, targetHash, occurrence) {
      const { recordset } = await pool.request()
        .input('owner', sql.UniqueIdentifier, owner).input('reminder', sql.UniqueIdentifier, reminderId)
        .input('item', sql.UniqueIdentifier, itemId).input('target', sql.Char(64), targetHash)
        .input('at', sql.DateTime2, occurrence ?? null)
        .query<{ id: string }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @id uniqueidentifier, @original char(64), @originalItem uniqueidentifier;
          SELECT @id=id, @original=target_hash, @originalItem=item_id FROM dbo.reminder_actions WITH (UPDLOCK,HOLDLOCK)
            WHERE owner_object_id=@owner AND reminder_id=@reminder
              AND (occurrence_at=@at OR (occurrence_at IS NULL AND @at IS NULL));
          IF @id IS NULL
          BEGIN
            SET @id=NEWID();
            INSERT dbo.reminder_actions (id,owner_object_id,reminder_id,item_id,occurrence_at,target_hash)
              VALUES (@id,@owner,@reminder,@item,@at,@target);
          END
          COMMIT TRANSACTION;
          IF @original IS NULL OR (@original=@target AND @originalItem=@item) SELECT @id AS id;`);
      return recordset?.[0]?.id.toLowerCase();
    },
    async read(id) {
      const { recordset } = await request(id).query<ReminderAction>(`SELECT a.target_hash AS targetHash,
        s.task_identity AS taskIdentity, COALESCE(p.original_key,p.reminder_key) AS reminderKey,
        p.due_at AS dueAt,
        a.snoozed_until AS fireAt,
        CASE WHEN a.outcome='completing' AND a.claimed_at < DATEADD(minute,-2,SYSUTCDATETIME()) THEN 'unverified'
          WHEN a.outcome IS NOT NULL THEN a.outcome
          WHEN ${current} THEN NULL
          WHEN series.state=N'cancelled' THEN 'gone'
          WHEN s.state IN (N'sending',N'retrying') OR p.state IN (N'pending',N'snoozed') THEN 'busy'
          WHEN s.reason=N'task_completed' THEN 'already_done'
          WHEN s.state=N'cancelled' OR (s.id IS NULL AND p.id IS NULL) THEN 'gone'
          ELSE 'changed' END AS outcome ${sources()};`);
      return recordset[0];
    },
    async claim(id, outcome, fireAt) {
      const { recordset } = await request(id)
        .input('outcome', sql.VarChar(16), outcome).input('fireAt', sql.DateTime2, fireAt)
        .input('local', sql.Char(5), fireAt ? localTimeLabel(fireAt) : null)
        .input('key', sql.Char(64), randomBytes(32).toString('hex'))
        .query<{ fireAt: Date | null }>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @claimed bit=0, @repeatAt datetime2(7);
          UPDATE a SET outcome=@outcome, snoozed_until=@fireAt, claimed_at=SYSUTCDATETIME(),
            @repeatAt=CASE WHEN s.state=N'scheduled' THEN s.fire_at
                           WHEN series.state=N'scheduled' THEN series.fire_at END
            ${sources('WITH (UPDLOCK,HOLDLOCK)')}
            AND a.outcome IS NULL AND ${current}
            AND (@fireAt IS NULL OR p.id IS NULL OR (SELECT COUNT(*) FROM dbo.proactive_reminders WITH (UPDLOCK,HOLDLOCK)
              WHERE owner_object_id=@owner AND state IN (N'pending',N'snoozed')) < 100);
          IF @@ROWCOUNT=1
          BEGIN
            SET @claimed=1;
            -- The series reaches the owner first. Return and persist that time, even on a re-snooze.
            IF @repeatAt <= @fireAt
            BEGIN
              SET @fireAt=@repeatAt;
              UPDATE dbo.reminder_actions SET snoozed_until=@fireAt WHERE owner_object_id=@owner AND id=@id;
            END
            ELSE IF @fireAt IS NOT NULL
            BEGIN
              IF EXISTS (SELECT 1 FROM dbo.reminder_actions WHERE id=@id AND owner_object_id=@owner AND occurrence_at IS NOT NULL)
                INSERT dbo.owner_reminder_schedules
                  (id,owner_object_id,idempotency_key,task_identity,task_title,fire_at,local_time,snooze_target,snooze_series_id)
                  SELECT NEWID(),@owner,@key,s.task_identity,s.task_title,@fireAt,@local,a.target_hash,
                    COALESCE(s.snooze_series_id, CASE WHEN s.cadence IS NOT NULL THEN s.id END) ${sources()};
              ELSE
                INSERT dbo.proactive_reminders
                  (id,owner_object_id,reminder_key,original_key,deadline_alert_key,fire_at,due_at,title,snooze_target,state)
                  SELECT NEWID(),@owner,LEFT(@key,32),COALESCE(p.original_key,p.reminder_key),
                    p.deadline_alert_key,@fireAt,p.due_at,p.title,a.target_hash,N'snoozed' ${sources()};
            END
          END
          COMMIT TRANSACTION;
          IF @claimed=1 SELECT @fireAt AS fireAt;`);
      return recordset?.[0];
    },
    async finish(id, result) {
      const update = await request(id).input('result', sql.VarChar(16), result)
        .query(`UPDATE dbo.reminder_actions SET outcome=@result
          WHERE owner_object_id=@owner AND id=@id AND outcome='completing';`);
      if (update.rowsAffected[0] !== 1) throw new Error('Reminder completion could not be recorded');
    },
  };
}
