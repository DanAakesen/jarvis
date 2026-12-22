IF EXISTS (
  SELECT 1 FROM dbo.proactive_runs
  WHERE slot_key LIKE '%#morn' OR slot_key LIKE '%#even'
)
  THROW 51145, 'Cannot revert 0145_proactive_schedule while custom briefing slot runs exist.', 1;

ALTER TABLE dbo.proactive_runs DROP CONSTRAINT CK_proactive_runs_slot;

ALTER TABLE dbo.proactive_runs
  ADD CONSTRAINT CK_proactive_runs_slot CHECK (slot_key IS NULL OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T07:00' OR
    slot_key LIKE '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T18:00');

ALTER TABLE dbo.proactive_settings DROP CONSTRAINT CK_proactive_settings_schedule_json;

ALTER TABLE dbo.proactive_settings DROP COLUMN schedule_json;
