-- Dan's verdict on a tested issue (#2946). `note` is private to Jarvis; GitHub only ever gets the reasons.
CREATE TABLE dbo.factory_test_verdicts (
  request_id uniqueidentifier NOT NULL CONSTRAINT PK_factory_test_verdicts PRIMARY KEY,
  project_id bigint NOT NULL CONSTRAINT FK_factory_test_verdicts_projects REFERENCES dbo.projects (id),
  issue_number int NOT NULL,
  revision varchar(64) NOT NULL,
  verdict varchar(8) NOT NULL CONSTRAINT CK_factory_test_verdicts_verdict CHECK (verdict IN ('approved', 'failed')),
  reasons nvarchar(200) NOT NULL CONSTRAINT CK_factory_test_verdicts_reasons CHECK (ISJSON(reasons) = 1),
  note nvarchar(2000) NULL,
  build nvarchar(60) NULL,
  fingerprint char(64) NOT NULL,
  status varchar(8) NOT NULL CONSTRAINT DF_factory_test_verdicts_status DEFAULT 'pending'
    CONSTRAINT CK_factory_test_verdicts_status CHECK (status IN ('pending', 'done', 'rejected')),
  attempts int NOT NULL CONSTRAINT DF_factory_test_verdicts_attempts DEFAULT 0,
  lease_until datetime2(3) NULL,
  created_at datetime2(3) NOT NULL CONSTRAINT DF_factory_test_verdicts_created DEFAULT SYSUTCDATETIME(),
  completed_at datetime2(3) NULL,
  superseded_at datetime2(3) NULL
);

-- One verdict per tested revision; a rejected one no longer counts.
CREATE UNIQUE INDEX UX_factory_test_verdicts_revision ON dbo.factory_test_verdicts (project_id, issue_number, revision)
  WHERE status <> 'rejected';
