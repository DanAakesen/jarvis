IF EXISTS (SELECT 1 FROM dbo.proactive_items WHERE DATALENGTH(body) > 1000)
  THROW 51160, 'Proactive items hold text longer than 500 characters; it is the only copy of an automatic monitoring finding. Retain it before reverting this migration.', 1;
ALTER TABLE dbo.proactive_items ALTER COLUMN body nvarchar(500) NOT NULL;
