CREATE TABLE dbo.notes_preferences (
  owner_object_id uniqueidentifier NOT NULL CONSTRAINT PK_notes_preferences PRIMARY KEY,
  state_json nvarchar(max) NOT NULL,
  CONSTRAINT CK_notes_preferences_json CHECK (ISJSON(state_json) = 1)
);
