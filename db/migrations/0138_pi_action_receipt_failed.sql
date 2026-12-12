-- Allow wake action receipts to record definite failures (`failed`) so failed wake actions
-- reach the owner plainly instead of being dropped silently (#2427).
ALTER TABLE dbo.pi_action_receipts DROP CONSTRAINT CK_pi_action_receipts_certainty;
ALTER TABLE dbo.pi_action_receipts
  ADD CONSTRAINT CK_pi_action_receipts_certainty CHECK (certainty IN ('confirmed', 'reported', 'unconfirmed', 'failed'));
