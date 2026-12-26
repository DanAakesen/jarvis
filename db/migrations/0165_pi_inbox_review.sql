-- The greeting and its still-owed post-run review commit together.
ALTER TABLE dbo.pi_message ADD inbox_review varchar(12) NULL;
EXEC(N'CREATE INDEX IX_pi_message_pending_review ON dbo.pi_message(owner_object_id, id)
  INCLUDE(run_id, inbox_review) WHERE inbox_review IS NOT NULL');
