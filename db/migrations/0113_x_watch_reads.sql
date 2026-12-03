CREATE TABLE dbo.x_watch_reads (
  utc_day date NOT NULL,
  post_id varchar(20) NOT NULL,
  watch_ids nvarchar(max) NOT NULL CONSTRAINT CK_x_watch_reads_watch_ids CHECK (ISJSON(watch_ids) = 1),
  CONSTRAINT PK_x_watch_reads PRIMARY KEY (utc_day, post_id)
);
