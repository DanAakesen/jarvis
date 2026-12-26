-- NULL means unknown, including historic rows. An explicit provider zero is preserved.
ALTER TABLE dbo.proactive_spend ADD
  cached_tokens int NULL,
  cache_write_tokens int NULL,
  estimated_input bit NULL;
