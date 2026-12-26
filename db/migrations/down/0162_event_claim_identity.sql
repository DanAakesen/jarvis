IF EXISTS (SELECT 1 FROM dbo.proactive_events WHERE claimed_until IS NOT NULL AND claim_id IS NOT NULL)
  THROW 51000, 'Drain event claims before removing their identities', 1;
ALTER TABLE dbo.proactive_events DROP COLUMN claim_id;
