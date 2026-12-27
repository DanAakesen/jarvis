IF EXISTS (SELECT 1 FROM dbo.pi_message WHERE inbox_review_claim IS NOT NULL OR inbox_review_deferrals IS NOT NULL)
  THROW 51000, 'Resolve claimed Inbox reviews before rollback.', 1;
DROP INDEX UX_pi_message_review_claim ON dbo.pi_message;
ALTER TABLE dbo.pi_message DROP COLUMN inbox_review_claim, inbox_review_deferrals;
