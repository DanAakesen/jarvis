-- Release watches (#2464): the release-feed poller records its feed state in the Proactive source status table.
-- `releases` is a status row only, not a source switch; release events follow the News switch.
ALTER TABLE dbo.proactive_source_status DROP CONSTRAINT CK_proactive_source_status_source;
ALTER TABLE dbo.proactive_source_status ADD CONSTRAINT CK_proactive_source_status_source
  CHECK (source_id IN (
    N'todos', N'calendar', N'mail', N'weather', N'factory', N'news', N'travel',
    N'x', N'health', N'nutrition', N'notes', N'memory', N'location', N'releases'
  ));
