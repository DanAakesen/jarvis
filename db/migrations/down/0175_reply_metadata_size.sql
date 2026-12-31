-- Refuse before changing anything: the earlier limits cannot hold replies saved under the larger one.
IF EXISTS (SELECT 1 FROM dbo.messages WHERE DATALENGTH(metadata) > 64000 AND NOT (
    DATALENGTH(metadata) <= 540000 AND role = N'jarvis' AND
    ISNULL(JSON_VALUE(metadata, '$.blocks[0].type'), N'') = N'voice-window' AND
    JSON_QUERY(metadata, '$.blocks[1]') IS NULL))
  THROW 51175, 'Existing replies exceed the earlier message size limit.', 1;
ALTER TABLE dbo.messages DROP CONSTRAINT CK_messages_metadata;
ALTER TABLE dbo.messages WITH CHECK ADD CONSTRAINT CK_messages_metadata CHECK (
  metadata IS NULL OR (ISJSON(metadata) = 1 AND (
    DATALENGTH(metadata) <= 64000 OR (
      DATALENGTH(metadata) <= 540000 AND role = N'jarvis' AND
      ISNULL(JSON_VALUE(metadata, '$.blocks[0].type'), N'') = N'voice-window' AND
      JSON_QUERY(metadata, '$.blocks[1]') IS NULL
    )
  ))
);
