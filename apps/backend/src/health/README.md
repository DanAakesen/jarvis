# Health module

[`composeHealth`](composition.ts) is the production entry point. It registers
nothing when the server switch is off. The checked-in
[deployment](../../../../infra/main.bicep) sets `JARVIS_HEALTH_ENABLED` to `true`;
the enabled module uses the existing backend SQL pool and resolves the owner
from the authenticated request. `daily` remains the SQL schema and source-key
namespace. `/health/*` and `health_*` are the current route and tool names.

## Read and write boundaries

- [`HealthQueryService`](query.ts) serves `/health/query`, `health_query` and
  `health_show`. Health and nutrition reads use bounded SQL queries and return
  partial data explicitly. Use `/health/capabilities` for the caller's source
  list; capability versions are separate from the query contract. Version 6
  advertises lifts only to the signed-in owner when the lift reader is composed.
- `GET` / `POST /health/workouts`, `PATCH` / `DELETE /health/workouts/:id`,
  `GET` / `POST /health/max-lifts` (with `/health/lifts` aliases for installed
  clients), `GET /health/exercises`, and `POST /health/training/import-gym-notes`
  are owner-only training routes backed solely by SQL (`daily.workout_entries`,
  `daily.workout_entry_muscle_groups`, `daily.lift_entries`). `GET /health/workouts`
  accepts `days` of `7`, `14`, `30`, `90`, `182` or `365` (or omitted for all
  time), `limit` `1..500` (default `50`), and optional `muscleGroup`, returning
  `{ items, hasMore }` from a single `limit + 1` indexed query. The backend never
  writes Gym log Vault notes; Vault access in the Health module is read-only for
  legacy Gym log visibility and the one-time idempotent importer.
- A logged session and its Apple Watch workout count once. The owner's links
  pair first; records no link claims still match one-to-one when they are the
  same gym or run kind and start within two hours. `GET /health/workouts/:id/link-candidates` lists synced workouts
  from the session's day or the day next to it that no other session holds;
  `PUT /health/workouts/:id/link` (`{ appleWorkoutId }`) sets or changes the link
  and `DELETE` removes it. Links live in `daily.workout_links`, apart from
  `daily.health_workouts`, so Health sync cannot overwrite them. Progress,
  monthly history and proactive training progress share
  [`health/workout-match.ts`](health/workout-match.ts): a linked pair is one
  session on the logged gym day, with the Watch's duration and energy and the
  session's muscle groups and lifts. The time match is never stored and removing
  a link restores it. A deleted session's link is ignored and freed.
- Apple Health `daily.health_workouts.workout_type` is normalised on read in
  [`health/workout-type.ts`](health/workout-type.ts) without rewriting stored
  rows. That same module owns the shared narrow workout classifier (`gym` and
  `run` only) used by monthly training history, `health_summary`
  counts, and proactive weekly progress / `training:workouts` facts; raw
  activity queries (`daily.health.workouts`) keep all retained activities.
- Chat `health_summary` returns `thisWeek` (Monday to today) and `rolling7`
  (last 7 days) counts from the progress reader's matched synced and
  Jarvis-logged sessions: `allSessions` is every session (`gymSessions`, `runs`,
  `otherSessions`), and `workoutCount` stays gym plus runs, the goal figures.
  Both blocks list those same sessions in `sessions`. All counts and `sessions`
  are null when that read fails. The older `today.workouts` and
  `rolling7.workouts` stay synced Apple Health only, labelled by `workoutsScope`.
  Calorie balance uses the food budget's daily energy rule over every metric page
  in the range, so an unmarked iPhone active or resting row is unknown, as in
  progress.
- Chat metric reads (`health_summary` today, `health_history`, `health_query`
  and `health_show`) blank the values of a row that is not a day total and set
  `dailyTotal: unknown` with `dailyTotalReason`: a summed or energy figure from
  an unmarked iPhone upload (`partial_iphone_upload`), or negative energy
  (`invalid_value`). Latest and average readings, other exporters and the
  `/health/query` and HTTP read contracts are unchanged.
- `GET` and `PATCH /health/training-targets` are Settings routes for the signed-in
  owner. Unset weekly gym/run or daily steps targets stay null. A patch changes
  only the supplied fields; null clears a field. The `daily.health.training-targets`
  query is read-only.
- `GET` and `PATCH /health/sleep-target` are the Settings routes for the sleep
  goal in hours (0–24, decimals allowed). It is saved in `dbo.settings` under an
  owner key and needs no coach profile, so it can be set on first use. An older
  coach profile value counts until the first save, and saving never changes the
  profile. Settings, Chat and progress read this one value; it cannot be cleared.
- `health_coach_status` returns `settingsGoals` (resting burn, deficit, protein,
  steps, sleep, gym, runs) instead of the coach profile's older copies. A Chat
  change to steps, gym, runs or sleep writes the Settings value; protein and
  deficit change through `health_nutrition_targets`. Every value is checked
  before the first write. A goal whose store cannot be read is listed in
  `unavailable` (null means unset). A save whose follow-up read fails is still
  committed; a failed write reports what is confirmed and what is unknown with
  `outcomeUnknown`.
- `GET /health/progress` and `/health/progress/weekly` are owner-only reads of
  [`progress/`](progress/model.ts): one SQL batch per selected period, the
  nutrition budget rule and the workout matcher that monthly training history
  uses. `createHealthProgress` gives Home and the Health briefing the same
  weekly facts in process, without a request or a model call. A body reading far
  from its neighbours is left out and named in `excludedReadings`; body averages
  too far apart give no change. Total burned is actual resting plus active energy
  from merged day totals; the resting target never stands in for a missing reading.
  A goal that cannot be read fails `/health/progress`, so a client never shows it
  as unset. Home reads with `readWithReadableGoals`, which keeps the records and
  other goals and leaves that goal and anything computed from it out. There each
  goal read has 1.5 seconds before it is cancelled and logged as
  `health.home_goal_unavailable`. The weekly assessment reads no goals.
- [Nutrition](nutrition/README.md) owns the meal ledger and its owner-facing
  tools. [Health upload](health-upload/README.md) owns ingestion and delivery
  receipts. See the [native contract](../../../../docs/ios/integration-contract.md)
  for iPhone routes.
- Calendar and Gmail are in the [Google module](../google/tools.ts), not Health.
  The separate [nutrition MCP connector](mcp/README.md) is not composed by
  production startup.

Offline checks from the repository root:

```sh
npm test --workspace @jarvis/contracts
npm test --workspace @jarvis/backend -- src/health/gym/training-log.test.ts src/health/routes/settings-targets.test.ts src/health/tools/gym.test.ts
```
