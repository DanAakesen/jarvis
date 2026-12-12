IF EXISTS (SELECT 1 FROM dbo.proactive_reminders WHERE original_key IS NOT NULL AND state = N'pending')
  OR EXISTS (SELECT 1 FROM dbo.owner_reminder_schedules WHERE snooze_target IS NOT NULL AND state IN (N'scheduled', N'sending', N'retrying'))
  OR EXISTS (SELECT 1 FROM dbo.reminder_actions WHERE outcome = 'completing' AND claimed_at >= DATEADD(minute,-2,SYSUTCDATETIME()))
  THROW 51000, 'Resolve pending reminder actions and snoozes before reverting', 1;

DROP TABLE dbo.reminder_actions;
ALTER TABLE dbo.proactive_reminders DROP COLUMN original_key, snooze_target;
ALTER TABLE dbo.owner_reminder_schedules DROP COLUMN snooze_target;
ALTER TABLE dbo.approval_notification_registrations DROP CONSTRAINT DF_approval_notification_registrations_reminder_actions;
ALTER TABLE dbo.approval_notification_registrations DROP COLUMN reminder_actions;
