-- The first look: events the model scores below this wait for the next full wake or scheduled look instead of waking PI.
-- Existing versions get the default in place, so the owner's stored policy keeps its version, text and other numbers.
ALTER TABLE dbo.proactive_priority_policies ADD
  wake_score int NOT NULL CONSTRAINT DF_proactive_priority_policies_wake_score DEFAULT 50 WITH VALUES,
  CONSTRAINT CK_proactive_priority_policies_wake_score CHECK (wake_score BETWEEN 0 AND 100);
