DELETE dbo.conversation_submissions WHERE kind = 'voice';
ALTER TABLE dbo.conversation_submissions DROP CONSTRAINT CK_conversation_submissions_kind;
ALTER TABLE dbo.conversation_submissions WITH CHECK ADD CONSTRAINT CK_conversation_submissions_kind
  CHECK (kind IN ('turn', 'steer'));
