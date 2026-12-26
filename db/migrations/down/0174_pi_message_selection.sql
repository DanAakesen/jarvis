IF EXISTS (SELECT 1 FROM dbo.proactive_conversation_context WHERE item_id IS NULL)
  THROW 51000, 'A PI message selection still exists. Restore finding selections before rollback.', 1;
ALTER TABLE dbo.proactive_conversation_context DROP COLUMN message_id, session_id, material;
ALTER TABLE dbo.proactive_conversation_context ALTER COLUMN item_id uniqueidentifier NOT NULL;
