# Jarvis iOS: backend integration contract

The backend endpoints the native iPhone app uses. Check the [shared client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore) and the relevant backend route before changing a payload. [PLAN.md](../../PLAN.md) owns device acceptance.

## 1. Sign-in and session

- HTTP and SSE send `Authorization: Bearer TOKEN`. [Entra verification](../../apps/backend/src/auth/verify.ts) requires the API audience, a v2 issuer, `access_as_user` and the owner `oid`/`tid`; a non-owner gets 403.
- After sign-in, `POST /auth/session` mints a bearer token. Limits: 10 days idle, 30 days total, 10 active sessions. Expiry requires sign-in. `DELETE /auth/session` revokes this device, `/auth/sessions` all devices. See the [operator procedure](../runbook.md#owner-session-switch).
- MSAL uses auth code with PKCE and a registered mobile redirect. Store the token as `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` for background and CarPlay access. Face ID or the passcode gates the screen, not the token or active Voice controls.

## 2. Chat (HTTP plus SSE)

For cross-device composer reads, saves and send revisions, see [Shared Chat draft](#shared-chat-draft).

1. `POST /conversation/sessions` with `{channel: "chat", language: "da" or "en"}` returns 201 and `{id, ...}`.
2. `POST /conversation/sessions/:id/turns` with `{text (1 to 20000 characters), attachmentIds (up to 5), screenContext}` answers as a server-sent event stream.
3. Stream events include `user`, `delta {text}`, `acknowledgment`, `food_invitation`, `continued`, `interrupted`, `done` and `error`. To steer, POST `{text}` to `/conversation/sessions/:sessionId/steer` with the original message ID in `X-Jarvis-Turn-Id`. A 202 returns the saved owner message. A 409 means that turn is no longer accepting messages. A `continued` event contains a saved assistant reply. If PI fails while a follow-up is queued, `interrupted` carries the saved failure message. Display either event and keep reading for the follow-up answer.
4. `GET /conversation/turns/active` returns `{turns: [{sessionId, messageId, language}]}`. Keep the accepted turn's two IDs across backgrounding. Reattach with `GET /conversation/sessions/:sessionId/turns/:messageId/events` (SSE) or cancel with `POST /conversation/sessions/:sessionId/turns/:messageId/cancel` (`{cancelled: true}`). Either returns 404 if the turn or session does not match.
5. History: `GET /conversation/history?limit=50&before=CURSOR&sessionId=ID` returns `{messages, nextCursor}`.
6. Attachments: `POST /conversation/attachments` as multipart, one file up to 20 MB, returns `{id, name, contentType, size, status}`.
7. `tool_activity` streams PI progress and tool outcomes. History retains tool receipts separately from the final answer.
8. Errors: 401 sign in again, 403 not the owner, 429 wait for `Retry-After`, 503 try again later.

## 3. Voice (WebSocket)

- The iPhone opens the JSON WebSocket at `wss://BACKEND/voice` for English and Danish. During a Watch call, microphone audio, reply audio and captions travel over WatchConnectivity through the paired iPhone; the Watch does not open the backend socket.
- The iPhone batches adjacent reply audio or caption fragments for Watch delivery. When a call ends, the Watch reads the saved conversation to recover missed captions.
- Auth: exactly two subprotocols, `jarvis.voice.v2` and `jarvis.auth.TOKEN`.
  v1 is rejected during the upgrade and has no alias or fallback.
- Terminal: `jarvis.session.ended` is clean completion only.
  `jarvis.session.failed` carries `retryable` and `closeCode`; clients reconnect
  only when `retryable` is true. If saving the ended session fails, the relay sends
  a retryable failure and closes the WebSocket with code 1011.
- The active Foundry voice agent supplies the voice and instructions.
- Audio: base64 PCM16 little-endian, mono, 24 kHz inside JSON messages. There is no Opus.
- The microphone is open (no push to talk). The relay owns turn boundaries;
  a partial transcript or short backchannel is not a command to stop playback or tool work.
- Client sends: `jarvis.voice.input_audio.append {audio}`, `jarvis.microphone.active`, `jarvis.microphone.muted`, `jarvis.session.end`, `jarvis.camera.state`, `jarvis.voice.playback.completed {responseId, audible}`, `jarvis.screen.context`, and `jarvis.screen.context.unavailable`.
- Server sends `jarvis.session.ready` with a numeric session ID, `jarvis.voice.activity`,
  `jarvis.voice.input_transcript.delta` / `.completed`, `jarvis.voice.output_transcript.delta`,
  and `jarvis.voice.response.started`, `jarvis.voice.audio.delta`, and
  `jarvis.voice.response.completed` / `.cancelled` keyed by `responseId`.
  GPT-Live upstream sends `session.input_transcript.delta`, `session.delegation.created`,
  `session.output_transcript.delta` and `session.output_audio.delta`; this route does not
  send Realtime `speech_started` / `speech_stopped` or `response.done`.
- A response completion marks the end of its audio stream, not a saved reply.
  The client's Speaking status lasts until the matching local playback drains
  or is cancelled, then reflects relay Thinking or Listening. A played buffer
  also confirms all preceding buffers on the same player. The Watch retries a lost
  playback acknowledgement with the same request ID while that call is active. After
  delegated work hands a reply to GPT-Live for speech, the relay remains at
  Thinking until audio starts or the wait expires. Chat refreshes stored rows
  on the existing `now` SSE message.
- Reconnect: exponential backoff, up to 8 attempts, at most 10 seconds apart.
- GPT-Live is audio-only; the presence of legacy camera or screen controls does not establish live visual input. Show unsupported capture honestly.
- Sources: [native Voice client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Voice), [backend Voice](../../apps/backend/src/voice).

## 4. Generated views

- Shape: `GeneratedView`, version 1, in `packages/contracts/src/index.d.ts` with runtime guards in `index.js`. It is JSON, not Zod.
- Renderers: table, list, detail, text (plain or markdown), timeline, chart (line, bar or area, up to 5 series and 1000 points), map, task-card, status, image, html-app, knowledge-graph, code. The iPhone map view carries a lookup reference and optional rerun request, not the MapKit result.
- Actions (up to 10 per view): open-route, open-link, call-tool, window.
- Renderer support varies by surface. Unsupported blocks keep a text alternative; use the native Workspaces surface for user-opened generated apps.

## 5. App control (workspace commands)

### Apple Maps handoff in Chat

The conversation retains the map lookup ID. After a successful MapKit acknowledgement, its originating iPhone can PUT a MapKit JPEG and up to three ranked places to `/now/workspace/maps/{lookupId}` with its live workspace session ID and the phone cache expiry in Unix milliseconds. The owner can GET the card there. A 204 means the temporary result is unavailable. The server keeps at most eight cards in memory for up to five minutes. Clients evict expired cards and keep them out of offline history. Older iPhone builds continue to send the original acknowledgement.

### Windows turns and embedded tabs

On a voice socket advertising `windowsVision` in `jarvis.session.ready`, Windows opts in with `jarvis.voice.visual.source` (screen, camera or null). For each delegated Windows utterance, the relay may request one fresh caption via `jarvis.voice.visual.request`. Reply on the same socket with `jarvis.voice.visual.result`, matching `id`, `description` and ISO `capturedAt`. Changing the source invalidates the request. Frames use the existing authenticated frame budget.

Task reminders may include `evidence[].task` with vault path and version. Match both before opening a task. Older and ambiguous reminders may lack this reference.

On Windows, send the same installation-runtime UUID in `x-jarvis-windows-client` on `GET /now/events` and `POST /now/workspace/state`, including after reconnect. The ready event advertises `windowsTurnOrigin: true`. Include open panel tab IDs in the desktop snapshot.

- When the ready event advertises `windowsVoiceTab: true`, the first Voice audio append may include a UUID `windowsTabGrant` beside a browser origin. It applies only to that original tab. The Windows client checks the grant on every shared-page operation. Revoking or replacing it invalidates pending reads. The grant stays out of audio-provider messages and model prompts.
- Capture `windowsOrigin: {sessionId, surface, tabId?}` at the originating gesture; send it with Chat or the first Voice audio append. Use `widget`, `desktop` or `browser` (requires an open `web-<uuid>` tab). The active turn and steering keep that origin despite focus changes. A stale origin returns Chat 409 or Voice close 1008; there is no cross-client fallback.
- Advertise the panel with `x-jarvis-panel-browser: 1`. An expiring `windows-browser` event carries request ID, tab and operation (`open`, `inspect`, `act`); `windows-browser-cancel` carries the request ID. `POST /now/windows/browser/:id/receipt` with `{sessionId,tabId,success,result?}` returns 204 only for the matching owner, connection, request and tab; a mismatched receipt returns 409.
- For a shared pane, send `sharedScreenContext.windowsTab: {id,grant}` with the description. The tab must match the turn and the client checks the current sharing grant on each operation. Server-side Decision verifies completion from a fresh observation in the same tab.

The [workspace routes](../../apps/backend/src/core/now.ts) serve all clients:

- `GET /now/events`: `workspace-ready` issues a connection `sessionId`; `workspace-command` and `workspace-cancel` carry work. Register and acknowledge with that session ID or get 409 once stale.
- `POST /now/workspace/state`: flat `{sessionId,windows,contextPanelOpen,device?,frame?,view?}` (not a `snapshot` wrapper). Up to 32 windows, each with `viewId` and `title`. Device kind: `desktop`, `phone`, or `tablet`. Success 204; invalid 400. Unless a turn binds an origin, the newest snapshot selects the active client.
- `POST /now/workspace/commands/:commandId/ack`: `{sessionId,applied,outcome?,reason?}` before `expiresAt`. Outcomes: `refused` or `error`; reason: 1–300 characters. Success or identical repeat 204; non-pending 404. Up to eight pending commands. IDs deduplicate by payload; targets are `active`, `desktop`, `phone` or `all`.
- A foreground iPhone advertises `appleMaps`, `appleMapsNearby` and `appleMapsNearest`. Receipts give match count, narration status, optional reason and origin (`precise_iphone` or `provided_address`). Nearby matches include `nearbyRadiusMeters`; a successful nearest lookup returns one match with `nearest: true`. Results stay in phone memory for five minutes; Refresh reruns the saved lookup. Attachment does not prove display.
- With `preciseLocation`, `current-location` returns a `locationReceipt` with coordinates, accuracy in metres, observation time and optional address. Denied permission, reduced accuracy or a missing fresh fix returns unavailable.

### Proactive device location

The Proactive `Location` source reads the saved device location from Settings and treats it as coarse, last-observed context. The iPhone refreshes it while Jarvis is active and after a significant movement callback. A separate **Update location in background** switch in Proactive is off by default and controls Core Location significant-change monitoring; monitoring also requires the Proactive `Location` source to be enabled. Turning that source off stops monitoring and clears the local background opt-in. The app never requests Always authorization. With While In Use access, the opt-in background session may show iOS's location indicator and can refresh while iOS keeps Jarvis active. With Always access, iOS can relaunch Jarvis for a significant movement event unless the person force quits the app. **Open iPhone Location Settings** lets the person choose an access level explicitly.

Movement and foreground-resume updates use the existing coarse location settings patch (city, coordinates rounded to about one kilometre, and observation time). The backend's existing location-source poll detects the changed fact when that source is enabled; no new API route or automatic proactive-source enablement is involved. Maps keeps its separate foreground precise-location flow and temporary full-accuracy prompt.

The AppDelegate restores the opted-in Core Location monitor before the scene is created, including when Core Location launches the app for an event. A location launch marks a pending settings sync. The app clears that marker only after the backend accepts the coarse location; if the device has not been unlocked since restart and the session token is unavailable, the next foreground resume forces a fresh sync. Background saves are serialized by observation time so an older geocoder or network request cannot overwrite a newer fix. A disabled Location source, revoked iOS permission, signed-out session, or backend owner rejection stops the monitor; signing in again does not restore the opt-in automatically. Always access is never requested in code.

Before each unattended background write, the app fetches the authenticated owner's current Proactive settings and proceeds only when the Location source is confirmed enabled. A disabled or unverifiable source skips the write; foreground location saves remain unchanged.

## 6. Tools

- `GET /tools` lists them. `POST /tools/:toolName` runs one and returns `{tool, outcome: "ok" or "refused" or "error", result, confirmation}`.

## 7. Approvals from the Lock Screen

- `GET /now` lists pending `{id,actionKind,summary,expiresAt}`; its events stream emits refresh and `approval_pending` status. `POST /now/confirmations/:id` with `{decision: "approve" or "reject"}` returns 204, non-owner 403, unknown/expired/used 404, or unavailable 503. SQL consumes approval once within five minutes. The waiting action is process-local; startup expires pending requests.
- `POST /ios/approval-notifications` registers token, timezone and preview actions; `DELETE` removes the registration. The APNs alert carries `confirmationID` and expires with the request. The last registered `showActions` selects whether the category offers actions; denial of notifications does not block in-app decisions.
- `jarvis.approval` actions require authentication. The handler uses the Keychain session, an eight-second timeout and no retry. In-app Chat suppresses duplicate banners when showing the action bar. An alert resolved elsewhere may remain until refresh; a stale action gets 404. These alerts are not Live Activities.

## 8. Reply notifications and Live Activities

Normal reply pushes open the exact committed session and message. Approval and proactive routes are distinct. Factory and durable job Live Activities register per-activity tokens for update/end, not alert or push-to-start tokens. See [the push lifecycle](../architecture.md#reply-push-and-reminders); device receipt and tap routing are separate checks.

## 9. Notes area

| Screen action | Existing route and contract |
|---|---|
| Load the vault folders | `GET /notes/tree` returns `directories`, `rootNoteCount`, `truncated` and `updatedAt`. |
| Read or change the manual folder order | `GET /notes/folder-order` returns `orders` (`parent`, `folders`); `PUT /notes/folder-order` with `{ parent, folders }` replaces one parent's order. Owner only; display metadata, never a file move. |
| List notes or load a folder | `GET /notes?limit=50&offset=N`, optionally with `directory=PATH`, `folder=NAME` or `query=TEXT`. Use `sort=updated` for the newest-first native library. |
| Read pinned-note titles | `POST /notes/summaries` with `{paths}`; up to 50 exact paths, independent of pagination. |
| Open a note in the editor | `GET /notes/note?path=PATH` returns `path`, Markdown `content`, the current `sha` and a GitHub URL. |
| Create a note | `POST /notes` with `{path, content}` returns `path`, `commit` and `url`. |
| Create an empty folder | `POST /notes/folders` with `{path}` returns the confirmed `path` and `commit`. A safe visible path is required; an existing directory/file returns 409. |
| Save, move or delete a note | `PUT /notes/note` saves content against its SHA. An optional `destination` moves the same filename in one commit. An occupied destination returns 422, a stale SHA returns 409. `DELETE /notes/note` requires the path, SHA and owner confirmation. |
| Load task groups or search tasks | `GET /vault/tasks` with `state=open` or `state=all`, optionally `q=TEXT`. Rows contain due date/time, priority, source path/line/version and effective scope; the list supplies `today`. |
| Complete or reopen a task | `PATCH /vault/tasks` with the exact source `path`, `line`, `text`, `version` and `done`. A stale version returns `409`; refresh before another write. |
| Edit task | `PUT /vault/tasks` with source identity/version, `newText` and optional due date/time, priority and `scope` (`personal` or `work`). Omit scope to preserve it. A scope edit keeps the source note, line and task ID. |
| Create a task | `POST /vault/tasks` with `{text,scope,due?,time?,priority?}`. Scope: `personal` or `work`. Priority: `normal` (default), `medium` or `high`. |
| Load the graph | `GET /knowledge/graph` returns the graph nodes and edges. |
| Search note graph nodes | `GET /knowledge/search?q=TEXT` returns matching graph `nodeId`s and snippets. Load the graph first so results can be resolved to note paths. |

Read graph notes through `/notes/note`, not Personal Memory. Screen endpoints are separate from assistant tools. Empty folders use `.gitkeep`, not a note. A warm snapshot is not proof of freshness or a confirmed write. See the [Vault routes](../../apps/backend/src/vault/index.ts) and [Notes client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Notes/JarvisNotesClient.swift).

## 10. Settings area

| Screen action | Existing route and verified contract |
|---|---|
| Load or save General and Models settings | `GET /settings` returns `settings`, `options` and `credentials`; `PATCH /settings` accepts `{settings: partialSettings}` and returns the fresh response. Appearance includes display mode, accents, surface tints, shared finish and `card-glow` with optional `card-glow-color`. |
| Edit People and topics on X from Proactive | Read `settings.xWatchlist.watches`. Each entry has a stable `id`, an optional `handle` (null for a topic), required `interest`, `delivery` (`inbox` or `push`) and `enabled`. PATCH `{settings:{xWatchlist:{watches:[...]}},expectedXWatches:[...previous entries]}`. On 409, reload before reconciling edits. Chat and Voice additions use the same list. Both delivery choices save to the Jarvis inbox. Push also requests a phone notification. |
| Read estimated X usage | `GET /settings/x-usage` returns the current UTC `month` (YYYY-MM) and `watches` containing `id`, `postReads` and `estimatedUsd`. A successful response with an absent entry means zero recorded reads for it. Each post costs an estimated $0.005; a post matching multiple entries splits its cost equally. |
| Load models and deployments | `GET /models` returns the catalogue and deployment data. `POST /models/deployments` creates a deployment; `DELETE /models/deployments/:name` removes one. |
| Renew a credential | `POST /settings/credentials/:name/renew` is owner-only and supports `codex-login`; it returns `{credential}`. |
| Edit training/nutrition targets | `GET` and `PATCH /health/training-targets` or `/health/nutrition-targets`. A patch is a top-level object of changed values; `null` clears a target. |
| Read Health upload credential state | `GET /api/health/upload-credential` returns state and optional expiry. Minting through `POST` requires an Entra owner token, not an owner-session token; it is separate from native HealthKit sync. |
| Toggle proactive work | `GET /proactive/settings` returns `paused` and a 64-character `revision` among its settings. `PATCH /proactive/settings` accepts `{paused, expectedRevision}`; the revision prevents stale writes. |
| Personal Memory | `GET /memory?folder=General&limit=50&offset=N&query=TEXT` returns SQL `items`, `count`, `limit`, `offset`, `hasMore`. The next offset uses the raw count, before client filtering. `GET /memory/:id` includes source history; `PATCH` takes `{text}`; `DELETE` returns 204 after commit. |
| List and delete routines | `GET /routines` returns `{routines}`. The web panel deletes through `DELETE /recipes/:id`, which returns 204. |
| Read account and sign out | `GET /me` returns the owner display name. Remove the Keychain token only after the server confirms revocation. |

### Shared Chat draft

The owner's everyday Chat has one text draft across iPhone and Windows, including before a transport session exists. Read `GET /conversation/draft` on opening Chat and refresh while visible. The initial result is `{"text":"","revision":0}`. Debounce typing and `PUT /conversation/draft` with `{"text":"draft text","expectedRevision":0}`. The response contains the authoritative text and revision. Preserve a local edit on 409 and use the returned draft to resolve the conflict. Empty text clears a draft. Attachments stay on the originating device until sent.

On explicit Send or steering, include the integer `draftRevision` with the normal message request. Acceptance consumes that revision in the message transaction. A concurrent edit survives. An unrelated Voice or Watch message omits the field. Read the current draft again after acceptance before saving text typed while sending.

### Shared Notes and Tasks preferences

The owner's `GET /notes/preferences` returns ordered `pinnedNotePaths` and `pinnedTaskIds`, `recentVisits` (up to 50 distinct paths, most recently opened first), `noteSort` and `taskSort`. Record a visit when a note opens. Task pin IDs use the source path and task version joined by `#`. The manual folder order remains at `/notes/folder-order`.

`PATCH /notes/preferences` returns the updated preferences. Each installation persists a UUID and a sequence starting at 1. Persist the batch before sending and replay it intact on uncertain delivery. A 409 and `expectedSequence` identify a gap. Reordering preserves pins added concurrently by another client.

The request is `{clientId,sequence,operations}`:

| Operation | Fields |
| --- | --- |
| `pinNote`, `unpinNote`, `removeNote` | `path` |
| `pinTask`, `unpinTask` | `id` |
| `orderNotes`, `orderTasks` | `paths` or `ids` in display order |
| `visit` | `path`, ISO timestamp `openedAt` |
| `noteSort`, `taskSort` | `value`, one of updated/title/manual for Notes or due/priority for Tasks |
| `renameNote`, `replaceTask` | `from`, `to` |
| `initialize` | Existing `pinnedNotePaths`, `pinnedTaskIds`, `recentVisits` and optional sorting preferences. Merges surviving local choices during migration. |

### Shared Appearance on iPhone and Windows

Use the authenticated owner's API base and existing Settings credentials. `GET /settings/appearance` returns the following.

| Property | Client use |
| --- | --- |
| `appearance` | Saved settings. A missing optional colour means the owner has no override. |
| `effective` | Values to render, including primary and secondary colours, finish percentages, Card glow, icon, opening screen and background motion. A null surface tint uses the native material. Individual cards inherit the shared card tint unless overridden. |
| `options.orbPresets` | Each preset’s ID, display label and primary hex colour. Use the ID to select the platform artwork. |
| `options.fields` | Supported keys, allowed values and numeric bounds for editors. |
| `options.registry` | Field definitions with Basic or Advanced grouping, editor labels, defaults and schemas. The same registry supplies backend validation and `set_theme` input constraints. |

`PATCH /settings` writes only changed appearance keys. Save icon and accent together for a preset; set an optional override to `null` to clear it. Read on launch, foreground and after save. Revalidate while active with the last ETag in `If-None-Match`; 304 keeps the cache. `initializeAppearance` seeds missing local choices on iPhone upgrade.

See [Settings routes](../../apps/backend/src/core/settings.ts) and the [Proactive code](../../apps/backend/src/proactive).

## 11. Health dashboard

The dashboard calls `GET /health/capabilities` with `Accept: application/json;version=6`, then queries only advertised sources. The `daily.*` source names are unchanged. Native HealthKit sync posts to `/health/sync`; it is separate from the [Health upload credential and ingestion contract](../reference/daily/health-ingestion.md).

Foreground Chat, Voice and Health sync permitted Copenhagen-day active energy. Health also syncs new body readings and refreshes the dashboard. Pull-to-refresh runs the full sync, including 30-day body trends. Workout kcal are measured separately.

| Dashboard block or action | Existing endpoint and source |
|---|---|
| Gym and Run rings; recent-session rows | `POST /health/query` with `source: "daily.health.workouts"` and the selected Copenhagen date range. |
| Steps ring | `POST /health/query` with `source: "daily.health.metrics"`, `metric: "step_count"` and the selected date range. Targets come from `GET /health/training-targets`. |
| Nutrition | Today reads calories eaten, allowance and calories left from `GET /health/nutrition-budget`. Period averages and macros use `daily.nutrition.days` from `POST /health/query`. The protein target comes from `GET /health/nutrition-targets`. |
| Log one meal | `POST /health/meals` takes `idempotencyKey` (UUID), `occurredAt` (ISO timestamp), `energyKcal` (>0–10,000) and `proteinGrams?` (0–1,000). Replay the identical payload; the receipt confirms values and Copenhagen `mealDate`. |
| Sleep value and sleep-night detail | `POST /health/query` with `source: "daily.health.sleep"`; the selected night is queried again for its detail screen. |
| All history | Owner `GET /health/dashboard-history/:kind` returns monthly history for `training`, `steps`, `sleep` or `nutrition`. Training months retain workout count in **total** and add **activeKcal** and **measuredWorkouts** for energy coverage. For `body` it returns occupied date ranges per metric and year for the paged measurements query. |
| Open a workout | `POST /health/query` with `source: "daily.health.workout"` and the exact `workoutId`. Optional heart-rate samples use `source: "daily.health.heart-rate"` with that same ID. |
| Open meals | `POST /health/query` with `source: "daily.nutrition.meals"` and the selected date range. |
| Body trend catalogue and detail | `POST /health/query` with `source: "daily.health.metric-catalog"`, then `source: "daily.health.metrics"` with the selected metric name and date range. |
| Freshness status | `POST /health/query` with `source: "daily.sync"`. The authenticated `GET /now/events` stream can trigger a reload. |

See the [Health client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Health/JarvisHealthClient.swift) and [backend module](../../apps/backend/src/health).

## 12. Software Factory area

The authenticated [Factory routes](../../apps/backend/src/factory/index.ts) own payload schemas. Board, Needs Dan and Releases use one selected project.

| Screen action | Existing route and contract |
|---|---|
| Load active projects | `GET /factory/projects` returns project records with repo, default branch/agent and policy. |
| Load a board | `GET /factory/board?project=ID` returns `{project,fetchedAt,stale,columns}`. Placement is server-owned; each card has an issue and optional PR/task. No all-project board. |
| Filter tasks | `GET /factory/tasks` accepts `projectId`, `agent`, `state`, `createdAfter`, `createdBefore`, `search`, `limit` and `offset`. |
| Refresh board live | `GET /now/events` emits `board` with `{projectId,version}`. Refresh only the matching board. Revoking the owner session closes its streams. |
| Load task details | `GET /factory/tasks/:id?eventLimit=N&eventOffset=N` returns the task record, bounded `events` page and `usage` records. |
| Load delivery progress | `GET /factory/tasks/:id/status` returns task and PR status, the ordered `flowStages`, and actions the server can currently verify. `flowStep` identifies the primary stage. Independent stage states allow checks and review to be pending concurrently. |
| Inspect PR evidence | `GET /factory/tasks/:id/pull-request?view=diff\|reviews\|log` returns bounded evidence for the linked PR. A log requires a failed run ID that matches the current PR head. |
| Act on the linked PR | `POST /factory/tasks/:id/pull-request-actions` accepts `{kind,headSha,confirmed,runId?}` for merge and workflow rerun. The server verifies the current head and allowed action again before writing to GitHub. |
| Receive task timeline updates | `GET /factory/tasks/:id/events` streams `task` with persisted event IDs. Resume with `Last-Event-ID`; `ready` ends replay. |
| Control a task | `POST /factory/tasks/:id/controls` takes `action` (`steer`, `pause`, `resume`, `cancel` or `recover`) and `message` for steering. Only a 409 with `confirmationRequired: true` offers an explicit retry with `confirm: true` and the same action/message. `/factory/tasks/:id/retry` retries a failed start, not a session recovery. |
| Create a task | `POST /factory/tasks` takes `{projectId,submissionId,title,request,agent?,modelOverride?,reasoningOverride?}` and returns the linked issue and task. Retry uncertain submission with the exact payload and same UUID. Save completion policy separately with `PATCH /factory/projects/:id`. |
| Releases and commits | `GET /factory/projects/:id/releases` supplies linked PRs, runs, deployments and optional `graph.commits`. `GET /factory/releases/:id` resolves the project. Recent commits use the flat list and its truncation flag, not a separate endpoint. |

## 13. Workout lift logs

Web Health and iPhone Training use the same owner routes.

- Capability version 6 advertises `daily.health.lifts`. Query it with
  `POST /health/query` and `{source: "daily.health.lifts", limit?, cursor?,
  lastPerExercise?}`. `limit` is 1–100 (default 50); replay the exact
  `coverage.next` cursor `{performedAt, id}`. Without `lastPerExercise`, this
  returns recent non-deleted entries. With it true, the result contains the
  latest non-deleted row for each normalized exercise key. The response uses
  the standard Daily `items`, `units`, `freshness`, `coverage` and `revision`
  envelope; weight is `kg`, and reps/sets are counts.
- Create with `POST /health/lifts` and a JSON body containing a UUID
  `idempotencyKey`, `exerciseName` (1–80 characters), `weightKg` (0–1000,
  at most two decimals), `reps` (1–1000), `sets` (1–100), and optional
  `performedAt` ISO timestamp. If omitted, the server records the current
  time. A new row responds 201; a matching retry responds 200 with the prior
  entry and `replayed: true`.
- Correct any subset of `exerciseName`, `weightKg`, `reps` and `sets` with
  `PATCH /health/lifts/:id`. Soft-delete with `DELETE /health/lifts/:id`.
  Successful corrections and deletes return `{entry}`; missing/deleted IDs
  return 404. Bodies are strict and bounded; invalid requests return 400,
  store failures 503. These routes and lift reads are owner-only; the Jarvis
  agent token does not have access.
- Watch free-form capture uses `POST /health/lifts/capture` through the phone. iPhone Home saves a Vault note through `POST /notes`. Training edits lifts at their source: the [SQL lift routes](../../apps/backend/src/health/routes/lifts.ts) or the SHA-checked Notes API. The [Gym tool](../../apps/backend/src/health/tools/gym.ts) reads both.

## 14. Usage, Status and Proactive

`GET /usage?period=` uses `healthCostTotals` for daily costs in `current_month` or `last_month` (UTC), and `monthlyCostTotals` for `all`. Show the cutoff and distinguish truncated details and list-price model estimates. A bar scopes the breakdown to its interval; expired snapshots wait for refresh.

Read `GET /status`, `/proactive/status`, `/proactive/items?state=open|all` and `/proactive/runs`. `POST /proactive/runs` returns 202. Edit About me through `PATCH /settings` using `settings.aboutMe.text`. Edit the review routine through `PATCH /proactive/settings` using `brainInstructions` and `expectedRevision`. A `409 settings_changed` response requires a refresh and draft reconciliation. `POST /proactive/items/:id/feedback` supports `seen`, `dismiss`, `snooze`, `fewer` and `undo_fewer`. The latter two change `fewerLikeThis` without dismissal. Status 404 means unavailable.

## Calendar

Home and Calendar read the owner’s primary Google Calendar through `GET /calendar/events`. Summaries include the ETag and, on occurrences, `recurringEventId`. `GET /calendar/events/:id` returns `{ event, timeZone }` for the selected event or master, including its description, full `recurrence` rules and `originalStartTime` when present. Its time zone comes from the event when Google supplies it.

To create an appointment, `POST /calendar/events` with a stable 32-character lowercase hex ID, subject, start, end and allDay. All-day ends are exclusive. An event first made recurring in Jarvis uses its existing local time zone or the owner’s calendar time zone for legacy UTC events. Create and edit accept optional `location`, `description` and `recurrence`. Omit an optional field to retain its current value on edit. Pass an empty recurrence array to clear the repeat rule on a series. An individual occurrence uses its own ID and keeps the master repeat rule.

To edit or delete, first read the selected occurrence or series. Send its ETag in `If-Match` to `PATCH` or `DELETE /calendar/events/:id`. Schedule edits for the entire series use the master's ID and dates. A missing ETag requires a new read. A conflict requires reading the same ID and reconciling the draft before retrying.
