-- Version 1 is the built-in default, seeded without an owner edit. Any later version is the owner's own policy text or
-- numbers; refuse to drop that history silently. Export or delete the extra versions on purpose before reverting.
IF EXISTS (SELECT 1 FROM dbo.proactive_priority_policies WHERE version > 1)
  THROW 51000, 'Cannot drop the priorities policy while edited versions exist.', 1;
DROP VIEW dbo.proactive_event_priority;
DROP TABLE dbo.proactive_priority_policies;
ALTER TABLE dbo.proactive_spend DROP CONSTRAINT CK_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend DROP CONSTRAINT DF_proactive_spend_kind;
ALTER TABLE dbo.proactive_spend DROP COLUMN kind;
DROP INDEX IX_proactive_events_pending_rank ON dbo.proactive_events;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_collapsed_into;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_burst_count;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_priority_method;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_priority_score;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT CK_proactive_events_signal_importance;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT DF_proactive_events_burst_count;
ALTER TABLE dbo.proactive_events DROP CONSTRAINT DF_proactive_events_priority_protected;
ALTER TABLE dbo.proactive_events DROP COLUMN
  priority_protected, collapsed_into, burst_count, priority_scored_at, priority_method, priority_policy_version,
  priority_reasons, priority_score, signal_group, signal_importance, signal_subject_at, signal_owner_direct;
