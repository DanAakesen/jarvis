-- Roll back the application with this column in place. Never erase evidence of a prior task.
IF COL_LENGTH('dbo.pi_action_receipts', 'task_digest') IS NOT NULL
BEGIN
  EXEC(N'IF EXISTS (SELECT 1 FROM dbo.pi_action_receipts WHERE task_digest IS NOT NULL)
    THROW 51000, ''Existing task digests prevent removal of duplicate protection.'', 1;');
  ALTER TABLE dbo.pi_action_receipts DROP COLUMN task_digest;
END;
