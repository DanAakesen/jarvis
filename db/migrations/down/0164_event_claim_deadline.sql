IF EXISTS (SELECT 1 FROM dbo.proactive_events WHERE claimed_until IS NOT NULL)
  OR EXISTS (SELECT 1 FROM dbo.pi_worker)
  THROW 51000, 'Drain PI before removing the claim format fence.', 1;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_claim_format;
ALTER TABLE dbo.proactive_events DROP COLUMN claim_deadline;
