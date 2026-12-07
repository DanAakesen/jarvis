DECLARE @hadSoul bit, @soulValue nvarchar(max), @hadTone bit, @toneValue nvarchar(max);
DECLARE @hadStyle bit, @styleValue nvarchar(max), @suffix nvarchar(max);
SELECT @hadSoul=had_soul, @soulValue=soul_value, @hadTone=had_tone, @toneValue=tone_value,
       @hadStyle=had_style, @styleValue=style_value, @suffix=folded_suffix
FROM dbo.soul_style_retirement_0128 WHERE id=1;
IF @@ROWCOUNT <> 1 THROW 51000, 'Soul style rollback snapshot is missing; refusing to lose legacy profile data.', 1;

DECLARE @currentJson nvarchar(max), @currentSoul nvarchar(max) = N'';
SELECT @currentJson=value FROM dbo.settings WHERE scope=N'global' AND [key]=N'identity.description';
IF @currentJson IS NOT NULL
  SELECT @currentSoul=[value] FROM OPENJSON(N'[' + @currentJson + N']') WHERE [key]=N'0' AND [type]=1;
DECLARE @beforeRollbackSoul nvarchar(max) = @currentSoul;

-- Strip only the exact suffix added by migration 0128. A later owner edit may
-- append text after it, so remove that exact segment wherever it remains intact.
-- If the owner changed the folded segment itself, leave the Soul untouched.
DECLARE @suffixPosition int = CASE WHEN @suffix=N'' THEN 0 ELSE
  CHARINDEX(@suffix COLLATE Latin1_General_100_BIN2_SC, @currentSoul COLLATE Latin1_General_100_BIN2_SC) END;
IF @suffixPosition > 0
  SET @currentSoul = STUFF(@currentSoul COLLATE Latin1_General_100_BIN2_SC, @suffixPosition,
    LEN((@suffix + N'#') COLLATE Latin1_General_100_BIN2_SC) - 1, N'');

IF @currentJson IS NOT NULL AND @currentSoul = N'' AND @hadSoul=0
  DELETE dbo.settings WHERE scope=N'global' AND [key]=N'identity.description';
ELSE IF @currentJson IS NOT NULL AND (@currentSoul <> N'' OR @hadSoul=1)
  UPDATE dbo.settings SET value=N'"' + STRING_ESCAPE(@currentSoul, 'json') + N'"', updated_at=SYSUTCDATETIME()
    WHERE scope=N'global' AND [key]=N'identity.description';

IF @currentSoul <> @beforeRollbackSoul
BEGIN
  INSERT dbo.profile_history (field, revision, content, changed_by)
  SELECT N'soul', ISNULL(MAX(revision), 0) + 1, @currentSoul, N'owner'
    FROM dbo.profile_history WHERE field=N'soul';
END;

IF @hadTone=1
BEGIN
  UPDATE dbo.settings SET value=@toneValue, updated_at=SYSUTCDATETIME()
    WHERE scope=N'global' AND [key]=N'personality.tone';
  IF @@ROWCOUNT=0 INSERT dbo.settings (scope, [key], value) VALUES (N'global', N'personality.tone', @toneValue);
END;
IF @hadStyle=1
BEGIN
  UPDATE dbo.settings SET value=@styleValue, updated_at=SYSUTCDATETIME()
    WHERE scope=N'global' AND [key]=N'personality.custom_instructions';
  IF @@ROWCOUNT=0 INSERT dbo.settings (scope, [key], value) VALUES (N'global', N'personality.custom_instructions', @styleValue);
END;

DROP TABLE dbo.soul_style_retirement_0128;
