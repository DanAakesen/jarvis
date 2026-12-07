IF EXISTS (SELECT 1 FROM dbo.google_change_cursors)
  THROW 50124, 'Export Google change cursors before removing active synchronization state.', 1;
DROP TABLE dbo.google_change_items;
DROP TABLE dbo.google_change_cursors;
