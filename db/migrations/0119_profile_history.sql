CREATE TABLE dbo.profile_history (
  field nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL,
  revision int NOT NULL,
  content nvarchar(max) NOT NULL,
  changed_by nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL,
  source_message_id bigint NULL CONSTRAINT FK_profile_history_message REFERENCES dbo.messages (id),
  changed_at datetime2(7) NOT NULL CONSTRAINT DF_profile_history_changed_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_profile_history PRIMARY KEY (field, revision),
  CONSTRAINT CK_profile_history_field CHECK (field IN (N'soul', N'about_me')),
  CONSTRAINT CK_profile_history_revision CHECK (revision >= 1),
  CONSTRAINT CK_profile_history_changed_by CHECK (changed_by IN (N'owner', N'pi_turn', N'reflection'))
);

-- These settings are JSON strings. Wrap the scalar for SQL Server and retain
-- the complete Unicode string in the initial history entry.
INSERT dbo.profile_history (field, revision, content, changed_by)
SELECT fields.field, 1, COALESCE(decoded.[value], N''), N'owner'
FROM (VALUES (N'soul', N'identity.description'), (N'about_me', N'profile.about_me')) AS fields(field, setting_key)
LEFT JOIN dbo.settings AS setting ON setting.scope=N'global' AND setting.[key]=fields.setting_key
OUTER APPLY (
  SELECT item.[value] FROM OPENJSON(N'[' + setting.value + N']') AS item
  WHERE item.[key]=N'0' AND item.[type]=1
) AS decoded;
