ALTER TABLE dbo.proactive_settings
  ADD schedule_json nvarchar(max) NULL,
  CONSTRAINT CK_proactive_settings_schedule_json CHECK (schedule_json IS NULL OR ISJSON(schedule_json) = 1);

ALTER TABLE dbo.proactive_runs DROP CONSTRAINT CK_proactive_runs_slot;

ALTER TABLE dbo.proactive_runs
  ADD CONSTRAINT CK_proactive_runs_slot CHECK (slot_key IS NULL OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T07:00' OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T18:00' OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]#morn' OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]#even');
