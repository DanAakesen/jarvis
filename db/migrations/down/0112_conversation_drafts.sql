IF EXISTS (SELECT 1 FROM dbo.conversation_drafts WHERE DATALENGTH(draft_text) > 0)
  THROW 51000, 'Rollback would discard unsent conversation drafts.', 1;
DROP TABLE dbo.conversation_drafts;
