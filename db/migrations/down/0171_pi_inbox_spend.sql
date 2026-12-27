IF EXISTS (SELECT 1 FROM dbo.pi_spend_pending WHERE kind = 'turn')
  THROW 51001, 'Reconcile pending Inbox charges before rollback', 1;
ALTER TABLE dbo.pi_spend_pending DROP CONSTRAINT CK_pi_spend_pending_kind;
ALTER TABLE dbo.pi_spend_pending WITH CHECK ADD CONSTRAINT CK_pi_spend_pending_standalone
  CHECK (kind IN ('scoring', 'rehearsal'));
