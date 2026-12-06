ALTER TABLE dbo.proactive_event_batches ADD digest_window nvarchar(16) NULL;
EXEC(N'CREATE UNIQUE INDEX UX_proactive_event_batches_digest_window
  ON dbo.proactive_event_batches (owner_object_id, digest_window)
  WHERE digest_window IS NOT NULL;');
