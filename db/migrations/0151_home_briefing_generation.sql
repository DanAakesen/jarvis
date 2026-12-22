ALTER TABLE dbo.proactive_spend DROP CONSTRAINT CK_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend WITH CHECK ADD CONSTRAINT CK_proactive_spend_kind
  CHECK (kind IN ('turn', 'scoring', 'rehearsal', 'home'));
CREATE TABLE dbo.home_briefing_settings (
  owner_object_id uniqueidentifier NOT NULL CONSTRAINT PK_home_briefing_settings PRIMARY KEY,
  revision uniqueidentifier NOT NULL,
  monthly_ceiling_dkk decimal(9,4) NULL,
  updated_at datetime2(7) NOT NULL,
  CONSTRAINT CK_home_briefing_settings_ceiling
    CHECK (monthly_ceiling_dkk IS NULL OR (monthly_ceiling_dkk >= 0 AND monthly_ceiling_dkk <= 1000))
);
-- One row per owner. A run holds the lease and its worst-case reservation until it settles or the lease expires.
CREATE TABLE dbo.home_briefing_generation (
  owner_object_id uniqueidentifier NOT NULL CONSTRAINT PK_home_briefing_generation PRIMARY KEY,
  run_id uniqueidentifier NULL,
  run_trigger varchar(16) NULL,
  lease_until datetime2(7) NULL,
  reserved_dkk decimal(9,4) NOT NULL CONSTRAINT DF_home_briefing_generation_reserved DEFAULT 0,
  month_key char(7) NULL,
  attempted_at datetime2(7) NULL,
  outcome varchar(16) NULL,
  outcome_at datetime2(7) NULL,
  failures int NOT NULL CONSTRAINT DF_home_briefing_generation_failures DEFAULT 0,
  retry_at datetime2(7) NULL,
  failed_basis char(64) NULL,
  day_key char(10) NULL,
  runs_today int NOT NULL CONSTRAINT DF_home_briefing_generation_runs DEFAULT 0,
  CONSTRAINT CK_home_briefing_generation_reserved CHECK (reserved_dkk >= 0),
  CONSTRAINT CK_home_briefing_generation_outcome
    CHECK (outcome IS NULL OR outcome IN ('published', 'empty', 'failed', 'superseded', 'skipped', 'reclaimed'))
);
