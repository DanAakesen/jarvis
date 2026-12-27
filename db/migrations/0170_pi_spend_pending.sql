-- Holds and completed charges waiting for the spend ledger. No turn, event, or delivery row.
CREATE TABLE dbo.pi_spend_pending (
  owner_object_id uniqueidentifier NOT NULL,
  run_id uniqueidentifier NOT NULL,
  month_key char(7) NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('scoring','rehearsal')),
  created_at datetime2(7) NOT NULL,
  cap_charge_dkk decimal(12,6) NOT NULL CHECK (cap_charge_dkk >= 0),
  estimated_dkk decimal(9,4) NULL CHECK (estimated_dkk >= 0),
  input_tokens int NULL, output_tokens int NULL,
  cached_tokens int NULL, cache_write_tokens int NULL, estimated_input bit NULL,
  CONSTRAINT PK_pi_spend_pending PRIMARY KEY (owner_object_id, run_id)
);
ALTER TABLE dbo.proactive_spend ADD judgment_cached_tokens int NULL, judgment_cache_write_tokens int NULL;
-- Read the hold OR the corresponding posted charge. A transaction moves between them.
EXEC(N'CREATE VIEW dbo.pi_budget_spend AS
  SELECT owner_object_id, run_id, month_key, kind, created_at, input_tokens, output_tokens, estimated_dkk, cap_charge_dkk
    FROM dbo.proactive_spend
  UNION ALL
  SELECT owner_object_id, run_id, month_key, kind, created_at, input_tokens, output_tokens, estimated_dkk, cap_charge_dkk
    FROM dbo.pi_spend_pending');
