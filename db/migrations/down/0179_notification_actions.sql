IF EXISTS (SELECT 1 FROM dbo.pi_message WHERE question_id IS NOT NULL)
   OR EXISTS (SELECT 1 FROM dbo.pi_action_receipts WHERE undo_target IS NOT NULL)
   OR EXISTS (SELECT 1 FROM dbo.approval_notification_registrations WHERE notification_kinds IS NOT NULL)
  THROW 51179, 'Notification settings, questions or undo receipts are in use.', 1;
DROP INDEX UX_pi_message_question ON dbo.pi_message;
DROP INDEX IX_pi_action_receipts_message ON dbo.pi_action_receipts;
ALTER TABLE dbo.pi_message DROP COLUMN question_id, answer_options;
ALTER TABLE dbo.pi_action_receipts DROP CONSTRAINT CK_pi_action_undo_state;
ALTER TABLE dbo.pi_action_receipts DROP COLUMN undo_target, undo_state;
ALTER TABLE dbo.approval_notification_registrations DROP CONSTRAINT CK_registration_notification_kinds;
ALTER TABLE dbo.approval_notification_registrations DROP COLUMN notification_kinds;
