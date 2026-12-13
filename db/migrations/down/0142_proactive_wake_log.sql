-- Only after retiring revisions that read or write these fields. Original receipts and messages remain.
DROP INDEX IX_pi_message_owner_message ON dbo.pi_message;
DROP INDEX IX_pi_action_receipts_wake_log ON dbo.pi_action_receipts;
DROP INDEX IX_proactive_events_wake_log ON dbo.proactive_events;
DROP INDEX IX_proactive_events_notice_wake ON dbo.proactive_events;
ALTER TABLE dbo.proactive_events DROP COLUMN notice_wake_id;
ALTER TABLE dbo.proactive_items DROP COLUMN asked_in_chat_at;
ALTER TABLE dbo.proactive_event_batches DROP CONSTRAINT CK_proactive_event_batches_wake_log;
ALTER TABLE dbo.proactive_event_batches DROP COLUMN wake_log_json;
