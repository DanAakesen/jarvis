CREATE TABLE dbo.profile_history (
  field nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL,
  revision int NOT NULL,
  content nvarchar(3000) NOT NULL,
  changed_by nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL,
  source_message_id bigint NULL CONSTRAINT FK_profile_history_message REFERENCES dbo.messages (id),
  changed_at datetime2(7) NOT NULL CONSTRAINT DF_profile_history_changed_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_profile_history PRIMARY KEY (field, revision),
  CONSTRAINT CK_profile_history_field CHECK (field IN (N'soul', N'about_me')),
  CONSTRAINT CK_profile_history_revision CHECK (revision >= 1),
  CONSTRAINT CK_profile_history_changed_by CHECK (changed_by IN (N'owner', N'pi_turn', N'reflection'))
);

INSERT dbo.profile_history (field, revision, content, changed_by)
SELECT N'soul', 1, COALESCE(JSON_VALUE(value, '$'), N''), N'owner'
FROM dbo.settings WHERE scope=N'global' AND [key]=N'identity.description'
UNION ALL SELECT N'soul', 1, N'', N'owner'
WHERE NOT EXISTS (SELECT 1 FROM dbo.settings WHERE scope=N'global' AND [key]=N'identity.description');

INSERT dbo.profile_history (field, revision, content, changed_by)
SELECT N'about_me', 1, COALESCE(JSON_VALUE(value, '$'), N''), N'owner'
FROM dbo.settings WHERE scope=N'global' AND [key]=N'profile.about_me'
UNION ALL SELECT N'about_me', 1, N'', N'owner'
WHERE NOT EXISTS (SELECT 1 FROM dbo.settings WHERE scope=N'global' AND [key]=N'profile.about_me');
