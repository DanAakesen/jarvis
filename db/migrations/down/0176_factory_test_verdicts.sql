-- The rows are the only copy of Dan's private test notes, so they are not dropped silently.
IF EXISTS (SELECT 1 FROM dbo.factory_test_verdicts)
  THROW 51176, 'Refusing to drop factory_test_verdicts while it holds verdicts.', 1;
DROP TABLE dbo.factory_test_verdicts;
