-- Additive training log muscle groups for daily.workout_entries (issue #2353).
-- Existing rows in daily.workout_entries are not rewritten; reads derive muscle groups from session_type
-- whenever a workout has no rows in daily.workout_entry_muscle_groups.

CREATE TABLE daily.workout_entry_muscle_groups (
  workout_id uniqueidentifier NOT NULL,
  muscle_group varchar(20) NOT NULL,
  CONSTRAINT PK_daily_workout_entry_muscle_groups PRIMARY KEY CLUSTERED (workout_id, muscle_group),
  CONSTRAINT FK_daily_workout_entry_muscle_groups_workout FOREIGN KEY (workout_id) REFERENCES daily.workout_entries (id),
  CONSTRAINT CK_daily_workout_entry_muscle_groups_group CHECK (muscle_group IN (
    'Chest', 'Back', 'Shoulders', 'Biceps', 'Triceps', 'Forearms', 'Core',
    'Glutes', 'Quads', 'Hamstrings', 'Calves', 'Cardio'
  ))
);

CREATE INDEX IX_daily_workout_entry_muscle_groups_group
  ON daily.workout_entry_muscle_groups (muscle_group, workout_id);
