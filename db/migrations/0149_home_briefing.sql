CREATE TABLE dbo.home_briefing (
  owner_object_id uniqueidentifier NOT NULL PRIMARY KEY,
  revision uniqueidentifier NOT NULL,
  state_json nvarchar(max) NOT NULL CHECK (ISJSON(state_json) = 1 AND DATALENGTH(state_json) <= 131072)
);
ALTER TABLE dbo.pi_situation_ref_authority ADD
  evidence_scope varchar(8) NULL,
  mail_subject_fingerprint varchar(1024) NULL;
