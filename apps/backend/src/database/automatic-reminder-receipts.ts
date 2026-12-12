import { createHash, randomUUID } from 'node:crypto';
import sql from 'mssql';
import type { AutomaticReminderOccurrence } from '../proactive/push-delivery.js';

export function automaticReminderNotificationId(ids: readonly string[]) {
  return 'reminder-' + createHash('sha256').update(ids.map(id => id.toLowerCase()).sort().join(',')).digest('hex').slice(0, 48);
}

interface Receipt {
  reminderId: string;
  registrationId: string;
  notificationId: string;
  accepted: boolean;
  uncertain: boolean;
  claimed: boolean;
}

export function createAutomaticReminderReceipts(pool: sql.ConnectionPool, owner: string) {
  return {
    async claim(occurrences: readonly AutomaticReminderOccurrence[], registrations: string[], now: Date) {
      const token = randomUUID();
      const notificationId = automaticReminderNotificationId(occurrences.map(o => o.id));
      const result = await pool.request()
        .input('owner', sql.UniqueIdentifier, owner)
        .input('occurrences', sql.NVarChar(sql.MAX), JSON.stringify(occurrences.map(o => ({
          id: o.id, fireAt: o.leaseUntil.toISOString(), singleId: automaticReminderNotificationId([o.id]),
        }))))
        .input('devicesJson', sql.NVarChar(sql.MAX), JSON.stringify(registrations))
        .input('notification', sql.VarChar(64), notificationId)
        .input('token', sql.UniqueIdentifier, token)
        .input('now', sql.DateTime2(3), now)
        .query<Receipt>(`SET XACT_ABORT ON;
          BEGIN TRANSACTION;
          DECLARE @rows TABLE (id uniqueidentifier PRIMARY KEY, lease_until datetime2(7), single_id varchar(64));
          INSERT @rows SELECT p.id,p.fire_at,o.singleId FROM dbo.proactive_reminders p WITH (UPDLOCK,HOLDLOCK)
            JOIN OPENJSON(@occurrences) WITH (id uniqueidentifier, fireAt datetime2(7), singleId varchar(64)) o
              ON p.id=o.id AND p.fire_at=o.fireAt
            WHERE p.owner_object_id=@owner AND p.state IN (N'pending',N'snoozed') AND p.fire_at>@now;
          IF (SELECT COUNT(*) FROM @rows) <> (SELECT COUNT(*) FROM OPENJSON(@occurrences))
            THROW 51010, 'Automatic reminder claim expired', 1;
          DECLARE @devices TABLE (id uniqueidentifier PRIMARY KEY);
          INSERT @devices SELECT CONVERT(uniqueidentifier,value) FROM OPENJSON(@devicesJson);
          INSERT dbo.automatic_reminder_receipts (reminder_id,registration_id,notification_id)
            SELECT p.id,d.id,CASE WHEN registration.reminder_actions=1 AND registration.show_actions=1
              THEN p.single_id ELSE COALESCE((SELECT TOP (1) old.notification_id FROM dbo.automatic_reminder_receipts old
                WHERE old.reminder_id=p.id ORDER BY old.registration_id),@notification) END
            FROM @rows p CROSS JOIN @devices d
            LEFT JOIN dbo.approval_notification_registrations registration
              ON registration.registration_id=d.id AND registration.owner_object_id=@owner
            WHERE NOT EXISTS (SELECT 1 FROM dbo.automatic_reminder_receipts r LEFT JOIN @devices live ON live.id=r.registration_id
              WHERE r.reminder_id=p.id AND (live.id IS NOT NULL OR r.accepted=1 OR r.uncertain=1 OR r.lease_token IS NOT NULL));
          UPDATE r SET uncertain=IIF(r.lease_token IS NOT NULL,1,r.uncertain), lease_token=@token, lease_until=p.lease_until
            FROM dbo.automatic_reminder_receipts r JOIN @rows p ON p.id=r.reminder_id
            JOIN @devices d ON d.id=r.registration_id
            WHERE r.accepted=0 AND (r.lease_until IS NULL OR r.lease_until<=@now);
          SELECT LOWER(CONVERT(char(36),r.reminder_id)) AS reminderId,
              LOWER(CONVERT(char(36),r.registration_id)) AS registrationId, r.notification_id AS notificationId,
              r.accepted, CONVERT(bit,IIF(r.uncertain=1 OR r.lease_token<>@token,1,0)) AS uncertain,
              CONVERT(bit,IIF(r.lease_token=@token,1,0)) AS claimed
            FROM dbo.automatic_reminder_receipts r JOIN @rows p ON p.id=r.reminder_id;
          COMMIT TRANSACTION;`);
      return { token, rows: result.recordset };
    },
    async regroup(token: string, registrationId: string, previous: string, next: string, count: number) {
      const result = await pool.request().input('token', sql.UniqueIdentifier, token)
        .input('registration', sql.UniqueIdentifier, registrationId).input('previous', sql.VarChar(64), previous)
        .input('next', sql.VarChar(64), next)
        .query(`UPDATE dbo.automatic_reminder_receipts SET notification_id=@next
          WHERE lease_token=@token AND registration_id=@registration AND notification_id=@previous AND uncertain=0;`);
      if (result.rowsAffected[0] !== count) throw new Error('Automatic reminder receipt group changed');
    },
    async finish(token: string, registrationId: string, notificationId: string, accepted: boolean, uncertain: boolean) {
      const result = await pool.request()
        .input('token', sql.UniqueIdentifier, token).input('registration', sql.UniqueIdentifier, registrationId)
        .input('notification', sql.VarChar(64), notificationId).input('accepted', sql.Bit, accepted).input('uncertain', sql.Bit, uncertain)
        .query(`UPDATE dbo.automatic_reminder_receipts SET accepted=@accepted, uncertain=IIF(@uncertain=1,1,uncertain), lease_token=NULL, lease_until=NULL
          WHERE lease_token=@token AND registration_id=@registration AND notification_id=@notification;`);
      if (!result.rowsAffected[0]) throw new Error('Automatic reminder receipt lease changed');
    },
  };
}
export type AutomaticReminderReceipts = ReturnType<typeof createAutomaticReminderReceipts>;
