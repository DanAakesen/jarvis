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
- A gym session is a synced Apple Health Traditional Strength Training workout,
  one each. The workout counts only by that activity: the name in any spelling
  of `Traditional Strength Training`, HealthKit's enum form or HealthKit 50,
  in `workout_type` or the activity identifier. A generic label (`gym`,
  `strength`, `strength training`, `weight training`, `weightlifting`,
  `gym workout`, `gym session`) or a guessed title is not evidence of HK 50: it
  keeps its own name, is not counted, and a progress session for it carries
  `strengthTypeUnverified: true`. A manual entry with a muscle group other than only `Cardio`, or a
  gym-like type or title, is a muscle log and never a workout. Progress joins
  muscle logs to gym workouts by Copenhagen training day on every read, so
  nothing is linked or stored: `muscleDays` lists each day's muscles and gym
  workout ids (possibly none), a gym session carries its day's muscles, and
  `muscleGroups[].sessions` counts distinct days. Lifts saved with a muscle log
  are in `unlinkedLifts`.
- Manual run and other activity logs still match one synced workout of the same
  kind starting within two hours
  ([`health/workout-match.ts`](health/workout-match.ts)).
- Manual links are retired. `GET /health/workouts/:id/link-candidates` returns
  an empty list, `PUT` and `DELETE /health/workouts/:id/link` return `410`, and
  `appleWorkoutId` on an entry is always null. The `daily.workout_links` table
  and its rows are kept and nothing reads them.
- Apple Health `daily.health_workouts.workout_type` is normalised on read in
  [`health/workout-type.ts`](health/workout-type.ts) without rewriting stored
  rows. That same module owns the shared narrow workout classifier (`gym` and
  `run` only) used by progress, monthly training history, `health_summary`
  counts, and proactive weekly progress / `training:workouts` facts; raw
  activity queries (`daily.health.workouts`) keep all retained activities.
  Ingest keeps what the source sent in `detail_json.originalIdentity`; when a
  Traditional Strength Training identity arrived only in another field (for
  example a numeric `activityType` beside the name `Gym`), ingest and every
  workout read use it as the activity identifier. A stored row whose source sent
  only a generic or localised name cannot be resolved later: its Apple type is
  unknown until the source sends the workout again with it.
- Chat `health_summary` returns `thisWeek` (Monday to today) and `rolling7`
  (last 7 days) counts from the progress reader's sessions (synced workouts plus
  unmatched run and activity logs): `allSessions` is every session
  (`gymSessions`, `runs`, `otherSessions`), and `workoutCount` stays gym plus
  runs, the goal figures. Both blocks list those same sessions in `sessions` and
  the logged muscles in `muscleDays`. All counts, `sessions` and `muscleDays`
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
  `health.home_goal_unavailable`. The weekly assessment and the summary's
  session calculation read no goals. Coach status uses the summary's successful
  training targets for that request only. An unavailable read still gets a retry.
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
