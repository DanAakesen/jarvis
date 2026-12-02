IF EXISTS (SELECT 1 FROM dbo.proactive_items WHERE fewer_at IS NOT NULL)
  THROW 51000, 'Retain owner feedback before reverting this migration.', 1;
ALTER TABLE dbo.proactive_items DROP COLUMN fewer_at;
