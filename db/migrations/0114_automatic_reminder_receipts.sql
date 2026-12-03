CREATE TABLE dbo.automatic_reminder_receipts (
  reminder_id uniqueidentifier NOT NULL REFERENCES dbo.proactive_reminders(id) ON DELETE CASCADE,
  registration_id uniqueidentifier NOT NULL,
  notification_id varchar(64) NOT NULL,
  accepted bit NOT NULL DEFAULT 0,
  uncertain bit NOT NULL DEFAULT 0,
  lease_token uniqueidentifier NULL,
  lease_until datetime2(3) NULL,
  CONSTRAINT PK_automatic_reminder_receipts PRIMARY KEY (reminder_id, registration_id)
);
