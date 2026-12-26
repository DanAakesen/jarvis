-- Existing leases expire normally. Every new acquisition writes a fresh identity, including a reclaim at the same time.
ALTER TABLE dbo.proactive_events ADD claim_id uniqueidentifier NULL;
