-- Fold the legacy tone/style controls into Soul before removing their runtime fields.
-- Keep exact originals for rollback. This table is migration-only and is never read
-- or written by the application.
CREATE TABLE dbo.soul_style_retirement_0128 (
  id tinyint NOT NULL CONSTRAINT PK_soul_style_retirement_0128 PRIMARY KEY
    CONSTRAINT CK_soul_style_retirement_0128_id CHECK (id = 1),
  had_soul bit NOT NULL,
  soul_value nvarchar(max) NULL,
  had_tone bit NOT NULL,
  tone_value nvarchar(max) NULL,
  had_style bit NOT NULL,
  style_value nvarchar(max) NULL,
  folded_suffix nvarchar(max) NOT NULL
);

DECLARE @hadSoul bit = 0, @soulJson nvarchar(max), @soul nvarchar(max) = N'';
DECLARE @hadTone bit = 0, @toneJson nvarchar(max), @tone nvarchar(40);
DECLARE @hadStyle bit = 0, @styleJson nvarchar(max), @style nvarchar(max) = N'';
DECLARE @soulType int, @toneType int, @styleType int;
SELECT @soulJson = value, @hadSoul = 1 FROM dbo.settings
  WHERE scope=N'global' AND [key]=N'identity.description';
SELECT @toneJson = value, @hadTone = 1 FROM dbo.settings
  WHERE scope=N'global' AND [key]=N'personality.tone';
SELECT @styleJson = value, @hadStyle = 1 FROM dbo.settings
  WHERE scope=N'global' AND [key]=N'personality.custom_instructions';

IF @soulJson IS NOT NULL
  SELECT @soul = [value], @soulType=[type] FROM OPENJSON(N'[' + @soulJson + N']') WHERE [key]=N'0';
IF @toneJson IS NOT NULL
  SELECT @tone = [value], @toneType=[type] FROM OPENJSON(N'[' + @toneJson + N']') WHERE [key]=N'0';
IF @styleJson IS NOT NULL
  SELECT @style = [value], @styleType=[type] FROM OPENJSON(N'[' + @styleJson + N']') WHERE [key]=N'0';

IF (@hadSoul=1 AND ISNULL(@soulType, -1)<>1) OR (@hadTone=1 AND ISNULL(@toneType, -1)<>1) OR (@hadStyle=1 AND ISNULL(@styleType, -1)<>1)
  THROW 51000, 'A saved Soul or legacy style setting is not a JSON string; refusing to discard it.', 1;
IF @hadTone=1 AND @tone NOT IN (N'british_butler', N'warm', N'direct', N'playful')
  THROW 51000, 'A saved legacy tone is not supported; refusing to discard it.', 1;
IF @hadStyle=1 AND LEN((@style + N'#') COLLATE Latin1_General_100_CI_AS_SC) - 1 > 2_000
  THROW 51000, 'Legacy Style notes exceed their 2000-character limit; refusing to truncate them.', 1;

-- An unstored built-in default is not an owner preference. An explicitly saved
-- value, including the same preset, is preserved in the resulting Soul.
DECLARE @toneText nvarchar(500) = CASE @tone
  WHEN N'british_butler' THEN N'Courteous, composed and precise, with sparing dry wit; use British phrasing in English and natural idiomatic Danish in Danish.'
  WHEN N'warm' THEN N'Warm, friendly and encouraging.'
  WHEN N'direct' THEN N'Direct, concise and focused on the answer.'
  WHEN N'playful' THEN N'Playful and light-hearted when the situation allows.'
  ELSE N'' END;
DECLARE @suffix nvarchar(max) = N'';
IF NULLIF(LTRIM(RTRIM(@style)), N'') IS NOT NULL OR (@hadTone = 1 AND @toneText <> N'')
BEGIN
  SET @suffix = NCHAR(10) + NCHAR(10) + N'How I sound' + NCHAR(10) +
    CASE WHEN NULLIF(LTRIM(RTRIM(@style)), N'') IS NOT NULL
      THEN N'- ' + @style + CASE WHEN @toneText <> N'' THEN NCHAR(10) ELSE N'' END ELSE N'' END +
    CASE WHEN @hadTone = 1 AND @toneText <> N'' THEN N'- ' + @toneText ELSE N'' END;
END;

DECLARE @nextSoul nvarchar(max) = @soul + @suffix;
-- Use an SC collation and a sentinel to count trailing spaces and Unicode scalar
-- values exactly as the API limit does. Never truncate profile text in a migration.
IF LEN((@nextSoul + N'#') COLLATE Latin1_General_100_CI_AS_SC) - 1 > 3_000
  THROW 51000, 'Soul plus legacy style guidance exceeds the 3000-character limit; shorten it before applying migration 0128.', 1;

INSERT dbo.soul_style_retirement_0128
  (id, had_soul, soul_value, had_tone, tone_value, had_style, style_value, folded_suffix)
VALUES (1, @hadSoul, @soulJson, @hadTone, @toneJson, @hadStyle, @styleJson, @suffix);

IF @suffix <> N''
BEGIN
  DECLARE @nextSoulJson nvarchar(max) = N'"' + STRING_ESCAPE(@nextSoul, 'json') + N'"';
  UPDATE dbo.settings SET value=@nextSoulJson, updated_at=SYSUTCDATETIME()
    WHERE scope=N'global' AND [key]=N'identity.description';
  IF @@ROWCOUNT = 0
    INSERT dbo.settings (scope, [key], value) VALUES (N'global', N'identity.description', @nextSoulJson);

  INSERT dbo.profile_history (field, revision, content, changed_by)
  SELECT N'soul', ISNULL(MAX(revision), 0) + 1, @nextSoul, N'owner'
    FROM dbo.profile_history WHERE field=N'soul';
END;

DELETE dbo.settings WHERE scope=N'global' AND [key] IN (N'personality.tone', N'personality.custom_instructions');
