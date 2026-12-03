CREATE TABLE dbo.x_watch_reads (
  utc_day date NOT NULL,
  post_id varchar(20) NOT NULL,
  watch_ids nvarchar(max) NOT NULL CONSTRAINT CK_x_watch_reads_watch_ids CHECK (ISJSON(watch_ids) = 1),
  matched bit NOT NULL,
  pending_notice nvarchar(max) NULL,
  retry_at datetime2(3) NULL,
  CONSTRAINT CK_x_watch_reads_pending CHECK (
    (retry_at IS NULL AND pending_notice IS NULL) OR
    (matched=1 AND retry_at IS NOT NULL AND pending_notice IS NOT NULL AND ISJSON(pending_notice)=1)
  ),
  CONSTRAINT PK_x_watch_reads PRIMARY KEY (utc_day, post_id)
);
CREATE INDEX IX_x_watch_reads_pending ON dbo.x_watch_reads (retry_at) WHERE retry_at IS NOT NULL;
