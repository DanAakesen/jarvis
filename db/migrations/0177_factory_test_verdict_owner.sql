-- One attempt at a time writes a test verdict to GitHub and its token proves it still may; a later test request or verdict
-- than the one named replaces the answered test (#2946).
ALTER TABLE dbo.factory_test_verdicts ADD lease_owner uniqueidentifier NULL, asked_event varchar(80) NULL;
