IF EXISTS (SELECT 1 FROM dbo.dictate_captures)
  THROW 51000, 'Dictate capture receipts must be retained for duplicate-write protection and undo; remove them explicitly before rollback.', 1;
DROP TABLE dbo.dictate_captures;
