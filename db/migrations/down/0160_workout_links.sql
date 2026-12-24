IF OBJECT_ID(N'daily.workout_links', N'U') IS NOT NULL
BEGIN
  IF EXISTS (SELECT 1 FROM daily.workout_links WITH (TABLOCKX, HOLDLOCK))
    THROW 51000, 'Workout link rollback requires unlinking every workout first', 1;
  DROP TABLE daily.workout_links;
END;
