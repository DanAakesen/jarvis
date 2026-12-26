ALTER TABLE dbo.proactive_conversation_context ALTER COLUMN item_id uniqueidentifier NULL;
ALTER TABLE dbo.proactive_conversation_context ADD message_id bigint NULL, session_id bigint NULL, material char(64) NULL;
