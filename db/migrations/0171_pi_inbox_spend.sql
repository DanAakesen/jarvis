-- Inbox calls keep their existing 'turn' classification for the daily allowance.
-- 0170 used a column CHECK with a SQL Server-generated name.
DECLARE @check sysname = (
  SELECT name FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(N'dbo.pi_spend_pending')
    AND (parent_column_id = COLUMNPROPERTY(parent_object_id, 'kind', 'ColumnId') OR name = 'CK_pi_spend_pending_standalone')
);
IF @check IS NULL THROW 51001, 'Missing pending spend kind constraint', 1;
DECLARE @drop nvarchar(512) = N'ALTER TABLE dbo.pi_spend_pending DROP CONSTRAINT ' + QUOTENAME(@check);
EXEC(@drop);
ALTER TABLE dbo.pi_spend_pending WITH CHECK ADD CONSTRAINT CK_pi_spend_pending_kind
  CHECK (kind IN ('scoring', 'rehearsal', 'turn'));
