ALTER TABLE daily.nutrition_estimate_drafts ADD
  decision varchar(7) NULL,
  decision_message_id bigint NULL,
  CONSTRAINT CK_nutrition_estimate_decision CHECK (
    (decision IS NULL AND decision_message_id IS NULL) OR
    (decision IS NOT NULL AND decision IN ('approve', 'decline') AND
      decision_message_id IS NOT NULL AND decision_message_id > source_message_id)
  );

-- The earlier confirmation path accepted only the first owner reply after the proposal.
EXEC sys.sp_executesql N'UPDATE draft SET decision=''approve'', decision_message_id=reply.id
FROM daily.nutrition_estimate_drafts AS draft
JOIN daily.nutrition_meals AS meal ON meal.owner_object_id=draft.owner_object_id
  AND meal.idempotency_key=JSON_VALUE(draft.meal_json, ''$.idempotencyKey'') COLLATE Latin1_General_100_BIN2
  AND JSON_VALUE(meal.nutrient_provenance_json, ''$.jarvisIntake.sourceFingerprint'') =
      JSON_VALUE(draft.meal_json, ''$.provenance.jarvisIntake.sourceFingerprint'') COLLATE Latin1_General_100_BIN2
  AND JSON_VALUE(meal.nutrient_provenance_json, ''$.jarvisIntake.operation'') =
      JSON_VALUE(draft.meal_json, ''$.provenance.jarvisIntake.operation'') COLLATE Latin1_General_100_BIN2
CROSS APPLY (SELECT TOP (1) m.id FROM dbo.messages AS m WHERE m.jarvis_session_id=draft.session_id
  AND m.role=N''dan'' AND m.id>draft.source_message_id ORDER BY m.id) AS reply;';
