IF EXISTS (SELECT 1 FROM dbo.pi_spend_pending)
  OR EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE judgment_cached_tokens IS NOT NULL OR judgment_cache_write_tokens IS NOT NULL)
  THROW 51001, 'Cannot remove pending spend or judgment usage', 1;
DROP VIEW dbo.pi_budget_spend;
DROP TABLE dbo.pi_spend_pending;
ALTER TABLE dbo.proactive_spend DROP COLUMN judgment_cached_tokens, judgment_cache_write_tokens;
