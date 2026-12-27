IF EXISTS (SELECT 1 FROM dbo.pi_wake_work)
  THROW 51001, 'Reconcile interrupted PI work before rollback', 1;
DROP TABLE dbo.pi_wake_work;
