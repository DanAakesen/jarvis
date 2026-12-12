CREATE TABLE dbo.dictate_captures (
  owner_object_id uniqueidentifier NOT NULL,
  submission_id uniqueidentifier NOT NULL,
  request_hash char(64) NOT NULL,
  received_at datetime2(3) NOT NULL,
  decision_json nvarchar(4000) NOT NULL,
  applied_json nvarchar(4000) NULL,
  undo_state varchar(10) NULL,
  created_at datetime2(7) NOT NULL CONSTRAINT DF_dictate_captures_created DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_dictate_captures PRIMARY KEY (owner_object_id, submission_id),
  CONSTRAINT CK_dictate_captures_decision CHECK (ISJSON(decision_json)=1),
  CONSTRAINT CK_dictate_captures_applied CHECK (applied_json IS NULL OR ISJSON(applied_json)=1),
  CONSTRAINT CK_dictate_captures_undo CHECK (undo_state IS NULL OR undo_state IN ('undoing', 'undone'))
);
