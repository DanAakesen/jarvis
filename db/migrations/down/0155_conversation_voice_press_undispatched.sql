IF EXISTS (SELECT 1 FROM dbo.conversation_submissions WHERE undispatched_at IS NOT NULL)
  THROW 51155, 'Undispatched Voice press markers exist; they are the only record that a saved press was never handed to the model and must not be resent blind. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_submissions DROP COLUMN undispatched_at;
