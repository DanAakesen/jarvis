CREATE TABLE dbo.profile_reflection_cursor (
  owner_object_id uniqueidentifier NOT NULL CONSTRAINT PK_profile_reflection_cursor PRIMARY KEY,
  last_message_id bigint NOT NULL CONSTRAINT DF_profile_reflection_cursor_message DEFAULT 0,
  updated_at datetime2(7) NOT NULL CONSTRAINT DF_profile_reflection_cursor_updated DEFAULT SYSUTCDATETIME(),
  reviewed_at datetime2(7) NULL,
  reviewed_messages int NOT NULL CONSTRAINT DF_profile_reflection_reviewed_messages DEFAULT 0,
  profile_changed bit NOT NULL CONSTRAINT DF_profile_reflection_profile_changed DEFAULT 0,
  memories_saved int NOT NULL CONSTRAINT DF_profile_reflection_memories_saved DEFAULT 0,
  CONSTRAINT CK_profile_reflection_cursor_message CHECK (last_message_id >= 0)
);

CREATE TABLE dbo.profile_history_sources (
  field nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL,
  revision int NOT NULL,
  message_id bigint NOT NULL,
  CONSTRAINT PK_profile_history_sources PRIMARY KEY (field, revision, message_id),
  CONSTRAINT FK_profile_history_sources_revision FOREIGN KEY (field, revision)
    REFERENCES dbo.profile_history (field, revision),
  CONSTRAINT FK_profile_history_sources_message FOREIGN KEY (message_id)
    REFERENCES dbo.messages (id)
);

INSERT dbo.profile_history_sources (field, revision, message_id)
SELECT field, revision, source_message_id
FROM dbo.profile_history
WHERE source_message_id IS NOT NULL;
