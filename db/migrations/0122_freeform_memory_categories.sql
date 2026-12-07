ALTER TABLE dbo.memories DROP CONSTRAINT CK_memories_category;
ALTER TABLE dbo.memories DROP CONSTRAINT UQ_memories_category_key;
ALTER TABLE dbo.memories ALTER COLUMN category nvarchar(80) COLLATE Latin1_General_100_BIN2 NOT NULL;
ALTER TABLE dbo.memories ADD CONSTRAINT CK_memories_category CHECK (LEN(category) > 0);
ALTER TABLE dbo.memories ADD CONSTRAINT UQ_memories_category_key UNIQUE (category, memory_key);
ALTER TABLE dbo.memory_history ALTER COLUMN category nvarchar(80) COLLATE Latin1_General_100_BIN2 NOT NULL;
