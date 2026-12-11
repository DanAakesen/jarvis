UPDATE dbo.pi_action_receipts SET certainty = 'unconfirmed' WHERE certainty = 'failed';
ALTER TABLE dbo.pi_action_receipts DROP CONSTRAINT CK_pi_action_receipts_certainty;
ALTER TABLE dbo.pi_action_receipts
  ADD CONSTRAINT CK_pi_action_receipts_certainty CHECK (certainty IN ('confirmed', 'reported', 'unconfirmed'));
