-- A Chat reply holds up to 8 blocks of at most 260 KiB each, plus up to 8 native results.
-- NVARCHAR stores two bytes per ASCII character, so the largest supported reply is about 7.1 MiB.
-- Only a Jarvis reply with 1 to 8 blocks may use the 8 MiB allowance; all other metadata keeps 64000 bytes.
-- JSON_QUERY reads a scalar or null ninth entry as absent, so the upper bound uses JSON_PATH_EXISTS
-- (SQL Server 2022 or Azure SQL, which 0157 already requires).
ALTER TABLE dbo.messages DROP CONSTRAINT CK_messages_metadata;
ALTER TABLE dbo.messages WITH CHECK ADD CONSTRAINT CK_messages_metadata CHECK (
  metadata IS NULL OR (ISJSON(metadata) = 1 AND (
    DATALENGTH(metadata) <= 64000 OR (
      DATALENGTH(metadata) <= 8388608 AND role = N'jarvis' AND
      JSON_QUERY(metadata, '$.blocks[0]') IS NOT NULL AND
      JSON_PATH_EXISTS(metadata, '$.blocks[8]') = 0
    )
  ))
);
