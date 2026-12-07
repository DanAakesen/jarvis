CREATE TABLE dbo.google_change_cursors (
  owner_object_id uniqueidentifier NOT NULL,
  stream_key char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  revision int NOT NULL,
  position nvarchar(max) NOT NULL,
  CONSTRAINT PK_google_change_cursors PRIMARY KEY (owner_object_id, stream_key),
  CONSTRAINT CK_google_change_cursors_position CHECK (ISJSON(position) = 1)
);
CREATE TABLE dbo.google_change_items (
  owner_object_id uniqueidentifier NOT NULL,
  stream_key char(64) COLLATE Latin1_General_100_BIN2 NOT NULL,
  item_key binary(32) NOT NULL,
  snapshot nvarchar(max) NOT NULL,
  CONSTRAINT PK_google_change_items PRIMARY KEY (owner_object_id,stream_key,item_key),
  CONSTRAINT FK_google_change_items_stream FOREIGN KEY (owner_object_id,stream_key)
    REFERENCES dbo.google_change_cursors(owner_object_id,stream_key) ON DELETE CASCADE,
  CONSTRAINT CK_google_change_items_snapshot CHECK (ISJSON(snapshot) = 1)
);
