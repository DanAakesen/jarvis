CREATE TABLE daily.nutrition_estimate_drafts (
  owner_object_id uniqueidentifier NOT NULL,
  session_id bigint NOT NULL REFERENCES dbo.jarvis_sessions(id) ON DELETE CASCADE,
  source_message_id bigint NOT NULL,
  proposed_at datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(),
  meal_json nvarchar(max) NOT NULL CHECK (ISJSON(meal_json) = 1),
  PRIMARY KEY (owner_object_id, session_id)
);
