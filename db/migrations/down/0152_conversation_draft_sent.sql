IF EXISTS (SELECT 1 FROM dbo.conversation_drafts WHERE sent_revision IS NOT NULL OR sent_message_id IS NOT NULL)
  THROW 50152, 'Sent draft markers exist; they are the evidence that a draft was already accepted as a Chat message and must not be sent again. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_drafts DROP COLUMN sent_revision, sent_message_id;
