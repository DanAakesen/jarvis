-- One row per client submission ID a Send or Steer used, written in the same transaction as the message it names, so a retry of the
-- same press after a lost response finds what was accepted instead of storing a second message. The payload is a hash, never the words.
CREATE TABLE dbo.conversation_submissions (
  owner_object_id uniqueidentifier NOT NULL,
  submission_id uniqueidentifier NOT NULL,
  payload_hash char(64) NOT NULL,
  kind varchar(8) NOT NULL,
  session_id bigint NOT NULL,
  message_id bigint NOT NULL,
  turn_message_id bigint NOT NULL,
  created_at datetime2(3) NOT NULL CONSTRAINT DF_conversation_submissions_created DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_conversation_submissions PRIMARY KEY (owner_object_id, submission_id),
  CONSTRAINT CK_conversation_submissions_kind CHECK (kind IN ('turn', 'steer'))
);
-- History attaches the owner's receipts to the page's messages by message id.
CREATE INDEX IX_conversation_submissions_message ON dbo.conversation_submissions (owner_object_id, message_id);
