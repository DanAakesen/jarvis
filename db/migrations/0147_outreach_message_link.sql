-- Outreach history keeps the whole PI message and points at the chat message it came from (#2611).
-- The body was cut to 400 characters while the message itself keeps 1500, and a rating on the message could not reach its outreach row.
ALTER TABLE dbo.proactive_outreach ALTER COLUMN body nvarchar(1500) NOT NULL;
ALTER TABLE dbo.proactive_outreach ADD message_id bigint NULL;
EXEC(N'CREATE INDEX IX_proactive_outreach_message
  ON dbo.proactive_outreach (owner_object_id, message_id)
  WHERE message_id IS NOT NULL;');
