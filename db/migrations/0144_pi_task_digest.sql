-- The same obligation on the same source survives deletion and a change of item number.
IF COL_LENGTH('dbo.pi_action_receipts', 'task_digest') IS NULL
  ALTER TABLE dbo.pi_action_receipts ADD task_digest char(64) NULL;
