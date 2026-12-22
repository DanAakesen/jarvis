-- Independent owner daily limits for ordinary proactive outreach and X-triggered checks,
-- plus atomic deduplication for verified urgent spacing bypasses (#2611, 17 Dec changes).
ALTER TABLE dbo.proactive_settings
  ADD daily_outreach_limit int NULL
    CONSTRAINT CK_proactive_settings_daily_outreach_limit CHECK (daily_outreach_limit IS NULL OR daily_outreach_limit BETWEEN 0 AND 24),
  daily_x_watch_checks_limit int NULL
    CONSTRAINT CK_proactive_settings_daily_x_watch_checks_limit CHECK (daily_x_watch_checks_limit IS NULL OR daily_x_watch_checks_limit BETWEEN 0 AND 24);

ALTER TABLE dbo.proactive_event_batches
  ADD urgent_bypass_key nvarchar(128) NULL,
  urgent_bypass_reason nvarchar(64) NULL
    CONSTRAINT CK_proactive_event_batches_urgent_bypass_reason CHECK (
      urgent_bypass_reason IS NULL OR
      urgent_bypass_reason IN (N'imminent_owner_event', N'critical_time_sensitive_development')
    ),
  x_watch_prompt_wake bit NOT NULL
    CONSTRAINT DF_proactive_event_batches_x_watch_prompt_wake DEFAULT (0);

EXEC(N'CREATE UNIQUE INDEX UQ_proactive_event_batches_owner_urgent_bypass_key
  ON dbo.proactive_event_batches (owner_object_id, urgent_bypass_key)
  WHERE urgent_bypass_key IS NOT NULL;');
