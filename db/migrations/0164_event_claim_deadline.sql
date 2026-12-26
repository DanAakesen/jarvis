-- A pre-0162 worker sets only claimed_until and attempts. Reject that update even
-- when the expired row still has a previous worker's ID. Preserve old deadlines.
ALTER TABLE dbo.proactive_events ADD claim_deadline datetime2(7) NULL;
EXEC(N'UPDATE dbo.proactive_events SET claim_deadline = claimed_until WHERE claimed_until IS NOT NULL');
EXEC(N'ALTER TABLE dbo.proactive_events WITH CHECK ADD CONSTRAINT CK_proactive_events_claim_format
  CHECK (claimed_until IS NULL OR (claim_deadline IS NOT NULL AND claim_deadline = claimed_until))');
