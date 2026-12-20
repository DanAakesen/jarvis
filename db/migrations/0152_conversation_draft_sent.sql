-- The newest draft revision a message was accepted for, and that message, so a second send of the same draft is refused.
ALTER TABLE dbo.conversation_drafts ADD
  sent_revision int NULL,
  sent_message_id bigint NULL;
