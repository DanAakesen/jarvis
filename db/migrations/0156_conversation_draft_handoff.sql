-- The one authority for which draft revision the backend made by adding a stopped Windows passage, and for the intermediate revision a Send of the previous revision has since made unsendable.
-- The handoff columns are written in the same statement as the revision they describe and mean something only while the draft is still that revision (handoff_revision = revision); every ordinary write leaves them behind.
-- superseded_revision is set, in the Send transaction under the same row lock, to the one revision that was the sent revision plus a passage.
ALTER TABLE dbo.conversation_drafts ADD
  handoff_revision int NULL,
  handoff_id nvarchar(200) NULL,
  handoff_start int NULL,
  handoff_digest char(64) NULL,
  superseded_revision int NULL;
