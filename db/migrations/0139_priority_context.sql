IF COL_LENGTH('dbo.proactive_events', 'priority_context') IS NULL
  ALTER TABLE dbo.proactive_events ADD priority_context char(64) NULL;
