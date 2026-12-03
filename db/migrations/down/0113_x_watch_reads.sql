IF EXISTS (SELECT 1 FROM dbo.x_watch_reads)
  THROW 51000, 'Rollback would discard X usage estimates.', 1;
DROP TABLE dbo.x_watch_reads;
