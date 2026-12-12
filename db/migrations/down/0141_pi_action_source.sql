-- Only after retiring revisions which read these links. The original receipts and messages remain.
IF COL_LENGTH('dbo.pi_action_receipts', 'source_event_id') IS NOT NULL
  ALTER TABLE dbo.pi_action_receipts DROP COLUMN source_event_id;
IF COL_LENGTH('dbo.pi_action_receipts', 'job_key') IS NOT NULL
  ALTER TABLE dbo.pi_action_receipts DROP COLUMN job_key;
