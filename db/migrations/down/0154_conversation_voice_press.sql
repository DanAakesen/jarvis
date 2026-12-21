IF EXISTS (SELECT 1 FROM dbo.conversation_submissions WHERE kind = 'voice')
  THROW 51154, 'Typed Voice press receipts exist; they are the duplicate-write evidence of a press that was already saved. Retain them before reverting this migration.', 1;
ALTER TABLE dbo.conversation_submissions DROP CONSTRAINT CK_conversation_submissions_kind;
ALTER TABLE dbo.conversation_submissions WITH CHECK ADD CONSTRAINT CK_conversation_submissions_kind
  CHECK (kind IN ('turn', 'steer'));
