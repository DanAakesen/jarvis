CREATE TABLE dbo.factory_issue_workers (
  repository nvarchar(140) NOT NULL,
  issue_number int NOT NULL,
  agent nvarchar(20) NOT NULL,
  model nvarchar(100) NULL,
  reasoning nvarchar(32) NULL,
  CONSTRAINT PK_factory_issue_workers PRIMARY KEY (repository, issue_number),
  CONSTRAINT CK_factory_issue_workers_number CHECK (issue_number > 0),
  CONSTRAINT CK_factory_issue_workers_agent CHECK (agent IN (N'codex', N'copilot'))
);
