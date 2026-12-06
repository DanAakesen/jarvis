IF EXISTS (SELECT 1 FROM dbo.profile_reflection_cursor WHERE last_message_id > 0)
  THROW 51000, 'Profile reflection has advanced its cursor; refusing to discard it.', 1;
IF EXISTS (SELECT 1 FROM dbo.profile_history_sources)
  THROW 51000, 'Profile history has source links; refusing to discard them.', 1;

DROP TABLE dbo.profile_history_sources;
DROP TABLE dbo.profile_reflection_cursor;
