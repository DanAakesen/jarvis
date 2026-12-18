-- Account IDs include the authenticated owner. One active writer per resource.
SET QUOTED_IDENTIFIER ON;
CREATE TABLE dbo.mail_accounts (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY,
  owner_object_id uniqueidentifier NOT NULL
);
CREATE TABLE dbo.mail_operations (
  account_id char(64) NOT NULL,
  operation_id uniqueidentifier NOT NULL,
  fingerprint char(64) NOT NULL,
  resource_key char(64) NULL,
  draft_id varchar(1024) COLLATE Latin1_General_100_BIN2 NULL,
  draft_revision char(64) NULL,
  stage varchar(16) NOT NULL CHECK(stage IN ('reserved','completed','queued','sending','sent','cancelled','failed','uncertain')),
  updated_at datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
  cancel_until datetime2(3) NULL,
  message_id varchar(1024) NULL,
  response_json nvarchar(max) NULL,
  upload_bytes varbinary(max) NULL,
  PRIMARY KEY(account_id,operation_id)
);
CREATE UNIQUE INDEX UX_mail_active_writer ON dbo.mail_operations(account_id,resource_key) WHERE resource_key IS NOT NULL;
CREATE INDEX IX_mail_due ON dbo.mail_operations(stage,cancel_until,updated_at);
CREATE TABLE dbo.mail_draft_sources (
  account_id char(64) NOT NULL,
  draft_key char(64) NOT NULL,
  source_json nvarchar(max) NOT NULL CHECK(ISJSON(source_json)=1),
  PRIMARY KEY(account_id,draft_key)
);
