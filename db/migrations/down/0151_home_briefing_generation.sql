IF EXISTS (SELECT 1 FROM dbo.proactive_spend WHERE kind = 'home')
  THROW 51151, 'Home briefing spend rows exist; they count toward the monthly cap. Review them before reverting this migration.', 1;
IF EXISTS (SELECT 1 FROM dbo.home_briefing_settings)
  THROW 51152, 'Preserve the Home briefing monthly ceiling on application rollback.', 1;
DROP TABLE dbo.home_briefing_generation;
DROP TABLE dbo.home_briefing_settings;
ALTER TABLE dbo.proactive_spend DROP CONSTRAINT CK_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend WITH CHECK ADD CONSTRAINT CK_proactive_spend_kind
  CHECK (kind IN ('turn', 'scoring', 'rehearsal'));
