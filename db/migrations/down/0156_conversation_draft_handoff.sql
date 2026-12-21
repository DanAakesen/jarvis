IF EXISTS (SELECT 1 FROM dbo.conversation_drafts WHERE handoff_revision IS NOT NULL OR superseded_revision IS NOT NULL)
  THROW 51156, 'Draft handoff or superseded-revision markers exist; they are the evidence of which draft revision held a stopped passage and that a composite revision was already sent without it, and must not be resent blind. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_drafts DROP COLUMN handoff_revision, handoff_id, handoff_start, handoff_digest, superseded_revision;
