IF EXISTS (SELECT 1 FROM dbo.conversation_drafts WHERE handoff_run IS NOT NULL)
  THROW 51157, 'Draft handoff runs exist; they are the evidence of which draft revisions were stopped passages added one after another, and a Send of any revision inside one needs them to leave the passages after it and refuse the stale composites. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_drafts DROP CONSTRAINT CK_conversation_drafts_handoff_run;
ALTER TABLE dbo.conversation_drafts DROP COLUMN handoff_run;
