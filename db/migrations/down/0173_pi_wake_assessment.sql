IF EXISTS (SELECT 1 FROM dbo.pi_wake_work)
  THROW 51001, 'Reconcile wake assessments before rollback', 1;
ALTER TABLE dbo.pi_wake_work DROP CONSTRAINT DF_pi_work_message, DF_pi_work_cited, CK_pi_work_assessment, DF_pi_work_notified;
ALTER TABLE dbo.pi_wake_work DROP COLUMN is_message, cited, assessment, notified;
