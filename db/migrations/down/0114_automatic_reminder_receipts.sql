IF EXISTS (SELECT 1 FROM dbo.automatic_reminder_receipts r JOIN dbo.proactive_reminders p ON r.reminder_id=p.id WHERE p.state=N'pending')
  THROW 51000, 'Rollback would remove pending reminder delivery evidence.', 1;
DROP TABLE dbo.automatic_reminder_receipts;
