-- NULL is an older installation. Only a client registering its kinds understands the new categories.
ALTER TABLE dbo.approval_notification_registrations ADD notification_kinds tinyint NULL
  CONSTRAINT CK_registration_notification_kinds CHECK (notification_kinds BETWEEN 0 AND 31);
ALTER TABLE dbo.pi_message ADD question_id uniqueidentifier NULL, answer_options nvarchar(1024) NULL;
EXEC(N'CREATE UNIQUE INDEX UX_pi_message_question ON dbo.pi_message(owner_object_id, question_id)
  WHERE question_id IS NOT NULL;');
-- One-way digest of the confirmed task revision, never its title, path or contents.
ALTER TABLE dbo.pi_action_receipts ADD undo_target char(64) NULL, undo_state varchar(12) NULL
  CONSTRAINT CK_pi_action_undo_state CHECK (undo_state IN ('running','undone','changed','unverified'));
CREATE INDEX IX_pi_action_receipts_message ON dbo.pi_action_receipts(owner_object_id,message_id)
  WHERE message_id IS NOT NULL;
