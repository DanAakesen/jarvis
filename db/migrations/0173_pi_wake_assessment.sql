-- Batch links guard effects. Only the addressed version has a judgment.
ALTER TABLE dbo.pi_wake_work ADD
  is_message bit NOT NULL CONSTRAINT DF_pi_work_message DEFAULT 0,
  cited bit NOT NULL CONSTRAINT DF_pi_work_cited DEFAULT 0,
  assessment varchar(8) NULL CONSTRAINT CK_pi_work_assessment CHECK (assessment IN ('sent','quiet','inbox','action')),
  notified bit NOT NULL CONSTRAINT DF_pi_work_notified DEFAULT 0;
