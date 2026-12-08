IF EXISTS (SELECT 1 FROM dbo.pi_action_receipts WHERE message_id IS NULL)
  THROW 51000, 'Cannot drop PI action receipts while notifications are pending', 1;
DROP TABLE dbo.pi_action_receipts;
