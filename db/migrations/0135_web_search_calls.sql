-- One row per search_web call that reached the search provider. It holds no query and no result text. The sum of credits
-- since the start of the UTC month or day is the monthly and daily cap's count, so it survives a restart; calls refused before the provider are not stored.
CREATE TABLE dbo.web_search_calls (
  id bigint IDENTITY(1, 1) NOT NULL CONSTRAINT PK_web_search_calls PRIMARY KEY,
  at datetime2(7) NOT NULL CONSTRAINT DF_web_search_calls_at DEFAULT SYSUTCDATETIME(),
  outcome varchar(16) COLLATE Latin1_General_100_BIN2 NOT NULL,
  credits int NOT NULL,
  results int NOT NULL,
  duration_ms int NOT NULL,
  CONSTRAINT CK_web_search_calls_outcome CHECK (outcome IN ('ok', 'rate_limited', 'quota_exhausted', 'provider_error', 'timeout', 'aborted')),
  CONSTRAINT CK_web_search_calls_counts CHECK (credits >= 0 AND results >= 0 AND duration_ms >= 0)
);
CREATE INDEX IX_web_search_calls_at ON dbo.web_search_calls (at) INCLUDE (credits, outcome);
