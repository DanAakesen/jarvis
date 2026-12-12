-- Old registrations have neither the new categories nor the new Focus policy.
ALTER TABLE dbo.approval_notification_registrations ADD reminder_actions bit NOT NULL
  CONSTRAINT DF_approval_notification_registrations_reminder_actions DEFAULT 0;

-- A snooze has its own delivery receipts. Keep the original task match separate from its new deduplication key.
ALTER TABLE dbo.proactive_reminders ADD original_key char(32) COLLATE Latin1_General_100_BIN2 NULL,
  snooze_target char(64) NULL;
-- Older tickers only poll pending rows. They must not cancel an unfamiliar snooze during rollout.
ALTER TABLE dbo.proactive_reminders DROP CONSTRAINT CK_proactive_reminders_state;
ALTER TABLE dbo.proactive_reminders ADD CONSTRAINT CK_proactive_reminders_state CHECK (
  state IN (N'pending', N'snoozed', N'sent', N'cancelled', N'expired', N'failed', N'suppressed')
);
ALTER TABLE dbo.owner_reminder_schedules ADD snooze_target char(64) NULL, snooze_series_id uniqueidentifier NULL;

CREATE TABLE dbo.reminder_actions (
  id uniqueidentifier NOT NULL CONSTRAINT PK_reminder_actions PRIMARY KEY DEFAULT NEWID(),
  owner_object_id uniqueidentifier NOT NULL,
  reminder_id uniqueidentifier NOT NULL,
  item_id uniqueidentifier NOT NULL,
  occurrence_at datetime2(7) NULL, -- NULL for a single-use automatic reminder row
  target_hash char(64) NOT NULL,
  outcome varchar(16) NULL,
  claimed_at datetime2(7) NULL,
  snoozed_until datetime2(7) NULL,
  CONSTRAINT UQ_reminder_actions_occurrence UNIQUE (owner_object_id, reminder_id, occurrence_at),
  CONSTRAINT CK_reminder_actions_outcome CHECK (outcome IN ('completing', 'done', 'stopped', 'moved', 'changed', 'unverified'))
);
