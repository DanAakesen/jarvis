IF EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE kind = 'rehearsal')
  THROW 50133, 'Rehearsal spend rows exist; they count toward the monthly cap. Review them before reverting this migration.', 1;
ALTER TABLE dbo.proactive_spend DROP CONSTRAINT CK_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend WITH CHECK ADD CONSTRAINT CK_proactive_spend_kind
  CHECK (kind IN ('turn', 'scoring'));
