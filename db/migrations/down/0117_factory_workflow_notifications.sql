ALTER TABLE dbo.workflow_runs DROP CONSTRAINT CK_workflow_runs_attempts;
ALTER TABLE dbo.workflow_runs DROP COLUMN run_attempt, notified_attempt;
