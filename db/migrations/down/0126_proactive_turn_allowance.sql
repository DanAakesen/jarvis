IF EXISTS (SELECT 1 FROM dbo.proactive_settings WHERE background_turns_per_day > 12)
  THROW 50126, 'Reduce saved daily turn allowances above 12 before reverting this migration.', 1;
ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_background_turns_per_day;
ALTER TABLE dbo.proactive_settings WITH CHECK ADD CONSTRAINT CK_proactive_settings_background_turns_per_day
  CHECK (background_turns_per_day BETWEEN 1 AND 12);
