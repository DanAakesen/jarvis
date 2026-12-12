CREATE TABLE dbo.dictate_captures (
  owner_object_id uniqueidentifier NOT NULL,
  submission_id uniqueidentifier NOT NULL,
  request_hash char(64) NOT NULL,
  received_at datetime2(3) NOT NULL,
  decision_json nvarchar(max) NOT NULL,
  intent_json nvarchar(max) NULL,
  result_json nvarchar(max) NULL,
  undo_state varchar(10) NULL,
  details_forgotten bit NOT NULL CONSTRAINT DF_dictate_captures_forgotten DEFAULT 0,
  created_at datetime2(7) NOT NULL CONSTRAINT DF_dictate_captures_created DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_dictate_captures PRIMARY KEY (owner_object_id, submission_id),
  CONSTRAINT CK_dictate_captures_decision CHECK (ISJSON(decision_json)=1 AND DATALENGTH(decision_json)<=8192),
  CONSTRAINT CK_dictate_captures_intent CHECK (intent_json IS NULL OR (ISJSON(intent_json)=1 AND DATALENGTH(intent_json)<=32768)),
  CONSTRAINT CK_dictate_captures_result CHECK (result_json IS NULL OR (ISJSON(result_json)=1 AND DATALENGTH(result_json)<=8192)),
  CONSTRAINT CK_dictate_captures_result_intent CHECK (result_json IS NULL OR intent_json IS NOT NULL),
  CONSTRAINT CK_dictate_captures_undo CHECK (undo_state IS NULL OR undo_state IN ('undoing', 'undone', 'cancelled'))
);
CREATE INDEX IX_dictate_captures_details ON dbo.dictate_captures (received_at) WHERE details_forgotten = 0;
