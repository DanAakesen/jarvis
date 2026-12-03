IF EXISTS (SELECT 1 FROM dbo.task_status_notifications WHERE state IN (N'queued', N'working', N'checks', N'review', N'merge_queue', N'merged'))
  THROW 51000, 'Existing delivery phase receipts require the expanded constraint.', 1;
ALTER TABLE dbo.task_status_notifications DROP CONSTRAINT CK_task_status_notifications_state;
ALTER TABLE dbo.task_status_notifications ADD CONSTRAINT CK_task_status_notifications_state CHECK (
  state IN (N'Done', N'NeedsAttention', N'Cancelled', N'pull_request_opened'));
