ALTER TABLE dbo.proactive_events ADD
  signal_owner_direct bit NULL,
  signal_subject_at datetime2(7) NULL,
  signal_importance varchar(16) NULL,
  signal_group varchar(64) NULL,
  priority_score tinyint NULL,
  priority_reasons varchar(120) NULL,
  priority_policy_version int NULL,
  priority_method varchar(8) NULL,
  priority_scored_at datetime2(7) NULL,
  burst_count int NOT NULL CONSTRAINT DF_proactive_events_burst_count DEFAULT 0,
  collapsed_into uniqueidentifier NULL,
  priority_protected bit NOT NULL CONSTRAINT DF_proactive_events_priority_protected DEFAULT 0,
  CONSTRAINT CK_proactive_events_signal_importance
    CHECK (signal_importance IN ('critical', 'high', 'normal', 'low')),
  CONSTRAINT CK_proactive_events_priority_score CHECK (priority_score BETWEEN 0 AND 100),
  CONSTRAINT CK_proactive_events_priority_method CHECK (priority_method IN ('model', 'fallback')),
  CONSTRAINT CK_proactive_events_burst_count CHECK (burst_count >= 0),
  -- No foreign key: the purge deletes rows by age and must not be blocked by the summary item a row was folded into.
  CONSTRAINT CK_proactive_events_collapsed_into CHECK (collapsed_into IS NULL OR collapsed_into <> id);

-- Rows already waiting when scoring begins are scored but never closed or folded away, so deploying this cannot drop an
-- event the owner was about to hear about. Compiled after the columns exist, like the index and the view below.
EXEC(N'UPDATE dbo.proactive_events SET priority_protected = 1 WHERE processed_at IS NULL;');

-- Narrows the claim order to the pending rows. The decayed score is computed per row, so the index cannot hold the sort
-- itself: it gives an ordered, covered scan of what is waiting, and the sort runs over that small set.
EXEC(N'CREATE INDEX IX_proactive_events_pending_rank
  ON dbo.proactive_events (owner_object_id, received_at, id)
  INCLUDE (priority_score, signal_subject_at, not_before_at, retry_at, claimed_until)
  WHERE processed_at IS NULL;');

ALTER TABLE dbo.proactive_spend ADD
  kind varchar(16) NOT NULL CONSTRAINT DF_proactive_spend_kind DEFAULT 'turn' WITH VALUES,
  CONSTRAINT CK_proactive_spend_kind CHECK (kind IN ('turn', 'scoring'));

-- One row per version, append-only. A version is every change; an event keeps the version whose text scored it.
CREATE TABLE dbo.proactive_priority_policies (
  owner_object_id uniqueidentifier NOT NULL,
  version int NOT NULL,
  policy_text nvarchar(4000) NOT NULL,
  half_life_minutes int NOT NULL,
  floor_score int NOT NULL,
  target_minutes int NOT NULL,
  burst_min_count int NOT NULL,
  burst_ceiling_score int NOT NULL,
  soon_minutes int NOT NULL,
  past_close_minutes int NOT NULL,
  history_days int NOT NULL,
  fallback_base int NOT NULL,
  fallback_owner_direct int NOT NULL,
  fallback_critical int NOT NULL,
  fallback_high int NOT NULL,
  fallback_low int NOT NULL,
  fallback_soon int NOT NULL,
  fallback_today int NOT NULL,
  fallback_history int NOT NULL,
  created_at datetime2(7) NOT NULL CONSTRAINT DF_proactive_priority_policies_created_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_proactive_priority_policies PRIMARY KEY (owner_object_id, version),
  CONSTRAINT CK_proactive_priority_policies_version CHECK (version >= 1),
  CONSTRAINT CK_proactive_priority_policies_text CHECK (LEN(policy_text) BETWEEN 20 AND 4000),
  CONSTRAINT CK_proactive_priority_policies_half_life CHECK (half_life_minutes BETWEEN 15 AND 10080),
  CONSTRAINT CK_proactive_priority_policies_floor CHECK (floor_score BETWEEN 0 AND 90),
  CONSTRAINT CK_proactive_priority_policies_target CHECK (target_minutes BETWEEN 15 AND 1440),
  CONSTRAINT CK_proactive_priority_policies_burst_count CHECK (burst_min_count BETWEEN 3 AND 50),
  CONSTRAINT CK_proactive_priority_policies_burst_ceiling CHECK (burst_ceiling_score BETWEEN 0 AND 100),
  CONSTRAINT CK_proactive_priority_policies_soon CHECK (soon_minutes BETWEEN 15 AND 1440),
  CONSTRAINT CK_proactive_priority_policies_past_close CHECK (past_close_minutes BETWEEN 0 AND 10080),
  CONSTRAINT CK_proactive_priority_policies_history_days CHECK (history_days BETWEEN 1 AND 90),
  CONSTRAINT CK_proactive_priority_policies_fallback_base CHECK (fallback_base BETWEEN 0 AND 60),
  CONSTRAINT CK_proactive_priority_policies_fallback_owner CHECK (fallback_owner_direct BETWEEN 0 AND 60),
  CONSTRAINT CK_proactive_priority_policies_fallback_critical CHECK (fallback_critical BETWEEN 0 AND 80),
  CONSTRAINT CK_proactive_priority_policies_fallback_high CHECK (fallback_high BETWEEN 0 AND 80),
  CONSTRAINT CK_proactive_priority_policies_fallback_low CHECK (fallback_low BETWEEN -50 AND 0),
  CONSTRAINT CK_proactive_priority_policies_fallback_soon CHECK (fallback_soon BETWEEN 0 AND 60),
  CONSTRAINT CK_proactive_priority_policies_fallback_today CHECK (fallback_today BETWEEN 0 AND 60),
  CONSTRAINT CK_proactive_priority_policies_fallback_history CHECK (fallback_history BETWEEN 0 AND 30)
);

-- Compile after the columns exist. One read-only answer to why an event was late, dropped or folded; no summary and no detail.
-- Lateness is judged in the backend against the policy numbers in force now, because decay is applied when the queue is read.
EXEC(N'CREATE VIEW dbo.proactive_event_priority AS
  SELECT e.owner_object_id, e.id, e.source, e.kind, e.received_at, e.processed_at, e.outcome, e.attempts,
    e.priority_score, e.priority_reasons, e.priority_policy_version, e.priority_method, e.priority_scored_at, e.burst_count,
    e.collapsed_into, e.priority_protected, e.signal_owner_direct, e.signal_subject_at, e.signal_importance, e.signal_group,
    DATEDIFF(minute, e.received_at, COALESCE(e.processed_at, SYSUTCDATETIME())) AS waited_minutes
  FROM dbo.proactive_events AS e;');
