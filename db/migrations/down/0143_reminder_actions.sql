IF EXISTS (SELECT 1 FROM dbo.proactive_reminders WHERE state = N'snoozed')
  OR EXISTS (SELECT 1 FROM dbo.owner_reminder_schedules WHERE snooze_target IS NOT NULL AND state IN (N'scheduled', N'sending', N'retrying'))
  OR EXISTS (SELECT 1 FROM dbo.reminder_actions WHERE outcome = 'completing' AND claimed_at >= DATEADD(minute,-2,SYSUTCDATETIME()))
  THROW 51000, 'Resolve pending reminder actions and snoozes before reverting', 1;

DROP TABLE dbo.reminder_actions;
ALTER TABLE dbo.proactive_reminders DROP COLUMN original_key, snooze_target;
ALTER TABLE dbo.proactive_reminders DROP CONSTRAINT CK_proactive_reminders_state;
ALTER TABLE dbo.proactive_reminders ADD CONSTRAINT CK_proactive_reminders_state CHECK (
  state IN (N'pending', N'sent', N'cancelled', N'expired', N'failed', N'suppressed')
);
ALTER TABLE dbo.owner_reminder_schedules DROP COLUMN snooze_target, snooze_series_id;
ALTER TABLE dbo.approval_notification_registrations DROP CONSTRAINT DF_approval_notification_registrations_reminder_actions;
ALTER TABLE dbo.approval_notification_registrations DROP COLUMN reminder_actions;
