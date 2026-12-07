-- A single finding can cite multiple changed records from the same bounded wake.
ALTER TABLE dbo.pi_message DROP CONSTRAINT CK_pi_message_evidence_json;
ALTER TABLE dbo.pi_message ADD CONSTRAINT CK_pi_message_evidence_json
  CHECK (ISJSON(evidence_json) = 1);
