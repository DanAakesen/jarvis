IF EXISTS (SELECT 1 FROM dbo.pi_message WHERE DATALENGTH(evidence_json) > 8192)
  THROW 50125, 'Existing PI receipts exceed the previous evidence limit.', 1;
ALTER TABLE dbo.pi_message DROP CONSTRAINT CK_pi_message_evidence_json;
ALTER TABLE dbo.pi_message ADD CONSTRAINT CK_pi_message_evidence_json
  CHECK (ISJSON(evidence_json) = 1 AND DATALENGTH(evidence_json) <= 8192);
