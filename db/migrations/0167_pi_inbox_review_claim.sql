-- A missing take response must not strand the review or claim a different one.
-- Keep earlier started rows uncertain. Only the original dispatch may reuse its claim.
ALTER TABLE dbo.pi_message ADD inbox_review_claim uniqueidentifier NULL, inbox_review_deferrals tinyint NULL;
EXEC(N'CREATE UNIQUE INDEX UX_pi_message_review_claim ON dbo.pi_message(owner_object_id, inbox_review_claim)
  WHERE inbox_review_claim IS NOT NULL');
