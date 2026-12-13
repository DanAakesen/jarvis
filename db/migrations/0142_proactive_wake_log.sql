-- The batch is the owner's existing wake reservation, including profile reflection.
ALTER TABLE dbo.proactive_event_batches ADD wake_log_json nvarchar(2048) NULL
  CONSTRAINT CK_proactive_event_batches_wake_log CHECK (wake_log_json IS NULL OR ISJSON(wake_log_json) = 1);
ALTER TABLE dbo.proactive_items ADD asked_in_chat_at datetime2(7) NULL;
-- Server decisions are visible in history without changing batch_id, which also gates future wakes.
ALTER TABLE dbo.proactive_events ADD notice_wake_id uniqueidentifier NULL;

CREATE INDEX IX_proactive_events_wake_log ON dbo.proactive_events (owner_object_id, batch_id)
  INCLUDE (outcome) WHERE batch_id IS NOT NULL;
EXEC(N'CREATE INDEX IX_proactive_events_notice_wake ON dbo.proactive_events (owner_object_id, notice_wake_id)
  INCLUDE (outcome, batch_id) WHERE notice_wake_id IS NOT NULL;');
-- The run index in 0130 includes only receipts with a message. The log needs undelivered receipts too.
CREATE INDEX IX_pi_action_receipts_wake_log ON dbo.pi_action_receipts (owner_object_id, run_id)
  INCLUDE (tool, certainty);
CREATE INDEX IX_pi_message_owner_message ON dbo.pi_message (owner_object_id, message_id);
