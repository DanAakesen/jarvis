IF EXISTS (SELECT 1 FROM dbo.conversation_submissions)
  THROW 51153, 'Chat submission receipts exist; they are the duplicate-write evidence of a press or message that was already accepted. Retain them before reverting this migration.', 1;
DROP TABLE dbo.conversation_submissions;
