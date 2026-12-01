CREATE TABLE dbo.service_status_evidence (
  service varchar(24) NOT NULL PRIMARY KEY
    CHECK (service IN ('foundry.chat', 'foundry.voice', 'foundry.embeddings', 'runner')),
  status varchar(8) NOT NULL CHECK (status IN ('ok', 'degraded', 'down')),
  checked_at datetime2(3) NOT NULL,
  details nvarchar(2000) NOT NULL CHECK (ISJSON(details, OBJECT) = 1)
);
