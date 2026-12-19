IF EXISTS (SELECT 1 FROM dbo.home_briefing)
  THROW 51000, 'Preserve Home briefing feedback and dismissals on application rollback.', 1;
DROP TABLE dbo.home_briefing;
ALTER TABLE dbo.pi_situation_ref_authority DROP COLUMN evidence_scope, mail_subject_fingerprint;
