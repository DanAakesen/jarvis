-- Durable Mail mirror. Gmail stays authoritative: every table here can be dropped and rebuilt from Gmail.
-- Account IDs are the owner-bound ids in dbo.mail_accounts; the backend checks ownership before any read.
SET QUOTED_IDENTIFIER ON;
CREATE TABLE dbo.mail_sync_state (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL PRIMARY KEY,
  stage varchar(16) NOT NULL CHECK(stage IN ('recent','history','idle')),
  history_id varchar(32) NULL,
  generation int NOT NULL,
  seq bigint NOT NULL,
  floor_seq bigint NOT NULL,
  sweep int NOT NULL,
  streams_json nvarchar(max) NOT NULL CHECK(ISJSON(streams_json)=1),
  pending_json nvarchar(max) NOT NULL CHECK(ISJSON(pending_json)=1),
  skipped_json nvarchar(max) NOT NULL CHECK(ISJSON(skipped_json)=1),
  recent_ready bit NOT NULL,
  history_complete bit NOT NULL,
  recovering bit NOT NULL,
  last_synced_at datetime2(3) NULL,
  next_attempt_at datetime2(3) NULL,
  failures int NOT NULL,
  error varchar(32) NULL,
  labels_at datetime2(3) NULL,
  notify_state varchar(12) NOT NULL CHECK(notify_state IN ('off','watching','expired')),
  notify_expires_at datetime2(3) NULL,
  lease_holder uniqueidentifier NULL,
  lease_until datetime2(3) NULL,
  updated_at datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME()
);
CREATE TABLE dbo.mail_threads (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  history_id varchar(32) NOT NULL,
  at_ms bigint NOT NULL,
  message_count int NOT NULL,
  needs_reply bit NOT NULL,
  waiting bit NOT NULL,
  ask_message_id varchar(128) NULL,
  asks bit NOT NULL,
  seen_sweep int NOT NULL,
  summary_json nvarchar(max) NOT NULL CHECK(ISJSON(summary_json)=1),
  PRIMARY KEY(account_id,thread_id)
);
CREATE INDEX IX_mail_threads_recent ON dbo.mail_threads(account_id,at_ms DESC,thread_id DESC);
CREATE INDEX IX_mail_threads_sweep ON dbo.mail_threads(account_id,seen_sweep);
CREATE TABLE dbo.mail_thread_labels (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  label_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  PRIMARY KEY(account_id,thread_id,label_id)
);
CREATE TABLE dbo.mail_messages (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  message_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  history_id varchar(32) NOT NULL,
  at_ms bigint NOT NULL,
  position int NOT NULL,
  body_state varchar(12) NOT NULL CHECK(body_state IN ('ready','unavailable')),
  message_json nvarchar(max) NOT NULL CHECK(ISJSON(message_json)=1),
  draft_json nvarchar(max) NULL,
  PRIMARY KEY(account_id,message_id)
);
CREATE INDEX IX_mail_messages_thread ON dbo.mail_messages(account_id,thread_id,position);
CREATE TABLE dbo.mail_drafts (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  draft_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  message_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  PRIMARY KEY(account_id,draft_id)
);
CREATE INDEX IX_mail_drafts_message ON dbo.mail_drafts(account_id,message_id);
CREATE TABLE dbo.mail_labels (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  label_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  label_json nvarchar(max) NOT NULL CHECK(ISJSON(label_json)=1),
  PRIMARY KEY(account_id,label_id)
);
CREATE TABLE dbo.mail_search (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  kind char(1) NOT NULL,
  token nvarchar(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  PRIMARY KEY(account_id,kind,token,thread_id)
);
CREATE INDEX IX_mail_search_thread ON dbo.mail_search(account_id,thread_id);
CREATE TABLE dbo.mail_changes (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  seq bigint NOT NULL,
  thread_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  removed bit NOT NULL,
  PRIMARY KEY(account_id,seq)
);
CREATE INDEX IX_mail_changes_thread ON dbo.mail_changes(account_id,thread_id,seq);
-- A strictly increasing access order: a clock column ties within one millisecond, which made eviction pick the wrong file.
CREATE SEQUENCE dbo.mail_file_access AS bigint START WITH 1 INCREMENT BY 1 CACHE 50;
CREATE TABLE dbo.mail_files (
  account_id char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  message_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  attachment_id varchar(128) COLLATE Latin1_General_100_BIN2 NOT NULL,
  size bigint NOT NULL,
  data varbinary(max) NOT NULL,
  accessed_seq bigint NOT NULL DEFAULT (NEXT VALUE FOR dbo.mail_file_access),
  PRIMARY KEY(account_id,message_id,attachment_id)
);
CREATE INDEX IX_mail_files_lru ON dbo.mail_files(account_id,accessed_seq);
