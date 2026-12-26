IF EXISTS (SELECT 1 FROM dbo.pi_message WHERE inbox_review IS NOT NULL)
  THROW 51000, 'Resolve pending or uncertain Inbox reviews before rollback.', 1;
DROP INDEX IX_pi_message_pending_review ON dbo.pi_message;
ALTER TABLE dbo.pi_message DROP COLUMN inbox_review;
