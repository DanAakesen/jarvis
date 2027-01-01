-- #3005: what the Factory Overview listed at each TestFlight upload and server release, recorded as it happened.
-- Reverse with down/0178_factory_release_timeline.sql. `repository` keeps a moved project's history apart.

CREATE TABLE dbo.factory_observations (
  id bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_factory_observations PRIMARY KEY,
  project_id bigint NOT NULL CONSTRAINT FK_factory_observations_projects REFERENCES dbo.projects (id),
  repository nvarchar(140) NOT NULL,
  first_seen_at datetime2(3) NOT NULL,
  last_seen_at datetime2(3) NOT NULL,
  signature char(64) NOT NULL,
  complete bit NOT NULL,
  members nvarchar(max) NOT NULL CONSTRAINT CK_factory_observations_members CHECK (ISJSON(members) = 1),
  CONSTRAINT CK_factory_observations_time CHECK (last_seen_at >= first_seen_at)
);
CREATE INDEX IX_factory_observations_project_seen ON dbo.factory_observations (project_id, repository, last_seen_at)
  INCLUDE (first_seen_at, complete);

CREATE TABLE dbo.factory_release_points (
  id bigint IDENTITY(1,1) NOT NULL CONSTRAINT PK_factory_release_points PRIMARY KEY,
  project_id bigint NOT NULL CONSTRAINT FK_factory_release_points_projects REFERENCES dbo.projects (id),
  repository nvarchar(140) NOT NULL,
  source varchar(10) NOT NULL CONSTRAINT CK_factory_release_points_source CHECK (source IN ('run', 'deployment')),
  source_id bigint NOT NULL,
  attempt int NOT NULL,
  run_id bigint NULL,
  kind varchar(10) NOT NULL CONSTRAINT CK_factory_release_points_kind CHECK (kind IN ('testflight', 'server')),
  target nvarchar(40) NOT NULL,
  outcome varchar(9) NOT NULL CONSTRAINT CK_factory_release_points_outcome CHECK (outcome IN ('success', 'failure', 'cancelled')),
  delivery varchar(11) NOT NULL
    CONSTRAINT CK_factory_release_points_delivery CHECK (delivery IN ('uploaded', 'live', 'none', 'unconfirmed')),
  delivery_detail nvarchar(300) NOT NULL,
  delivery_checked bit NOT NULL,
  build_number int NULL,
  head_sha char(40) COLLATE Latin1_General_100_BIN2 NOT NULL,
  url nvarchar(300) NULL,
  event_at datetime2(3) NOT NULL,
  recorded_at datetime2(3) NOT NULL,
  observation_state varchar(8) NOT NULL CONSTRAINT DF_factory_release_points_state DEFAULT 'pending'
    CONSTRAINT CK_factory_release_points_state CHECK (observation_state IN ('pending', 'observed', 'missed')),
  observation_id bigint NULL
    CONSTRAINT FK_factory_release_points_observations REFERENCES dbo.factory_observations (id),
  observed_at datetime2(3) NULL,
  contents nvarchar(max) NULL CONSTRAINT CK_factory_release_points_contents CHECK (contents IS NULL OR ISJSON(contents) = 1),
  issue_count int NULL,
  -- What the contents were compared against, so later evidence can have them compared again.
  contents_final bit NOT NULL CONSTRAINT DF_factory_release_points_final DEFAULT 0,
  base_point_id bigint NULL,
  base_event_at datetime2(3) NULL,
  comparison_version int NOT NULL CONSTRAINT DF_factory_release_points_version DEFAULT 0,
  evidence_attempted_at datetime2(3) NULL,
  CONSTRAINT UQ_factory_release_points_source UNIQUE (project_id, source, source_id, attempt),
  CONSTRAINT CK_factory_release_points_observed CHECK (
    (observation_state = 'observed' AND observation_id IS NOT NULL AND observed_at IS NOT NULL)
    OR (observation_state <> 'observed' AND observation_id IS NULL AND observed_at IS NULL))
);
CREATE INDEX IX_factory_release_points_project_event
  ON dbo.factory_release_points (project_id, repository, event_at DESC, id DESC);
CREATE INDEX IX_factory_release_points_observation ON dbo.factory_release_points (observation_id)
  WHERE observation_id IS NOT NULL;
