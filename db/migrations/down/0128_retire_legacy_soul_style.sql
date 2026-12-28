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

DECLARE @originalSoul nvarchar(max) = N'';
IF @soulValue IS NOT NULL
  SELECT @originalSoul=[value] FROM OPENJSON(N'[' + @soulValue + N']') WHERE [key]=N'0';

-- Migration 0128 appended the suffix directly after the original Soul, so only that segment may be removed.
-- A later owner edit may add text around it. If the owner changed the segment itself, leave the Soul untouched.
-- Compare bytes and lengths: SQL string equality ignores trailing spaces.
DECLARE @current varbinary(max) = CONVERT(varbinary(max), @currentSoul);
DECLARE @original varbinary(max) = CONVERT(varbinary(max), @originalSoul);
DECLARE @folded varbinary(max) = CONVERT(varbinary(max), @originalSoul + @suffix);
DECLARE @suffixPosition bigint = 0, @otherPosition bigint = 0;
IF @suffix <> N''
BEGIN
  IF DATALENGTH(@current) >= DATALENGTH(@folded) AND SUBSTRING(@current, 1, DATALENGTH(@folded)) = @folded
    AND (DATALENGTH(@original) > 0 OR DATALENGTH(@current) = DATALENGTH(@folded))
    SET @suffixPosition = DATALENGTH(@original) / 2 + 1;
  ELSE IF NOT (DATALENGTH(@current) = DATALENGTH(@original) AND @current = @original)
  BEGIN
    -- The text before the segment changed. Only a single copy that the original never held is identifiable.
    -- CHARINDEX cannot search for more than 8000 bytes.
    IF DATALENGTH(@suffix) > 8000
      THROW 51000, 'Soul style rollback cannot tell which passage migration 0128 added; nothing was changed. Back up the current Soul text, set the value of the global identity.description setting to soul_value from dbo.soul_style_retirement_0128 (use "" if it is NULL), retry the rollback, then reapply your later edits. If unsure, stop and reconcile by hand.', 1;
    SET @suffixPosition = CHARINDEX(@suffix COLLATE Latin1_General_100_BIN2, @currentSoul COLLATE Latin1_General_100_BIN2);
    IF @suffixPosition > 0
    BEGIN
      SET @otherPosition = CHARINDEX(@suffix COLLATE Latin1_General_100_BIN2,
        @currentSoul COLLATE Latin1_General_100_BIN2, @suffixPosition + 1);
      IF @otherPosition > 0 OR CHARINDEX(@suffix COLLATE Latin1_General_100_BIN2,
        @originalSoul COLLATE Latin1_General_100_BIN2) > 0
        THROW 51000, 'Soul style rollback cannot tell which passage migration 0128 added; nothing was changed. Back up the current Soul text, set the value of the global identity.description setting to soul_value from dbo.soul_style_retirement_0128 (use "" if it is NULL), retry the rollback, then reapply your later edits. If unsure, stop and reconcile by hand.', 1;
    END;
  END;
END;
IF @suffixPosition > 0
  SET @currentSoul = STUFF(@currentSoul COLLATE Latin1_General_100_BIN2, @suffixPosition,
    DATALENGTH(@suffix) / 2, N'');

IF @currentJson IS NOT NULL AND DATALENGTH(@currentSoul) = 0 AND @hadSoul=0
  DELETE dbo.settings WHERE scope=N'global' AND [key]=N'identity.description';
ELSE IF @currentJson IS NOT NULL AND (DATALENGTH(@currentSoul) > 0 OR @hadSoul=1)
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
