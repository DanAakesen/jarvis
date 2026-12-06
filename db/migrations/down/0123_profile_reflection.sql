IF EXISTS (SELECT 1 FROM dbo.profile_reflection_cursor WHERE last_message_id > 0)
  THROW 51000, 'Profile reflection has advanced its cursor; refusing to discard it.', 1;
IF EXISTS (
  SELECT 1 FROM dbo.profile_history_sources AS links
  JOIN dbo.profile_history AS history
    ON history.field=links.field AND history.revision=links.revision
  WHERE history.source_message_id IS NULL OR history.source_message_id<>links.message_id
)
  THROW 51000, 'Profile history has additional source links; refusing to discard them.', 1;

DROP TABLE dbo.profile_history_sources;
DROP TABLE dbo.profile_reflection_cursor;
