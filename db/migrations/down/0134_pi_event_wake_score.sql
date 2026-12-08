-- Drops the wake score from every stored version. Code that reads it must not be running.
ALTER TABLE dbo.proactive_priority_policies DROP CONSTRAINT CK_proactive_priority_policies_wake_score;
ALTER TABLE dbo.proactive_priority_policies DROP CONSTRAINT DF_proactive_priority_policies_wake_score;
ALTER TABLE dbo.proactive_priority_policies DROP COLUMN wake_score;
