IF EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE cached_tokens IS NOT NULL
  OR cache_write_tokens IS NOT NULL OR estimated_input IS NOT NULL)
  THROW 51000, 'Preserve PI usage accounting during rollback.', 1;
ALTER TABLE dbo.proactive_spend DROP COLUMN cached_tokens, cache_write_tokens, estimated_input;
