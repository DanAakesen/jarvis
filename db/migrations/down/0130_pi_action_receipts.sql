IF EXISTS (SELECT 1 FROM dbo.pi_action_receipts WHERE message_id IS NULL AND abandoned_at IS NULL)
  THROW 51000, 'Cannot drop PI action receipts while notifications are pending', 1;
ALTER TABLE dbo.pi_message DROP CONSTRAINT DF_pi_message_action_receipt;
ALTER TABLE dbo.pi_message DROP COLUMN action_receipt;
DROP TABLE dbo.pi_action_receipts;
