-- The unbroken run of stopped Windows passages the backend added with consecutive exact writes to the one shared Chat draft: a JSON array with one entry {revision, start, digest} per accepted passage, oldest first. The entry is the revision that passage made, where it starts in the draft text and the SHA-256 (hex) of that passage alone, so a Send of any revision inside the run can leave exactly the passages after it, and every stale composite of the run can be refused.
-- The run is written in the same statement as the revision it ends at, by the exact draft write, from the locked row; it is never supplied by a caller. Its last entry repeats the handoff_revision, handoff_start and handoff_digest of that write, and that is the only thing that ties it to the draft: it means something only while they still match, so a write that moves handoff_* without it (an older backend) is never read as a run.
-- One array holds a run of any length; there is no column per passage.
ALTER TABLE dbo.conversation_drafts ADD
  handoff_run nvarchar(max) NULL
  CONSTRAINT CK_conversation_drafts_handoff_run CHECK (handoff_run IS NULL OR ISJSON(handoff_run, ARRAY) = 1);
