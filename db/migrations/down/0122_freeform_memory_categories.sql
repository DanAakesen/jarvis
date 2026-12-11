IF EXISTS (SELECT 1 FROM dbo.memories WHERE category NOT IN (N'preference', N'project_fact', N'decision', N'unfinished_task'))
  THROW 51000, 'Cannot restore fixed memory categories while free-form categories are stored.', 1;
IF EXISTS (SELECT 1 FROM dbo.memory_history WHERE category NOT IN (N'preference', N'project_fact', N'decision', N'unfinished_task'))
  THROW 51000, 'Cannot restore fixed memory categories while free-form history categories are stored.', 1;
ALTER TABLE dbo.memories DROP CONSTRAINT CK_memories_category;
ALTER TABLE dbo.memories DROP CONSTRAINT UQ_memories_category_key;
ALTER TABLE dbo.memories ALTER COLUMN category nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL;
ALTER TABLE dbo.memories ADD CONSTRAINT CK_memories_category CHECK (category IN (N'preference', N'project_fact', N'decision', N'unfinished_task'));
ALTER TABLE dbo.memories ADD CONSTRAINT UQ_memories_category_key UNIQUE (category, memory_key);
ALTER TABLE dbo.memory_history ALTER COLUMN category nvarchar(24) COLLATE Latin1_General_100_BIN2 NOT NULL;
