IF EXISTS (SELECT 1 FROM dbo.proactive_settings WHERE background_turns_per_day > 30)
  THROW 50132, 'Reduce saved daily turn allowances above 30 before reverting this migration.', 1;
ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_background_turns_per_day;
ALTER TABLE dbo.proactive_settings WITH CHECK ADD CONSTRAINT CK_proactive_settings_background_turns_per_day
  CHECK (background_turns_per_day BETWEEN 1 AND 30);
