IF EXISTS (SELECT 1 FROM dbo.proactive_runs WHERE inbox_review_deferrals IS NOT NULL OR inbox_review_claim IS NOT NULL)
  THROW 51001, 'Cannot remove pending, held or started run reviews', 1;
DROP INDEX IX_pi_run_review_pending ON dbo.proactive_runs;
DROP INDEX UX_pi_run_review_claim ON dbo.proactive_runs;
ALTER TABLE dbo.proactive_runs DROP COLUMN inbox_review_deferrals, inbox_review_claim;
