IF EXISTS (SELECT 1 FROM daily.nutrition_estimate_drafts WHERE decision IS NOT NULL)
  THROW 51000, 'Rollback would reopen resolved food estimates.', 1;
ALTER TABLE daily.nutrition_estimate_drafts DROP CONSTRAINT CK_nutrition_estimate_decision;
ALTER TABLE daily.nutrition_estimate_drafts DROP COLUMN decision, decision_message_id;
