-- A typed Voice press whose first writer proved it never handed the press to the model: the call had ended while the press was being saved.
ALTER TABLE dbo.conversation_submissions ADD undispatched_at datetime2(3) NULL;
