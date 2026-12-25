-- What an autonomous PI wake attempted and on which claimed events, written ahead of the external write. A later wake that judges
-- the same events again asks before writing, so a crash or a failed turn does not repeat the change.
ALTER TABLE dbo.pi_action_receipts
  ADD operation_key char(64) NULL,
  source_events nvarchar(max) NULL
    CONSTRAINT CK_pi_action_receipts_source_events CHECK (source_events IS NULL OR ISJSON(source_events) = 1);

EXEC(N'CREATE INDEX IX_pi_action_receipts_operation
  ON dbo.pi_action_receipts (owner_object_id, operation_key)
  WHERE operation_key IS NOT NULL;');
