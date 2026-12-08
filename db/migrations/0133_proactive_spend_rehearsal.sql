ALTER TABLE dbo.proactive_spend DROP CONSTRAINT CK_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend WITH CHECK ADD CONSTRAINT CK_proactive_spend_kind
  CHECK (kind IN ('turn', 'scoring', 'rehearsal'));
