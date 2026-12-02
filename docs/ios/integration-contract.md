# Jarvis iOS: backend integration contract

The backend endpoints the native iPhone app uses. Check the [shared client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore) and the relevant backend route before changing a payload. [PLAN.md](../../PLAN.md) owns device acceptance.

## 1. Sign-in and session

- Every HTTP and SSE request sends the header `Authorization: Bearer TOKEN`.
- An Entra token is accepted only when the audience is the API client ID, the issuer is v2, the scope is `access_as_user`, and `oid` and `tid` match the owner. Anyone else gets 403.
- Checked-in Bicep pins owner sessions on. After Microsoft sign-in, `POST /auth/session` mints the one-time bearer token. Idle lifetime is 10 days, the absolute cap is 30 days, and at most 10 sessions are active. There is no refresh call: when one expires, sign in again. `DELETE /auth/session` revokes this device; `DELETE /auth/sessions` revokes all of them. See the [operator procedure](../runbook.md#owner-session-switch) for the pin and rollback.
- Native sign-in: MSAL for iOS with authorization code plus PKCE, a public client, scope `access_as_user`, and a mobile redirect URI registered in Entra. The session token lives in the Keychain with the class `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. Classes that need an unlocked phone would hide the token when the app wakes in the background, runs a notification action or is used in CarPlay, where the phone is usually locked (the CarPlay developer guide lists them as inaccessible).
- Face ID gates the screen, not the token. It uses `LocalAuthentication`, with the device passcode as fallback. A running Voice session stays active; Mute and End remain available.
- Source: `apps/backend/src/auth/hook.ts`, `apps/backend/src/auth/verify.ts`.

## 2. Chat (HTTP plus SSE)

For cross-device composer reads, saves and send revisions, see [Shared Chat draft](#shared-chat-draft).

1. `POST /conversation/sessions` with `{channel: "chat", language: "da" or "en"}` returns 201 and `{id, ...}`.
2. `POST /conversation/sessions/:id/turns` with `{text (1 to 20000 characters), attachmentIds (up to 5), screenContext}` answers as a server-sent event stream.
3. Stream events include `user`, `delta {text}`, `acknowledgment`, `food_invitation`, `continued`, `interrupted`, `done` and `error`. To steer, POST `{text}` to `/conversation/sessions/:sessionId/steer` with the original message ID in `X-Jarvis-Turn-Id`. A 202 returns the saved owner message. A 409 means that turn is no longer accepting messages. A `continued` event contains a saved assistant reply. If PI fails while a follow-up is queued, `interrupted` carries the saved failure message. Display either event and keep reading for the follow-up answer.
4. Reattach after a drop: `GET /conversation/turns/active` returns `{turns: [{sessionId, messageId, language}]}`. Keep the `sessionId` and `messageId` of the accepted turn across backgrounding. These two identifiers also suffice to reconnect to older backends. Reattach with `GET /conversation/sessions/:sessionId/turns/:messageId/events` (a server-sent event stream) and cancel with `POST /conversation/sessions/:sessionId/turns/:messageId/cancel`, which answers `{cancelled: true}`. Both answer 404 when the turn is unknown or the session id does not match it. The web client retries reattaching for up to 15 minutes, 2 seconds apart.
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

### Windows turns and embedded tabs

The Windows main process identifies its current owner connection with an installation-runtime UUID in `x-jarvis-windows-client` on both `GET /now/events` and `POST /now/workspace/state`. Keep that UUID across feed reconnects. A supported server returns `windowsTurnOrigin: true` in the ready event. The normal signed-in desktop snapshot includes open panel tab IDs. Other clients continue to use their existing connection contract.

- Send `windowsOrigin: {sessionId, surface, tabId?}` with a typed turn or the first audio append on a new voice socket. Surfaces are `widget`, `desktop` and `browser`. A browser origin requires the open `web-<uuid>` tab. Capture it at the originating gesture. The server binds the validated client to the persisted message ID for the lifetime of the turn, including steering. A stale connection returns 409 on Chat.
- A Windows turn targets its own display even when a web client reports a newer layout. Reconnecting with the same client UUID restores routing. An absent originating app cannot redirect a command into another user's window or an unrelated desktop.
- The main process advertises its reading pane with `x-jarvis-panel-browser: 1`. The server sends expiring `windows-browser` events with a request UUID, tab ID and operation (`open`, `inspect`, `act`). Reply through `POST /now/windows/browser/{id}/receipt` with `{sessionId,tabId,success,result?}`. A receipt must match its owner, connection, request and tab. A `windows-browser-cancel` event carries the request ID.
- For an explicitly shared panel tab, send `sharedScreenContext.windowsTab: {id,grant}` alongside the usual description. The tab ID must match the turn, and the native client checks its current sharing grant on every shared-tab operation. The Decision provider runs on the server. Completion uses a fresh snapshot of the same tab.

- Stream: authenticated SSE at `GET /now/events` with the events `workspace-ready`, `workspace-command`, `workspace-cancel`. The `workspace-ready` event carries a server-issued `sessionId` (a UUID) for this connection. Send it back in every register and acknowledge call, which answer 409 once that connection is gone.
- Register: `POST /now/workspace/state` with the snapshot fields flat beside the id: `{sessionId, windows, contextPanelOpen}` plus optional `device`, `frame` and `view`. There is no `snapshot` wrapper, and a body that nests the fields under one is rejected with 400. `windows` holds at most 32 entries, each with a required `viewId` and `title`. `device` is `{kind, label}` where `kind` is `desktop`, `phone` or `tablet` and `label` is optional. It answers 204, 400 for an invalid snapshot and 409 when the connection is stale. The most recent snapshot marks the active client.
- Acknowledge each command by the `expiresAt` deadline delivered in its SSE event: `POST /now/workspace/commands/:commandId/ack` with `{sessionId, applied}` and optionally `outcome` (`refused` or `error`) and `reason` (1 to 300 characters). It answers 204, also for an identical repeat, 404 when the command is no longer pending, and 409 when the connection is stale. At most 8 commands are pending, and a command id is idempotent by payload fingerprint.
- A foreground iPhone advertises `appleMaps`, `appleMapsNearby` and `appleMapsNearest` in its device capabilities. The Maps receipt carries the match count, local narration status, optional reason and optional origin source (`precise_iphone` or `provided_address`). Older receipts leave origin precision unspecified. A positive nearby receipt includes the checked radius in `nearbyRadiusMeters`. A successful nearest lookup returns one match and `nearest: true` after comparing named results from the origin. The inline card accepts the same search options as the phone lookup. Attaching a Chat card leaves its display unconfirmed. Places and routes stay in iPhone memory for five minutes. Refresh reruns the saved request.
- For a direct location question, the foreground iPhone advertises `preciseLocation` and answers `current-location` with a separate `locationReceipt`. It contains latitude, longitude, horizontal accuracy in metres, observation time and an optional street address. Denied permission, reduced accuracy or a missing recent fix produces an unavailable response.
- A command `target` is `active`, `desktop`, `phone` or `all`.
- UNVERIFIED: replay after an SSE reconnect, which commands are desktop only, version negotiation, and how the phone and the desktop choose the active client.
- iPhone registers as a `phone` client and acknowledges each received command by its deadline. A successful open request is not evidence that the phone was selected.

## 6. Tools

- `GET /tools` lists them. `POST /tools/:toolName` runs one and returns `{tool, outcome: "ok" or "refused" or "error", result, confirmation}`.

## 7. Approvals from the Lock Screen

- `GET /now` lists the pending confirmations as `{id, actionKind, summary, expiresAt}`. `GET /now/events` carries `refresh` and `status` events (kind `approval_pending`) from the same hub.
- `POST /now/confirmations/:id` with `{decision: "approve" or "reject"}` resolves one. The id is a 43-character base64url string. It answers 204 on success, 403 for anyone except the owner, 404 when the confirmation is unknown, expired or already used, and 503 when the service is not available.
- A confirmation expires within five minutes. SQL records the request and decision and consumes an approval once before the action runs.
- The waiting action is process-local. Startup expires pending SQL requests; a stale notification cannot resume the action. The app treats 404 as no longer available.
- The app registers the `jarvis.approval` category with Approve and Decline actions, both marked `.authenticationRequired`. The handler makes one authenticated `POST /now/confirmations/:id` using the existing Keychain session, with an eight-second timeout and no retry.
- The standard system notification permission prompt appears after sign-in and device unlock, before any approval exists. Denial prevents APNs registration; it does not block in-app approval.
- The owner-only `POST /ios/approval-notifications` stores an APNs token, time zone and preview-action preference; `DELETE` removes that device registration. After an approval is persisted/staged, the backend sends one APNs alert with `aps.alert`, `aps.category`, `aps.thread-id`, `aps.sound`, and top-level `confirmationID`. The body contains the bounded server summary and localized absolute expiry. The last registered `showActions` value selects the category; a changed preview setting may not be registered yet. Verify on a device that setting previews to Never and refreshing registration suppresses Approve and Decline.
- There is no local-notification duplicate: `/now` only reconciles old local alerts and stale delivered alerts; foreground remote banners are suppressed while Chat shows the action bar. Own-device decisions dismiss the delivered notification. The backend does not send a second lifecycle push when another device resolves/expires an approval, so a lock-screen alert can remain until refresh; the existing endpoint rejects stale IDs.
- APNs uses `apns-push-type: alert`, the app bundle topic, priority 10 and the confirmation expiry as the delivery expiration. These are actionable user notifications, not approval Live Activities. Existing task Live Activity updates remain separate.

## 8. Reply notifications and Live Activities

Normal reply pushes open the exact committed session and message. Approval and proactive routes are distinct. Factory and durable job Live Activities register per-activity tokens for update/end, not alert or push-to-start tokens. See [the push lifecycle](../architecture.md#reply-push-and-reminders); device receipt and tap routing are separate checks.

## 9. Notes area

The Notes area uses the owner-authenticated vault routes.
The native interface uses English. Voice language is configured separately.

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
| Load task groups or search tasks | `GET /vault/tasks?state=open|all`, optionally with `q=TEXT`. The response includes task due dates/times, priority, source path/line/version and the backend's `today`. The response includes the effective task scope. Older lists inherit scope from the source folder or a Work heading in a root task file. |
| Complete or reopen a task | `PATCH /vault/tasks` with the exact source `path`, `line`, `text`, `version` and `done`. A stale version returns `409`; refresh before another write. |
| Edit task text, due date/time, priority or scope | `PUT /vault/tasks` with the exact source identity/version plus `newText` and optional fields. Sending `scope` as `personal` or `work` changes the checkbox line in place. Omitting scope preserves it. A scope change keeps the source note, line and task ID. |
| Create a task | `POST /vault/tasks` with `{text, scope: "personal"|"work", due?, time?, priority?: "normal"|"medium"|"high"}`. Omission preserves the existing normal-priority behavior. |
| Load the graph | `GET /knowledge/graph` returns the graph nodes and edges. |
| Search note graph nodes | `GET /knowledge/search?q=TEXT` returns matching graph `nodeId`s and snippets. Load the graph first so results can be resolved to note paths. |

The web and iOS Knowledge graph readers use `GET /notes/note?path=PATH`; the Memory API no longer addresses Vault note IDs. The Notes response includes the exact path, content, current SHA and GitHub URL, so Knowledge and Notes remain separate from Personal Memory.

The web Notes and Tasks views call these routes directly; their assistant tools (`vault_search`, `show_knowledge`, `vault_read`, `vault_write`, `vault_task_create`, `vault_task_complete` and `vault_task_edit`) are not screen endpoints and are not invoked by this area. `vault_delete` is confirmation-gated and is not a substitute for a screen delete route.

Empty folders use a `.gitkeep` marker that never counts as a note. An account-bound warm snapshot is not proof of fresh data or an offline write. See the [Vault routes](../../apps/backend/src/vault/index.ts) and [Notes client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Notes/JarvisNotesClient.swift).

## 10. Settings area

Native Settings uses the verified owner session and the shared settings routes.

| Screen action | Existing route and verified contract |
|---|---|
| Load or save General and Models settings | `GET /settings` returns `settings`, `options` and `credentials`; `PATCH /settings` accepts `{settings: partialSettings}` and returns the fresh response. Appearance includes display mode, accents, surface tints, shared finish and `card-glow` with optional `card-glow-color`. |
| Load models and deployments | `GET /models` returns the catalogue and deployment data. `POST /models/deployments` creates a deployment; `DELETE /models/deployments/:name` removes one. |
| Renew a credential | `POST /settings/credentials/:name/renew` is owner-only and supports `codex-login`; it returns `{credential}`. |
| Log meal | Owner POST /health/meals accepts idempotencyKey (UUID), occurredAt (ISO timestamp), energyKcal (>0–10,000) and optional proteinGrams (0–1,000). Retry the identical submission. The receipt confirms the key, energy, protein and Copenhagen mealDate. |
| Today’s nutrition budget | Owner GET /health/nutrition-budget returns the same Copenhagen-day figures used by Chat and Voice. |
| Edit training/nutrition targets | `GET` and `PATCH /health/training-targets` or `/health/nutrition-targets`. A patch is a top-level object of changed values; `null` clears a target. |
| Read Health upload credential state | `GET /api/health/upload-credential` returns state and optional expiry. Minting through `POST` requires an Entra owner token, not an owner-session token; it is separate from native HealthKit sync. |
| Toggle proactive work | `GET /proactive/settings` returns `paused` and a 64-character `revision` among its settings. `PATCH /proactive/settings` accepts `{paused, expectedRevision}`; the revision prevents stale writes. |
| List, view, edit or delete memory | `GET /memory?folder=General&limit=50&offset=N&query=TEXT` returns SQL Personal Memory only in `items`, with `count`, `limit`, `offset` and `hasMore`; numeric IDs identify one memory and `type` is `memory`. The iPhone client preserves raw `count`/computed `nextOffset`, filters legacy Vault rows separately and versions its Memory cache scope so old filtered-page cursors are discarded. `GET /memory/:id` reads one with source-linked history; `PATCH /memory/:id` accepts `{text}`; `DELETE /memory/:id` returns 204 after the committed forget. Vault notes use the Notes API and never appear here. |
| List and delete routines | `GET /routines` returns `{routines}`. The web panel deletes through `DELETE /recipes/:id`, which returns 204. |
| Read account and sign out | `GET /me` returns the validated owner display name. `DELETE /auth/session` revokes the current session; `DELETE /auth/sessions` revokes all sessions. The existing client removes the device's Keychain token only after the server confirms the revocation. |

### Shared Chat draft

The owner's everyday Chat has one text draft across iPhone and Windows, including before a transport session exists. Read `GET /conversation/draft` on opening Chat and refresh while visible. The initial result is `{"text":"","revision":0}`. Debounce typing and `PUT /conversation/draft` with `{"text":"draft text","expectedRevision":0}`. The response contains the authoritative text and revision. Preserve a local edit on 409 and use the returned draft to resolve the conflict. Empty text clears a draft. Attachments stay on the originating device until sent.

On explicit Send or steering, include the integer `draftRevision` with the normal message request. Acceptance consumes that revision in the message transaction. A concurrent edit survives. An unrelated Voice or Watch message omits the field. Read the current draft again after acceptance before saving text typed while sending.

### Shared Notes and Tasks preferences

The owner's `GET /notes/preferences` returns ordered `pinnedNotePaths` and `pinnedTaskIds`, `recentVisits` (up to 50 distinct paths, most recently opened first), `noteSort` and `taskSort`. Record a visit when a note opens. Task pin IDs use the source path and task version joined by `#`. The manual folder order remains at `/notes/folder-order`.

`PATCH /notes/preferences` returns the updated preferences. Each installation persists a UUID and a sequence starting at 1. Persist the batch before sending and replay it intact on uncertain delivery. A 409 and `expectedSequence` identify a gap. Reordering preserves pins added concurrently by another client.

```json
{"clientId":"b57bfe3a-9970-4194-ad39-9d0fac347aa8","sequence":1,"operations":[{"op":"pinNote","path":"Personal/Plan.md"},{"op":"noteSort","value":"title"}]}
```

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

Save only the changed fields with `PATCH /settings`. For example, selecting the Teal preset writes both the icon ID and its primary colour in one request. A custom accent edit writes only the relevant accent. Send `null` to clear an optional colour override.

```json
{"settings":{"appearance":{"app-icon":"teal","accent":"#14CBA5"}}}
```

Read the profile on launch and foreground entry. While active, revalidate periodically using the last ETag in `If-None-Match`. A 304 keeps the cached profile. After a successful save, revalidate to pick up concurrent edits. The iPhone uses the migration-only `initializeAppearance` field to seed previously local choices when missing.

See [Settings routes](../../apps/backend/src/core/settings.ts) and the [Proactive code](../../apps/backend/src/proactive).

## 11. Health dashboard

The dashboard calls `GET /health/capabilities` with `Accept: application/json;version=6`, then queries only advertised sources. The `daily.*` source names are unchanged. Native HealthKit sync posts to `/health/sync`; it is separate from the [Health upload credential and ingestion contract](../reference/daily/health-ingestion.md).

Opening Chat, Voice or Health in the foreground syncs the permitted Copenhagen-day active energy total for Nutrition. Workout kcal count only energy recorded during workouts. Opening Health or returning to it in the foreground also syncs the current Copenhagen day's permitted weight, body-fat and lean-mass readings. The iPhone skips unchanged readings within the app session and reloads the dashboard after upload. Pulling down runs the full Health sync, including the 30-day body trend.

| Dashboard block or action | Existing endpoint and source |
|---|---|
| Gym and Run rings; recent-session rows | `POST /health/query` with `source: "daily.health.workouts"` and the selected Copenhagen date range. |
| Steps ring | `POST /health/query` with `source: "daily.health.metrics"`, `metric: "step_count"` and the selected date range. Targets come from `GET /health/training-targets`. |
| Nutrition | Today reads calories eaten, allowance and calories left from `GET /health/nutrition-budget`. Period averages and macros use `daily.nutrition.days` from `POST /health/query`. The protein target comes from `GET /health/nutrition-targets`. |
| Sleep value and sleep-night detail | `POST /health/query` with `source: "daily.health.sleep"`; the selected night is queried again for its detail screen. |
| All history | Owner `GET /health/dashboard-history/:kind` returns monthly history for `training`, `steps`, `sleep` or `nutrition`. Training months retain workout count in **total** and add **activeKcal** and **measuredWorkouts** for energy coverage. For `body` it returns occupied date ranges per metric and year for the paged measurements query. |
| Open a workout | `POST /health/query` with `source: "daily.health.workout"` and the exact `workoutId`. Optional heart-rate samples use `source: "daily.health.heart-rate"` with that same ID. |
| Open meals | `POST /health/query` with `source: "daily.nutrition.meals"` and the selected date range. |
| Body trend catalogue and detail | `POST /health/query` with `source: "daily.health.metric-catalog"`, then `source: "daily.health.metrics"` with the selected metric name and date range. |
| Freshness status | `POST /health/query` with `source: "daily.sync"`. The authenticated `GET /now/events` stream can trigger a reload. |

See the [Health client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Health/JarvisHealthClient.swift) and [backend module](../../apps/backend/src/health).

## 12. Software Factory area

The iPhone reuses authenticated [Factory routes](../../apps/backend/src/factory/index.ts). Board, Needs Dan and Releases use one selected project and do not fan out across projects. Only the existing completion-policy control changes project settings.

| Screen action | Existing route and contract |
|---|---|
| Load active projects | `GET /factory/projects` returns project records with `id`, `name`, `repo`, `default_branch`, `default_agent`, `policy`, and other existing project fields. |
| Load one project's board | `GET /factory/board?project=ID` returns `{project: {id, repo}, fetchedAt, stale, columns}`. The six column IDs are `backlog`, `needs_dan`, `ready`, `in_progress`, `in_review`, and `done`. Cards contain an issue (`number`, `url`, `title`, `taskCode`, `labels`, `worker`, open/closed state, update/close times and `blockedBy` issue numbers), an optional PR (`number`, `url`, `draft`, checks `none|pending|passing|failing`), and an optional task (`id`, task state, agent, activity, attempt count, branch, start time and latest session end reason). The backend requires a project ID; load each project separately rather than inventing an all-project board. |
| Filter board rows | Board placement is server-owned. Agent and task-state filters may be applied to the returned card facts. The separate `GET /factory/tasks` accepts optional `projectId`, `agent` (`codex|copilot`), `state` (`Ready|Running|PauseRequested|Paused|NeedsAttention|Done|Cancelled`), `createdAfter`, `createdBefore`, and `search`, plus bounded `limit` and `offset`. |
| Refresh board live | Authenticated `GET /now/events` emits `board` with `{projectId, version}` when a project board changes. Refresh only the matching project's board. The backend accepts the existing owner-session bearer token for this stream and closes registered streams when that owner session is revoked. |
| Load task details | `GET /factory/tasks/:id?eventLimit=N&eventOffset=N` returns the task record, bounded `events` page and `usage` records. |
| Receive task timeline updates | Authenticated `GET /factory/tasks/:id/events` is an SSE stream. Send `Last-Event-ID` to resume; task events use `event: task`, the persisted event ID and the task event as JSON data. The initial `ready` event marks completion of replay. The existing owner-session bearer token is accepted. |
| Control a task | `POST /factory/tasks/:id/controls` accepts `{action}` for `steer`, `pause`, `resume`, `cancel`, or `recover`; steering also requires `message`, and an explicitly confirmed restart may include `confirm: true`. A `409` body with `confirmationRequired: true` and a reason requires explicit owner confirmation; only then repeat the same action/message with `confirm: true`. Other `409` responses are conflicts, not confirmation prompts. `POST /factory/tasks/:id/retry` is a distinct retry route for a failed start attempt without sandbox history. |
| Create a task | `POST /factory/tasks` accepts `{projectId, submissionId, title, request, agent?, modelOverride?, reasoningOverride?}` and returns the task plus linked issue number and URL. Keep the same generated UUID `submissionId` and exact payload when retrying an uncertain request; the backend deduplicates by that ID and payload fingerprint. Completion policy is a project setting, not a task-create field: the existing `PATCH /factory/projects/:id` accepts `{policy: "deliver_pr"|"complete_without_deployment"}` and is used by the web task-creation control to save the selected project's policy. |
| Load releases and release detail | `GET /factory/projects/:id/releases` returns the project, `releases`, linked `pullRequests`, `workflowRuns`, `deployments`, and nullable `graph`. `GET /factory/releases/:id` resolves a release to its project ID. Release detail is derived from these existing records; task IDs come from linked PR/run records. |
| Show recent commits | When `graph` is present, its flat `commits` array contains `{sha, message, author, committedAt, parents}` and `truncated` indicates incomplete history. There is no separate compact-commit endpoint or DTO. Show a compact list from these commit records; do not render the web-only branch graph. |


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

Usage requests `current_month` (UTC month to date) or `last_month` (the complete previous UTC month) for daily costs from `healthCostTotals`. The `all` period uses `monthlyCostTotals` for one bar per calendar month across the recorded history. The headline shows the report cutoff, including on an offline fallback. Calendar-month caches are scoped to the month of the request. Expired snapshots wait for refresh before display. Selecting a bar scopes the amount, breakdown, resources and Factory tasks to that interval. Detail rows can be truncated. Model costs use list-price estimates.

The pages call `GET /usage?period=`, `GET /status`, `GET /proactive/status`, `GET /proactive/items?state=open|all` and `GET`/`POST /proactive/runs` (POST returns 202). Inline edits write `guidance` and `brainInstructions` through `PATCH /proactive/settings` with `expectedRevision`; on 409 `settings_changed`, re-fetch and rebase the draft. `POST /proactive/items/:id/feedback` accepts `seen`, `dismiss`, `snooze`, `fewer` and `undo_fewer`; the last two change `fewerLikeThis` without dismissing the item. 401/403 require sign-in; a 404 on status means unavailable. **Add to tasks** uses the Notes task route.

## Calendar

Home and Calendar read the owner’s primary Google Calendar through `GET /calendar/events`. To create an appointment, `POST /calendar/events` with a stable 32-character lowercase hex ID, subject, start, end and allDay. All-day ends are exclusive. To edit or delete, send the event’s ETag in `If-Match` to `PATCH` or `DELETE /calendar/events/:id`. On conflict, refresh before editing again.

During CarPlay Voice, the open iPhone Chat follows incoming transcript updates through row resizing. CarPlay reads the shared note pins and recent visits through the iPhone. The phone imports previously local pins and caches the shared preferences offline. Missing summary metadata falls back to the note filename. CarPlay owns the button targets. The microphone uses the Appearance accent and shows a slash when muted. End uses a small outline handset. CarPlay-generated visuals stay in the shared Chat transcript until the owner expands them.
