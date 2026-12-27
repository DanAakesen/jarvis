-- Roll back the application with these columns in place. Never erase the evidence that stops a retained change being acted on twice.
IF COL_LENGTH('dbo.pi_action_receipts', 'operation_key') IS NOT NULL
BEGIN
  EXEC(N'IF EXISTS (SELECT 1 FROM dbo.pi_action_receipts WHERE operation_key IS NOT NULL)
    THROW 51000, ''Existing operation links prevent removal of duplicate protection.'', 1;');
  DROP INDEX IX_pi_action_receipts_operation ON dbo.pi_action_receipts;
  ALTER TABLE dbo.pi_action_receipts DROP CONSTRAINT CK_pi_action_receipts_source_events;
  ALTER TABLE dbo.pi_action_receipts DROP COLUMN source_events, operation_key;
END;
