-- Automatic monitoring findings are stored here instead of in a personal note, so their text needs the room (#2717).
ALTER TABLE dbo.proactive_items ALTER COLUMN body nvarchar(4000) NOT NULL;
