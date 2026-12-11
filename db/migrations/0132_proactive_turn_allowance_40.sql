ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_background_turns_per_day;
ALTER TABLE dbo.proactive_settings WITH CHECK ADD CONSTRAINT CK_proactive_settings_background_turns_per_day
  CHECK (background_turns_per_day BETWEEN 1 AND 40);
