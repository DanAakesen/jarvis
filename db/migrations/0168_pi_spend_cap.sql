-- Unpriced usage can have a cap charge without a reservation batch, e.g. a direct rehearsal.
-- Batch actuals take precedence. Existing rows retain their historical cost.
ALTER TABLE dbo.proactive_spend ADD cap_charge_dkk decimal(12,6) NULL;
