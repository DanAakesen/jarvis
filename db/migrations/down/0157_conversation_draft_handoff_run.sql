IF EXISTS (SELECT 1 FROM dbo.conversation_drafts WHERE handoff_run_revision IS NOT NULL)
  THROW 51157, 'Draft handoff runs exist; they are the evidence of which draft revisions were stopped passages added one after another, and a Send of the revision before the first one needs them to leave the passages and refuse the stale composites. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_drafts DROP COLUMN handoff_run_revision, handoff_run_base, handoff_run_start, handoff_run_digest;
