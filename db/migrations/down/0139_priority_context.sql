IF COL_LENGTH('dbo.proactive_events', 'priority_context') IS NOT NULL
  ALTER TABLE dbo.proactive_events DROP COLUMN priority_context;
