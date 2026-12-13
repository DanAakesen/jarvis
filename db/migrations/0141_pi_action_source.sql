-- The existing message transaction can credit an interrupted wake's exact change.
IF COL_LENGTH('dbo.pi_action_receipts', 'job_key') IS NULL
  ALTER TABLE dbo.pi_action_receipts ADD job_key char(64) NULL;
IF COL_LENGTH('dbo.pi_action_receipts', 'source_event_id') IS NULL
  ALTER TABLE dbo.pi_action_receipts ADD source_event_id uniqueidentifier NULL;
