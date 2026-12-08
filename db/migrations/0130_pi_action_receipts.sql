CREATE TABLE dbo.pi_action_receipts (
  id uniqueidentifier NOT NULL CONSTRAINT PK_pi_action_receipts PRIMARY KEY,
  owner_object_id uniqueidentifier NOT NULL,
  run_id char(36) COLLATE Latin1_General_100_BIN2 NOT NULL,
  tool varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  certainty varchar(12) COLLATE Latin1_General_100_BIN2 NOT NULL,
  confirmation nvarchar(1500) NOT NULL,
  created_at datetime2(7) NOT NULL CONSTRAINT DF_pi_action_receipts_created_at DEFAULT SYSUTCDATETIME(),
  updated_at datetime2(7) NOT NULL CONSTRAINT DF_pi_action_receipts_updated_at DEFAULT SYSUTCDATETIME(),
  ready_at datetime2(7) NULL,
  message_id bigint NULL CONSTRAINT FK_pi_action_receipts_messages REFERENCES dbo.messages (id),
  lease_owner uniqueidentifier NULL,
  lease_until datetime2(3) NULL,
  delivery_attempts int NOT NULL CONSTRAINT DF_pi_action_receipts_delivery_attempts DEFAULT 0,
  retry_after datetime2(7) NULL,
  abandoned_at datetime2(7) NULL,
  CONSTRAINT CK_pi_action_receipts_certainty CHECK (certainty IN ('confirmed', 'reported', 'unconfirmed')),
  CONSTRAINT CK_pi_action_receipts_confirmation CHECK (LEN(confirmation) BETWEEN 1 AND 1500),
  CONSTRAINT CK_pi_action_receipts_lease CHECK (
    (lease_owner IS NULL AND lease_until IS NULL) OR (lease_owner IS NOT NULL AND lease_until IS NOT NULL)
  )
);
CREATE INDEX IX_pi_action_receipts_pending
  ON dbo.pi_action_receipts (owner_object_id, ready_at, updated_at, run_id)
  INCLUDE (id, tool, certainty, confirmation, message_id, lease_owner, lease_until, retry_after, abandoned_at)
  WHERE message_id IS NULL;
CREATE INDEX IX_pi_action_receipts_run_message
  ON dbo.pi_action_receipts (owner_object_id, run_id, message_id)
  WHERE message_id IS NOT NULL;
-- A receipt message is a record of what Jarvis did, not a proactive finding: it does not count toward the daily proactive limit.
ALTER TABLE dbo.pi_message ADD action_receipt bit NOT NULL CONSTRAINT DF_pi_message_action_receipt DEFAULT 0;
