-- A successful look without a greeting owes a review on the run itself.
-- NULL means no obligation, including all historical runs and completed reviews.
ALTER TABLE dbo.proactive_runs ADD inbox_review_deferrals tinyint NULL, inbox_review_claim uniqueidentifier NULL;
EXEC(N'CREATE UNIQUE INDEX UX_pi_run_review_claim ON dbo.proactive_runs(owner_object_id, inbox_review_claim)
  WHERE inbox_review_claim IS NOT NULL');
EXEC(N'CREATE INDEX IX_pi_run_review_pending ON dbo.proactive_runs(owner_object_id, inbox_review_deferrals, finished_at)
  WHERE inbox_review_deferrals IS NOT NULL');
