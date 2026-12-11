ALTER TABLE dbo.proactive_settings ADD guidance nvarchar(1000) NOT NULL
  CONSTRAINT DF_proactive_settings_guidance DEFAULT N'' WITH VALUES;

-- Compile after the column exists. Rows added after 0129 keep the old default.
EXEC(N'UPDATE settings
  SET guidance = snapshot.previous_value
  FROM dbo.proactive_settings AS settings
  JOIN dbo.proactive_guidance_rollback AS snapshot
    ON snapshot.owner_object_id = settings.owner_object_id;');
EXEC(N'ALTER TABLE dbo.proactive_settings WITH CHECK
  ADD CONSTRAINT CK_proactive_settings_guidance CHECK (LEN(guidance) <= 1000);');
DROP TABLE dbo.proactive_guidance_rollback;
