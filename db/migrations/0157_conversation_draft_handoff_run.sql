-- The unbroken run of stopped Windows passages the backend added with consecutive exact writes to the one shared Chat draft, so a Send of the revision before the first passage can leave all of them and a stale composite of any of those revisions can be refused.
-- The run is written in the same statement as the revision it ends at, by the exact draft write, from the locked row; it is never supplied by a caller.
-- handoff_run_revision is the revision the run columns were written with. They mean something only while it equals handoff_revision, so a write that moves handoff_* without them (an older backend) is never read as a run.
ALTER TABLE dbo.conversation_drafts ADD
  handoff_run_revision int NULL,
  handoff_run_base int NULL,
  handoff_run_start int NULL,
  handoff_run_digest char(64) NULL;
