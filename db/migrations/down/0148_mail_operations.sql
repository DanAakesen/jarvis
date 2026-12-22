IF EXISTS (SELECT 1 FROM dbo.mail_operations) OR EXISTS (SELECT 1 FROM dbo.mail_draft_sources)
  THROW 50000, 'Retain mail receipts and draft links on application rollback.', 1;
DROP TABLE dbo.mail_draft_sources;
DROP TABLE dbo.mail_operations;
DROP TABLE dbo.mail_accounts;
