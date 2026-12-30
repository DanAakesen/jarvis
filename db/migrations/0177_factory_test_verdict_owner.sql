-- One attempt at a time writes a test verdict to GitHub; its token proves it still may (#2946).
ALTER TABLE dbo.factory_test_verdicts ADD lease_owner uniqueidentifier NULL;
