-- The owner settings are global. Preserve the most recent saved Proactive preferences
-- as the initial About me text without replacing an existing profile.
DECLARE @guidance nvarchar(1000);
SELECT TOP (1) @guidance = guidance FROM dbo.proactive_settings
WHERE LEN(LTRIM(RTRIM(guidance))) > 0
ORDER BY updated_at DESC, owner_object_id;

IF @guidance IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM dbo.settings AS setting
  CROSS APPLY OPENJSON(N'[' + setting.value + N']') AS item
  WHERE setting.scope=N'global' AND setting.[key]=N'profile.about_me'
    AND item.[key]=N'0' AND item.[type]=1 AND LEN(item.[value]) > 0
)
BEGIN
  DECLARE @profileJson nvarchar(max) = N'"' + STRING_ESCAPE(@guidance, 'json') + N'"';

  UPDATE dbo.settings SET value = @profileJson, updated_at = SYSUTCDATETIME()
  WHERE scope = N'global' AND [key] = N'profile.about_me';

  IF @@ROWCOUNT = 0
    INSERT dbo.settings (scope, [key], value) VALUES (N'global', N'profile.about_me', @profileJson);

  INSERT dbo.profile_history (field, revision, content, changed_by)
  SELECT N'about_me', ISNULL(MAX(revision), 0) + 1, @guidance, N'owner'
  FROM dbo.profile_history WHERE field = N'about_me';
END;
