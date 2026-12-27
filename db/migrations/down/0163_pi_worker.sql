IF EXISTS (SELECT 1 FROM dbo.pi_worker WHERE lease_until > SYSUTCDATETIME())
  THROW 51000, 'Drain the PI worker first', 1;
DROP TABLE dbo.pi_worker;
