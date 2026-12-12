-- A forced release wake counts even if PI never reads its tool result and the events stay open.
ALTER TABLE dbo.proactive_event_batches ADD release_prompt bit NULL;
