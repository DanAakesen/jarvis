-- Explicit, reversible links between a logged gym session and its Apple Watch workout (issue #2796).
-- A separate table so Health sync, which upserts daily.health_workouts, can never overwrite a link.
-- There is no foreign key to health_workouts and no backfill: only the owner creates links.

CREATE TABLE daily.workout_links (
  workout_id uniqueidentifier NOT NULL,
  owner_object_id uniqueidentifier NOT NULL,
  apple_workout_id nvarchar(256) COLLATE Latin1_General_100_BIN2 NOT NULL,
  linked_at datetime2(3) NOT NULL CONSTRAINT DF_daily_workout_links_linked_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT PK_daily_workout_links PRIMARY KEY CLUSTERED (workout_id),
  CONSTRAINT FK_daily_workout_links_workout FOREIGN KEY (workout_id) REFERENCES daily.workout_entries (id),
  CONSTRAINT UQ_daily_workout_links_apple UNIQUE (owner_object_id, apple_workout_id)
);
