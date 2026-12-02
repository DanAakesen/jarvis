CREATE TABLE dbo.conversation_drafts (
  owner_object_id uniqueidentifier NOT NULL CONSTRAINT PK_conversation_drafts PRIMARY KEY,
  revision int NOT NULL CONSTRAINT CK_conversation_drafts_revision CHECK (revision > 0),
  draft_text nvarchar(max) NOT NULL
);
