ALTER TABLE dbo.workflow_runs ADD
  run_attempt int NULL,
  notified_attempt int NULL,
  CONSTRAINT CK_workflow_runs_attempts CHECK (
    (run_attempt IS NULL OR run_attempt > 0) AND
    (notified_attempt IS NULL OR (run_attempt IS NOT NULL AND notified_attempt BETWEEN 1 AND run_attempt))
  );
