ALTER TABLE dbo.owner_reminder_schedules
  ADD kind nvarchar(16) COLLATE Latin1_General_100_BIN2 NOT NULL
    CONSTRAINT DF_owner_reminder_schedules_kind DEFAULT N'task';

ALTER TABLE dbo.owner_reminder_schedules DROP CONSTRAINT CK_owner_reminder_schedules_reason;
ALTER TABLE dbo.owner_reminder_schedules ADD CONSTRAINT CK_owner_reminder_schedules_reason CHECK (
  reason IS NULL OR reason IN (
    N'cancelled', N'task_completed', N'task_missing', N'task_ambiguous', N'task_unavailable',
    N'quiet_hours', N'no_subscription', N'provider_unavailable', N'provider_rejected',
    N'apns_invalid_token', N'registration_removed', N'registration_expired',
    N'verification_exhausted', N'retries_exhausted', N'missed_time', N'rescheduled',
    N'delivery_failed', N'delivery_evidence_unavailable',
    N'event_changed', N'event_unavailable', N'alerts_off'
  )
);

-- The new column is not resolvable by a constraint or an index in the same batch.
EXEC(N'
ALTER TABLE dbo.owner_reminder_schedules ADD CONSTRAINT CK_owner_reminder_schedules_kind CHECK (
  kind IN (N''task'', N''calendar_event'')
);
CREATE INDEX IX_owner_reminder_schedules_owner_kind_state_fire
  ON dbo.owner_reminder_schedules (owner_object_id, kind, state, fire_at);
');

CREATE TABLE dbo.owner_reminder_calendar_events (
  reminder_id uniqueidentifier NOT NULL
    CONSTRAINT PK_owner_reminder_calendar_events PRIMARY KEY
    CONSTRAINT FK_owner_reminder_calendar_events_schedules
      REFERENCES dbo.owner_reminder_schedules (id),
  owner_object_id uniqueidentifier NOT NULL,
  calendar_id nvarchar(1024) COLLATE Latin1_General_100_BIN2 NOT NULL,
  event_id nvarchar(1024) COLLATE Latin1_General_100_BIN2 NOT NULL,
  event_start datetime2(7) NOT NULL,
  all_day bit NOT NULL,
  minutes_before int NOT NULL,
  uses_default bit NOT NULL,
  place nvarchar(300) NOT NULL
    CONSTRAINT DF_owner_reminder_calendar_events_place DEFAULT N'',
  created_at datetime2(7) NOT NULL
    CONSTRAINT DF_owner_reminder_calendar_events_created_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT CK_owner_reminder_calendar_events_ids CHECK (
    LEN(calendar_id) BETWEEN 1 AND 1024 AND LEN(event_id) BETWEEN 1 AND 1024
  ),
  CONSTRAINT CK_owner_reminder_calendar_events_minutes CHECK (minutes_before BETWEEN 0 AND 40320)
);
