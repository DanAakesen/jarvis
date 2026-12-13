IF EXISTS (SELECT 1 FROM dbo.owner_reminder_schedules WITH (TABLOCKX, HOLDLOCK) WHERE kind <> N'task')
  THROW 51000, 'Calendar event alerts and their delivery evidence must be retained before rollback', 1;

DROP TABLE dbo.owner_reminder_calendar_events;
DROP INDEX IX_owner_reminder_schedules_owner_kind_state_fire ON dbo.owner_reminder_schedules;
ALTER TABLE dbo.owner_reminder_schedules DROP CONSTRAINT CK_owner_reminder_schedules_kind;
ALTER TABLE dbo.owner_reminder_schedules DROP CONSTRAINT DF_owner_reminder_schedules_kind;
ALTER TABLE dbo.owner_reminder_schedules DROP COLUMN kind;

ALTER TABLE dbo.owner_reminder_schedules DROP CONSTRAINT CK_owner_reminder_schedules_reason;
ALTER TABLE dbo.owner_reminder_schedules ADD CONSTRAINT CK_owner_reminder_schedules_reason CHECK (
  reason IS NULL OR reason IN (
    N'cancelled', N'task_completed', N'task_missing', N'task_ambiguous', N'task_unavailable',
    N'quiet_hours', N'no_subscription', N'provider_unavailable', N'provider_rejected',
    N'apns_invalid_token', N'registration_removed', N'registration_expired',
    N'verification_exhausted', N'retries_exhausted', N'missed_time', N'rescheduled',
    N'delivery_failed', N'delivery_evidence_unavailable'
  )
);
