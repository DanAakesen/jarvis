IF EXISTS (SELECT 1 FROM dbo.live_voice_calls)
  THROW 51158, 'Live voice calls exist; they are the only record of the seconds the provider reported for each GPT-Live session and whether the provider confirmed it closed. Retain them before reverting this migration.', 1;
DROP INDEX IX_live_voice_calls_started ON dbo.live_voice_calls;
DROP TABLE dbo.live_voice_calls;
