-- Only after retiring revisions that read or write message_id. The wider body column is kept: older revisions write at most
-- 400 characters and read any length, and narrowing it would cut stored messages.
DROP INDEX IX_proactive_outreach_message ON dbo.proactive_outreach;
ALTER TABLE dbo.proactive_outreach DROP COLUMN message_id;
