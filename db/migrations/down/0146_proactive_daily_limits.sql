-- Only after retiring revisions that read or write these columns.
IF EXISTS (
  SELECT 1 FROM dbo.proactive_settings
  WHERE daily_outreach_limit IS NOT NULL OR daily_x_watch_checks_limit IS NOT NULL
)
  THROW 51146, 'Cannot revert 0146_proactive_daily_limits while custom daily limits are stored.', 1;

DROP INDEX UQ_proactive_event_batches_owner_urgent_bypass_key ON dbo.proactive_event_batches;
ALTER TABLE dbo.proactive_event_batches DROP CONSTRAINT DF_proactive_event_batches_x_watch_prompt_wake;
ALTER TABLE dbo.proactive_event_batches DROP COLUMN x_watch_prompt_wake;
ALTER TABLE dbo.proactive_event_batches DROP CONSTRAINT CK_proactive_event_batches_urgent_bypass_reason;
ALTER TABLE dbo.proactive_event_batches DROP COLUMN urgent_bypass_reason;
ALTER TABLE dbo.proactive_event_batches DROP COLUMN urgent_bypass_key;

ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_daily_x_watch_checks_limit;
ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_daily_outreach_limit;
ALTER TABLE dbo.proactive_settings DROP COLUMN daily_x_watch_checks_limit;
ALTER TABLE dbo.proactive_settings DROP COLUMN daily_outreach_limit;
