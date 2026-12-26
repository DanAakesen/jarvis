-- Only immutable references. Action outcomes and messages stay in their original ledgers.
CREATE TABLE dbo.pi_wake_work (
  owner_object_id uniqueidentifier NOT NULL,
  work_key char(64) NOT NULL,
  operation_key char(64) NOT NULL,
  original_run uniqueidentifier NOT NULL,
  writer uniqueidentifier NOT NULL,
  delivery_run char(36) NULL,
  delivery_hash char(64) NULL,
  judgment_finished bit NOT NULL DEFAULT 0,
  CONSTRAINT PK_pi_wake_work PRIMARY KEY (owner_object_id, work_key, operation_key)
);
