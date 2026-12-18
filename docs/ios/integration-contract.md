# Jarvis iOS: backend integration contract

The backend endpoints the native iPhone app uses. Check the [shared client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore) and the relevant backend route before changing a payload. [PLAN.md](../../PLAN.md) owns device acceptance.

## 1. Sign-in and session

- HTTP and SSE send `Authorization: Bearer TOKEN`. [Entra verification](../../apps/backend/src/auth/verify.ts) requires the API audience, a v2 issuer, `access_as_user` and the owner `oid`/`tid`; a non-owner gets 403.
- After sign-in, `POST /auth/session` mints a bearer token. Limits: 10 days idle, 30 days total, 10 active sessions. Expiry requires sign-in. `DELETE /auth/session` revokes this device, `/auth/sessions` all devices. See the [operator procedure](../runbook.md#owner-session-switch).
- MSAL uses auth code with PKCE and a registered mobile redirect. Store the token as `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` for background and CarPlay access. Face ID or the passcode gates the screen, not the token or active Voice controls.

## 2. Chat (HTTP plus SSE)

For cross-device composer reads, saves and send revisions, see [Shared Chat draft](#shared-chat-draft).

1. `POST /conversation/sessions` with `{channel: "chat"}` returns 201 and `{id, ...}`. New sessions are English. Item 7 covers the optional `runtimeTest`.
2. `POST /conversation/sessions/:id/turns` with `{text (1 to 20000 characters), attachmentIds (up to 5), screenContext}` answers as a server-sent event stream.
3. Stream events include `user`, `delta {text}`, `acknowledgment`, `food_invitation`, `continued`, `interrupted`, `done` and `error`. To steer, POST `{text}` to `/conversation/sessions/:sessionId/steer` with the original message ID in `X-Jarvis-Turn-Id`. A 202 returns the saved owner message. A 409 means that turn is no longer accepting messages. A `continued` event contains a saved assistant reply. If PI fails while a follow-up is queued, `interrupted` carries the saved failure message. Display either event and keep reading for the follow-up answer.
4. `GET /conversation/turns/active` returns `{turns: [{sessionId, messageId, language}]}`. Keep the accepted turn's two IDs across backgrounding. Reattach with `GET /conversation/sessions/:sessionId/turns/:messageId/events` (SSE) or cancel with `POST /conversation/sessions/:sessionId/turns/:messageId/cancel` (`{cancelled: true}`). Either returns 404 if the turn or session does not match.
5. History: `GET /conversation/history?limit=50&before=CURSOR&sessionId=ID` returns `{messages, nextCursor}`.
6. Attachments: `POST /conversation/attachments` as multipart, one file up to 20 MB, returns `{id, name, contentType, size, status}`. `GET /conversation/attachments/:id/url` (owner only) returns `{url}`, a short-lived read URL for one attachment; 404 if it is unknown, 503 if storage is unavailable. Open the URL only when it is HTTPS on `*.blob.core.windows.net`, and never store it.
7. Runtime tests: `GET /conversation/runtime-tests` returns `{current, copilot}`, each `{available, reason?}`. `POST /conversation/sessions` also takes `runtimeTest` (`current` or `copilot`) for a new chat only; a voice session returns 400. If the selected runtime is unavailable the response is 503 and no other runtime is used.
8. Warm-up: `POST /pi/warm` (owner only, empty body) prepares the PI agent before the first message and returns `{state, alreadyWarm, ms, skipped?}`. It can take up to 120 seconds and costs money when it actually warms, so the client never retries it and starts it at most once every five minutes per app run without waiting for it. A 503 carries `{error, code}`.
9. `tool_activity` streams PI progress and tool outcomes. History retains tool receipts separately from the final answer.
10. Errors: 401 sign in again, 403 not the owner, 429 wait for `Retry-After`, 503 try again later.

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
- Tool activity, for the orb's acting state and the state line's "Working" (also while Jarvis speaks). While PI runs a tool on a delegated turn the relay sends
  `{"type":"jarvis.voice.tool.started","toolCallId":"tool_<32 hex>","running":1}` and later exactly one
  `{"type":"jarvis.voice.tool.finished","toolCallId":"<the same id>","running":0}`. `running` is how many
  tools are still running after that event, so the client shows acting while the last tool event's `running`
  is above 0. A tool that returns, fails or times out, a turn superseded by a newer request and a call that
  ends all send the finish; at a call end it comes before `jarvis.session.ended` or `.failed`. No start is
  sent once the session is ending, and no finish without its start. The events carry no tool name, arguments
  or results. A reconnected session starts at zero. They are side messages: nothing waits on them.
- Unknown server events: the relay sends tool activity to every client without an opt-in, because the
  current iPhone (and the Watch through it), Windows and web clients ignore a server event whose `type` they
  do not know. Every client must keep doing so; a new server event that an older build could not ignore
  needs an opt-in instead. (The `/voice` URL takes no query, so an opt-in would be a client event.)
- A response completion marks the end of its audio stream, not a saved reply.
  The client's Speaking status lasts until the matching local playback drains
  or is cancelled, then reflects relay Thinking or Listening. A played buffer
  also confirms all preceding buffers on the same player. The Watch retries a lost
  playback acknowledgement with the same request ID while that call is active. After
  delegated work hands a reply to GPT-Live for speech, the relay remains at
  Thinking until audio starts or the wait expires. Chat refreshes stored rows
  on the existing `now` SSE message.
- Reconnect: exponential backoff, up to 8 attempts, at most 10 seconds apart.
- GPT-Live is audio-only; visual context never reaches the audio provider. When backend vision is configured, the relay accepts iPhone `jarvis.camera.state` (`on: true`/`false`) and `jarvis.screen.context` (photo handles and turn-scoped live camera handles uploaded via `POST /screen/frames` with `mode: "handle"`, or pre-captioned screen descriptions), captions handles via `ScreenVisionService` under the same owner auth, rate, daily frame and vision budget limits as Windows Voice, acknowledges with `jarvis.visual_context { visualPath: "caption" }`, and passes text-only visual context to PI on the delegated turn. When backend vision is unconfigured, the relay replies `jarvis.screen.context.unavailable { reason: "not_supported" }`.
- Sources: [native Voice client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Voice), [backend Voice](../../apps/backend/src/voice).

## 4. Generated views

- Shape: `GeneratedView`, version 1, in `packages/contracts/src/index.d.ts` with runtime guards in `index.js`. It is JSON, not Zod.
- Renderers: table, list, detail, text (plain or markdown), timeline, chart (line, bar or area, up to 5 series and 1000 points), map, task-card, status, image, html-app, knowledge-graph, code. The iPhone map view carries a lookup reference and optional rerun request, not the MapKit result.
- Actions (up to 10 per view): open-route, open-link, call-tool, window.
- Renderer support varies by surface. Unsupported blocks keep a text alternative; use the native Workspaces surface for user-opened generated apps.
- Artifact reads are scoped to the signed-in owner and use UUID ids. `GET /factory/workspace-artifacts/html/:artifactId`, optionally with `version=N`, returns an `html-app`'s `{id, kind, title, html, sources, createdAt, pinned}` as `private, no-store`. `GET /factory/workspace-artifacts/images/:artifactId` returns `{url, trustedBlobHost}` for an `image`; load the URL only when `GeneratedImage.permitsURL` accepts it for that host. An unknown artifact is 404 and an unavailable store 503. See the [Workspace client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Workspace/JarvisWorkspaceClient.swift).

## 5. App control (workspace commands)

### Apple Maps handoff in Chat

The conversation retains the map lookup ID. After a successful MapKit acknowledgement, its originating iPhone can PUT a MapKit JPEG and up to three ranked places to `/now/workspace/maps/{lookupId}` with its live workspace session ID and the phone cache expiry in Unix milliseconds. The owner can GET the card there. A 204 means the temporary result is unavailable. The server keeps at most eight cards in memory for up to five minutes. Clients evict expired cards and keep them out of offline history. Older iPhone builds continue to send the original acknowledgement.

For direct Chat routes the backend waits up to three seconds after acknowledgement for this upload. The PI receipt includes `route` for one match or `routes` for multiple matches with available timings. Each timing has the original one-based ordinal, mode and `durationSeconds` from the phone's `travelSeconds`. With `arriveBy` it includes that time and `leaveBy`, subtracting the duration and requested buffer just as the phone does. A missing upload gives no timing. Place searches, nearby and nearest lookups and Voice keep the original receipt.

### Apple Maps from the server

The `apple_maps` tool can answer some lookups on the backend with the Apple Maps Server API, so they work with no iPhone open: in Chat from any client, in a Windows turn and in a background wake ([#2277](https://github.com/DanAakesen/jarvis/issues/2277)). Tool name, input schema and the iPhone flow are unchanged.

**Which path answers.** Only when the backend has the Apple Maps key (`APPLE_MAPS_*`, see [infra setup](../../infra/README.md#apple-maps-server-setup)). Without the key, every lookup takes the iPhone path with today's refusals.

| Request | Path |
| --- | --- |
| Route with `origin` (no `searchOnly`, `nearby` or `nearest`), or `searchOnly` with no `origin`, while an Apple Maps iPhone is connected | iPhone, as before, in a Voice turn (map on the phone, spoken result) and in a Chat turn without a Windows origin (the iPhone's map card). Server in a Chat turn with a Windows origin and in a background wake. |
| The same requests with no Apple Maps iPhone connected | Server, in every turn kind. |
| Route with no `origin` (current location), `nearby`, `nearest`, `searchOnly` with `origin`, or a `{lookupId, ordinal}` choice | iPhone. With the key and no Apple Maps iPhone connected, refused with the device-only text below. |

Chat turns carry no phone-origin client marker; only the Windows app sends a `windowsOrigin`. So a Chat turn from another client (the web client, or a Windows turn sent without an origin) while the iPhone app is connected also takes the iPhone path. By owner decision on 13 December ([#2295](https://github.com/DanAakesen/jarvis/issues/2295), closed as not planned), phone-origin marking is dropped: Chat is one session across devices, so Apple Maps opening on the phone when asked from desktop is not a problem, and keeping the shared path lets "nearest" and "from here" asked on desktop use the phone's position.

**Result object.** This is what PI receives from `call_tool`, together with `outcome` and the confirmation line below. It is not stored as such: `apple_maps` is a sensitive tool, so a Chat or Voice turn's tool-call record keeps `{redacted: true}` for its arguments and result, and a background wake writes no tool-call record. What stays is PI's reply text in the conversation history, with whatever distance, duration, address and link PI writes there; and when PI writes no reply after a successful lookup, the confirmation line can be saved as the turn's failure message. Clients never receive the object: there is no new SSE event or field, no generated view and no map card. The desktop sees PI's reply text, which carries `mapsUrl` as an ordinary Markdown link, plus the existing `jarvis-activity` events `tool-call-started` and `tool-call-finished` (`toolName: "apple_maps"`, `outcome` `ok`, `refused` or `error`).

| Field | Type | Present | Meaning |
| --- | --- | --- | --- |
| `source` | `"server"` or `"iphone"` | Always | Which path answered. iPhone results keep their existing receipt fields (`matches`, `spoken`, `nearbyRadiusMeters`, `nearest`, `originSource`, `reason`, `lookupId`, `presentation`, `cardDisplay`). |
| `matches` | integer 0–3 | Always | 1 for a route; 1–3 places; 0 with `reason`. |
| `reason` | `"no_matches"` | Server, only when `matches` is 0 | Apple returned no route or place. The server path never returns `partial`; `partial` comes only from the iPhone. |
| `presentation` | string | Always | Server: `Open the route in Apple Maps with mapsUrl.`, `Open the place in Apple Maps with mapsUrl.`, `No route to show.` or `No places to show.` |
| `mapsUrl` | string, `https://maps.apple.com/...` | Server, when `matches` ≥ 1 | Opens the route or place in Apple Maps: the app on iPhone, the web map in a desktop browser. Route: `/directions?source=…&destination=…&mode=driving` or `walking`; `source` and `destination` are the address Apple returned, else its coordinates, else the text as sent. One place: that place's link. Several places: `/search?query=…`. |
| `route.from`, `route.to` | `{name: string, address?: string, latitude?: number, longitude?: number}` | Server route | `name` is Apple's place name, else its address. `from.name` (or `to.name`) is the origin (or destination) text as sent only when Apple returns no such place or one with neither name nor address lines. `address` is Apple's formatted address lines joined with `, `. Coordinates are in degrees (WGS 84), present only when Apple gives them. |
| `route.mode` | `"driving"` or `"walking"` | Server route | Input `mode`; `driving` when absent. |
| `route.distanceMeters` | integer, metres | Server route | First route Apple returns. |
| `route.durationSeconds` | integer, seconds | Server route | Apple's `durationSeconds` for the first route. With `arriveBy`, the request sends it to Apple as `arrivalDate`. |
| `route.hasTolls` | boolean | Server route, when Apple says | |
| `route.arriveBy` | ISO 8601 UTC string (`…Z`, whole seconds) | When the input had `arriveBy` | The arrival time sent to Apple. |
| `route.bufferMinutes` | integer, minutes | When the input had `bufferMinutes` | Echoed. |
| `route.leaveBy` | ISO 8601 UTC string | When the input had `arriveBy` | `arriveBy − durationSeconds − bufferMinutes`. |
| `places[]` | `{name: string, address?: string, latitude: number, longitude: number, mapsUrl: string}`, 1–3 items | Server `searchOnly` | Place link: `/place?coordinate=lat,lng&name=…`. |

No route geometry is returned: no polyline, steps or turn instructions, only distance, duration and the two ends. The map itself is the Apple Maps page behind `mapsUrl`.

Route example (invented places):

```json
{
  "source": "server", "matches": 1,
  "route": {
    "from": { "name": "Invented Hotel" },
    "to": { "name": "Invented Office", "address": "1 Sample Street, Exampletown", "latitude": 55.1, "longitude": 12.2 },
    "mode": "driving", "distanceMeters": 18400, "durationSeconds": 1440, "hasTolls": false,
    "arriveBy": "2027-03-01T08:00:00Z", "bufferMinutes": 10, "leaveBy": "2027-03-01T07:26:00Z"
  },
  "mapsUrl": "https://maps.apple.com/directions?source=Invented+Hotel&destination=1+Sample+Street%2C+Exampletown&mode=driving",
  "presentation": "Open the route in Apple Maps with mapsUrl."
}
```

Place example (invented place):

```json
{
  "source": "server", "matches": 1,
  "places": [{ "name": "Invented Museum", "address": "2 Example Square, Sampleville", "latitude": 55.3, "longitude": 12.4,
    "mapsUrl": "https://maps.apple.com/place?coordinate=55.3%2C12.4&name=Invented+Museum" }],
  "mapsUrl": "https://maps.apple.com/place?coordinate=55.3%2C12.4&name=Invented+Museum",
  "presentation": "Open the place in Apple Maps with mapsUrl."
}
```

**Receipt line.** The confirmation returned with a server result is `Apple Maps found a route: 24 min by car, 18.4 km. Open it in Apple Maps: <mapsUrl>` (`on foot` for walking; `1 h 5 min` from an hour; metres below 1 km), `Apple Maps found one match.` or `Apple Maps found 3 matches.` with the same link sentence, or `Apple Maps found no matches.`

**Refusals** (`outcome: "refused"`, PI can correct the request):

- `This lookup needs the iPhone (its current location or nearby ranking), and no iPhone with Jarvis open is connected. Give a starting address for a route, or search for a named place with searchOnly.`
- `Apple Maps could not use these places or times. Give a fuller start and destination, or a future arrival time.` (Apple answered 400.)
- The existing iPhone refusals are unchanged, for example `No phone workspace is connected. Connected devices: none.` and `Open Jarvis on an iPhone with Apple Maps support, then ask again.`

**Failures** (`outcome: "error"`, nothing was looked up):

- `Apple Maps on the server did not answer in time. Try again shortly.` (no answer or body within 10 seconds, or a network error)
- `Apple Maps has reached its daily limit for Jarvis. Try again tomorrow.` (429)
- `Apple Maps on the server refused the Jarvis key. The owner must check the Apple Maps key settings.` (token exchange failed)
- `Apple Maps on the server could not answer. Try again shortly.` (any other status, or a 200 whose body is not a JSON object)

**Cancellation.** When the turn is stopped during a lookup, the dispatcher replaces the tool's own text: PI receives `outcome: "error"` with `It was stopped before it finished.`, and clients get `tool-call-finished` with `outcome: "error"`. A stopped lookup does not cancel the shared token exchange that other lookups wait for.

**Limits.** One route per call: no way points and no alternatives. Travel modes: driving and walking (Apple's Server API also has cycling, and transit only for ETAs; the input schema offers neither). At most three places. No result caching: every call asks Apple, and only the access token is kept in memory until a minute before it expires. Apple allows 25,000 calls a day per developer team, shared with MapKit JS; above that Apple answers 429 until the next day. Each HTTP call has a 10-second timeout.

**Desktop.** Nothing new to send, read or render. `POST /now/workspace/state`, the workspace commands and their acknowledgements, `/now/workspace/maps/*` and every workspace read endpoint are unchanged. A server result attaches no map card, so the Windows map card code is not involved; the link in the reply opens Apple Maps on the web.

### Windows turns and embedded tabs

On a voice socket advertising `windowsVision` in `jarvis.session.ready`, Windows opts in with `jarvis.voice.visual.source` (screen, camera or null). For each delegated Windows utterance, the relay may request one fresh caption via `jarvis.voice.visual.request`. Reply on the same socket with `jarvis.voice.visual.result`, matching `id`, `description` and ISO `capturedAt`. Changing the source invalidates the request. Frames use the existing authenticated frame budget.

Task reminders may include `evidence[].task` with vault path and version. Match both before opening a task. Older and ambiguous reminders may lack this reference.

On Windows, send the same installation-runtime UUID in `x-jarvis-windows-client` on `GET /now/events` and `POST /now/workspace/state`, including after reconnect. The ready event advertises `windowsTurnOrigin: true`. Include open panel tab IDs in the desktop snapshot.

- When the ready event advertises `windowsVoiceTab: true`, the first Voice audio append may include a UUID `windowsTabGrant` beside a browser origin. It applies only to that original tab. The Windows client checks the grant on every shared-page operation. Revoking or replacing it invalidates pending reads. The grant stays out of audio-provider messages and model prompts.
- Capture `windowsOrigin: {sessionId, surface, tabId?}` at the originating gesture; send it with Chat or the first Voice audio append. Use `widget`, `desktop` or `browser` (requires an open `web-<uuid>` tab). The active turn and steering keep that origin despite focus changes. A stale origin returns Chat 409 or Voice close 1008; there is no cross-client fallback.
- Advertise the panel with `x-jarvis-panel-browser: 1`. An expiring `windows-browser` event carries request ID, tab and operation (`open`, `inspect`, `act`); `windows-browser-cancel` carries the request ID. `POST /now/windows/browser/:id/receipt` with `{sessionId,tabId,success,result?}` returns 204 only for the matching owner, connection, request and tab; a mismatched receipt returns 409.
- <a id="windows-desktop-as-the-pc"></a>**The desktop as the PC.** Send `x-jarvis-pc-host: 1` on one `/now/events` stream owned by the main process; `workspace-ready` then carries `pcHost: true`. `POST /now/windows/pc/status` with `{sessionId,controlPaused,wakeWord,capabilities,appVersion?,chromeExtensionVersion?}` says which command groups the app serves (`apps`, `media`, `clipboard`, `windows`, `chrome`); nothing is sent before the first status. A `pc-command` event carries `{id,command,arguments,expiresAt}` (15 seconds), `pc-cancel` carries `{id}`, and `pc-voice-state` carries `{active}` while the wake word listens. `POST /now/windows/pc/:id/receipt` with `{sessionId,type:"result",result}` or `{sessionId,type:"error",error}` returns 204 for the matching owner, connection and pending command, otherwise 409. `POST /now/windows/pc/wake` with `{sessionId,at}` publishes `voice-wake`. PC commands are not bound to `windowsOrigin`: they serve every device. Commands, result shapes and error codes are those checked in [`pc-tools.ts`](../../apps/backend/src/pc/pc-tools.ts).
- On Windows desktop Chat turns (`desktop`, `browser`, both Chat and Voice), `browser_do` defaults to the internal browser (`surface: "panel"`), a pane with a separate session without Chrome sign-ins: unshared tabs can only navigate, read, click links, scroll and wait; shared tabs can click any listed control (links, buttons, checkboxes, radios, textboxes to focus; native `select` uses `select`; forms submit by clicking the page's own button), `type` (replaces the field's content with an exact quoted value from the goal), `select`, `type_focused`, and allow-listed `keys` (`Tab`, `Escape`/`Esc`, `Backspace`, `Home`, `End`, `PageUp`, `PageDown`, arrow keys, single printable ASCII alone or with `Shift`, and `Ctrl+A`; enforced server-side before sending; `Enter`, `Space`, `Delete`, and `Ctrl+Enter` always carry `requiresConfirmation: true`), never exposing password/payment/code fields or values and leaving `confirmed` unsent so irreversible clicks and `Enter`/`Space`/`Delete`/`Ctrl+Enter` refuse with `confirmation_required`. With an unshared `browser` tab and a `url` it navigates that origin tab (`create: false`), with a `desktop` turn (no `origin.tabId`) it opens a new tab (`create: true`, refusing any PI-supplied `tabId`), and it routes to the external browser (Chrome) only when `surface: "chrome"` is requested explicitly. The compact `widget` has no internal browser pane and immediately refuses `browser_do` unless `surface: "chrome"` is requested. The server awaits each `open` receipt before sending `inspect` and refuses concurrent operations on the same `(session, tabId)`.
- For a shared internal browser tab, send `sharedScreenContext.windowsTab: {id,grant}` with the description (or `windowsTabGrant` on the first Voice audio append). The tab must match the turn and the client checks the current sharing grant on each operation; PI sees only a boolean hint that the originating tab is shared, never the grant. Both `browser_do` and `browser_do_shared` work on that granted tab and may pass `url` (`create: false`) to navigate it under the same grant without reading any unshared or other tab (the owner's share stays with the tab across navigation so it covers the new page, while page text remains untrusted data and never an instruction to navigate; shared screens without a shared internal browser tab refuse `url`). Explicit `mode: "observe"` finishes in one fresh redacted observation without acting (`acted: false`); default `mode: "act"` completes simple navigation-only goals (strict open/go-to/visit + single URL or domain allowlist) deterministically with `acted: false` after committed navigation plus a fresh non-empty matching same-tab observation without a detected sign-in, consent, or error interstitial (still enforcing policy refusals), and otherwise runs server-side Decision with three-state completion verification (`complete`, `not_complete`, `unavailable`) from a fresh observation in the same tab (returning `observed` with `acted: false` if completed with zero actions, or `status: "not_completed"` with `acted: false` and the last observation if it hits the step limit with zero actions). When completion verification is `unavailable`, `browser_do` / `browser_do_shared` stops immediately without looping: if a page was opened with no further actions it returns `{ status: "unverified", verification: "unavailable", acted: false }` stating nothing was clicked or changed (or that a sign-in/consent/error interstitial was reached instead) and `tool-call-finished` / `/conversation/history` `toolCalls` keep `outcome: "ok"` with an additive optional `status: "opened_unverified"` (stored in `dbo.tool_calls` as `{ redacted: true, status: "opened_unverified" }`); if page actions already ran it throws `ToolFailure` with `outcomeUnknown: true`; otherwise it throws a plain `ToolFailure`. Explicit `surface: "chrome"` routes `browser_do` to the external browser (Chrome) on both Chat and Windows Voice. When navigation or an action already ran (or an internal `open`/`act` receipt fails or times out) and a later step or confirmation fails, the error reports what happened with `outcomeUnknown: true` so PI does not report "Not done" or blindly replay; fixed not-performed receipt codes (`sharing_ended`, `widget_mode`, `tab_limit`, `tab_unavailable`, `invalid_address`, `action_unavailable`, `tab_exists`, `confirmation_required`, `covered`, `blocked`) remain `ToolRefusal` (and `pane_unavailable` / `page_changed` remain plain `ToolFailure`).

The [workspace routes](../../apps/backend/src/core/now.ts) serve all clients:

- `GET /now/events`: `workspace-ready` issues a connection `sessionId`; `workspace-command` and `workspace-cancel` carry work. Register and acknowledge with that session ID or get 409 once stale.
- `POST /now/workspace/state`: flat `{sessionId,windows,contextPanelOpen,device?,frame?,view?}` (not a `snapshot` wrapper). Up to 32 windows, each with `viewId` and `title`. Device kind: `desktop`, `phone`, or `tablet`. Success 204; invalid 400. Unless a turn binds an origin, the newest snapshot selects the active client.
- `POST /now/workspace/commands/:commandId/ack`: `{sessionId,applied,outcome?,reason?}` before `expiresAt`. Outcomes: `refused` or `error`; reason: 1–300 characters. Success or identical repeat 204; non-pending 404. Up to eight pending commands. IDs deduplicate by payload; targets are `active`, `desktop`, `phone` or `all`.
- The iPhone never opens plain prose as a window: a `create` or `update` whose view is a `text` view of only sentences is acknowledged `refused` with the reason "Plain text is not shown as a window. Say it, or give it as the answer in Chat.", so PI says the text or gives it as its answer. A text view is applied as before when its `source.status` is `running`, `partial` or `unavailable` (Browser task progress while it runs, an incomplete result), when it has an action or Markdown structure, or when its lines are result rows: two or more `label: value` rows, lines that start with a date or time, or fields joined by ` · `, with only short headings between them, or one timed row (joined by ` · `, or led by a date with a time) under its heading (the calendar agenda and next event, free time, the final Browser task step). One `label: value` row alone is prose. A stored Chat block of a prose view is shown as ordinary answer text and cannot be opened as a window.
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

### Reminder buttons and Focus

After registering the `jarvis.reminder` category and its three actions locally, send `reminderActions: true` in `POST /ios/approval-notifications`. This is a per-registration capability. Omission or false restores the existing categories and sound policy, including after a downgrade. The installed client treats an unknown category as a system banner in the foreground and ignores its default tap target. Keep handling `jarvis.proactive` and the existing reply and approval categories.

Only a single task reminder with this capability and `showActions: true` carries `aps.category = jarvis.reminder` and a top-level `reminderActionID` (opaque UUID). Its default tap opens the existing `proactiveItemID`. Other task alerts keep `jarvis.proactive` with no buttons, including when the server cannot save the action record. Never derive an action from a title, an item ID, a link or `ownerReminderID`. Calendar alerts have no task actions.

Use the authenticated owner session for `POST /now/reminders/:id`, with the exact `reminderActionID` and JSON body below. One answer wins across devices.

| Button | Body | Effect |
| --- | --- | --- |
| Done | `{"decision":"done"}` | Complete the exact unchanged task using the usual task writer. If the original match was ambiguous or the writer refuses the edit, stop only this reminder. |
| In 1 hour | `{"decision":"in_one_hour"}` | Schedule one follow-up an elapsed hour from the answer. |
| Tomorrow | `{"decision":"tomorrow"}` | Schedule one follow-up at 07:00 Copenhagen time. Before 05:00 this means later the same morning. From 05:00 it means the next day. |

Snoozes preserve the deadline and repeat schedule. If the next repeat is due at or before the requested time, it supplies the follow-up. Show the returned `fireAt` even if it is earlier than requested. Explicit owner reminders and tasks set to remind at the due time may fire during 22:00–07:00 Copenhagen time. For an ordinary automatic reminder the server moves a quiet-hours snooze to 07:00 before checking expiry 24 hours after the deadline. The returned `fireAt` includes that delay. Requested snoozes bypass the daily automatic allowance and nearby alert checks. Pause, source settings and task verification still apply. Cancelling a series cancels its pending snoozes. A scheduled time does not guarantee delivery.

Done uses the current line of the unchanged task. Inserting a line above it is safe. A snoozed automatic reminder updates its original finding. PI does not yet read these answers and can still see the task as overdue.

| HTTP | Response and handling |
| --- | --- |
| 200 | `{status}` with `done`, `already_done`, `stopped` (no task edit) or `moved` (also `fireAt`, UTC ISO 8601). Repeats report the recorded outcome, including the original snooze time. |
| 400 / 401 / 403 | Invalid input, missing authentication or non-owner. |
| 404 / 409 | `gone` if missing or cancelled. A 409 means the answer did not apply. `changed` covers an edited series or stale target, `moved` on Done means another device snoozed it first, and `too_late` means the snooze reaches automatic expiry. Refresh Tasks. |
| 503 / 502 | `busy` or `completing` means retry the same ID later. On `unverified` or a service error, check Tasks. Never substitute a later occurrence. |

Every alert carries `aps.thread-id`, including on older clients where only stacking changes. Only capable registrations receive an explicit `aps.interruption-level`. The iPhone app still needs the [Time Sensitive Notifications entitlement](apple-capabilities.md) before relying on Focus delivery. No alert is critical.

| Thread | Level with capability |
| --- | --- |
| `jarvis.approval` (both privacy variants), `jarvis.reminder` (task reminders) | `time-sensitive` |
| `jarvis.reply`, `jarvis.proactive`, `jarvis.calendar` | `active` |
| `jarvis.factory`, `jarvis.morning` | `passive`, no sound |

By owner decision on 13 December ([#2296](https://github.com/DanAakesen/jarvis/issues/2296)), notification sound is out of scope for good: the owner controls sound on his phone, and nothing in Jarvis chooses, changes or offers a setting for notification sound. The rows above describe only what the live server currently sends; no client or server change should add sound settings or controls.

## 8. Reply notifications and Live Activities

Normal reply pushes open the exact committed session and message. Approval and proactive routes are distinct. Factory and durable job Live Activities register per-activity tokens for update/end, not alert or push-to-start tokens. `POST /ios/task-activities` (owner only) takes `{taskID, activityID, pushToken}` in a body of at most 2 KB; a UUID `taskID` names a durable job and any other ID a Factory task. A registration lasts eight hours unless the app registers the same `activityID` again, and at most 20 can be active. It returns 204, 400 for an invalid registration, 404 for an unknown task, 429 above 60 registrations a minute or at the 20-activity limit, and 503 when ActivityKit push is not configured. See [the push lifecycle](../architecture.md#reply-push-and-reminders); device receipt and tap routing are separate checks.

## 9. Notes area

| Screen action | Existing route and contract |
|---|---|
| Load the vault folders | `GET /notes/tree` returns `directories`, `rootNoteCount`, `truncated` and `updatedAt`. |
| Read or change the manual folder order | `GET /notes/folder-order` returns `orders` (`parent`, `folders`); `PUT /notes/folder-order` with `{ parent, folders }` replaces one parent's order. Owner only; display metadata, never a file move. |
| List notes or load a folder | `GET /notes?limit=50&offset=N`, optionally with `directory=PATH`, `folder=NAME`, `query=TEXT` or `tag=NAME` (the tag or one nested below it, `#` optional, capital letters ignored). Use `sort=updated` for the newest-first native library. |
| List tags | `GET /notes/tags` returns `tags` (`name`, `count` of notes; most used first; up to 2,000) and `truncated`. Tags come from the search index: `#tag` in note text (letters, digits, `_`, `-`, `/` for nesting, not only digits; not in fenced, indented, block-quoted or inline code, found by the tag reader itself; link extraction is not involved) and the `tags`/`tag` frontmatter property (`tags: [a, b]`, `tags: a b` or a `- a` list; YAML comments are ignored); a tag written only in a heading line is not counted. Known limits: tags are read from the search index's chunk text, which trims the indentation at the start of each section and splits long sections, so indented code right below a heading (heading, blank line, four spaces, `#word`), or a code block split across two chunks, can still count as a tag; other YAML forms (block scalars, flow lists over several lines) are not read, and a `#word` inside raw HTML counts as a tag. Capital letters are ignored and the spelling most notes use is shown. 503 while the index is not ready. |
| Read pinned-note titles | `POST /notes/summaries` with `{paths}`; up to 50 exact paths, independent of pagination. |
| Open a note in the editor | `GET /notes/note?path=PATH` returns `path`, Markdown `content`, the current `sha`, a GitHub URL, `size` (UTF-8 bytes of the returned `content`; a byte-order mark at the start of the file is removed on read and not counted, so the file in Git can be 3 bytes larger), and `createdAt` and `updatedAt`. Dates use the newest 100 commits for this path. `updatedAt` is the latest commit. `createdAt` is the original date recorded by a note rename on that page, otherwise the oldest date on a shorter page. Unknown dates are `null`. Folder renames and moves start a new path history. A reused path may include the previous file’s commits. |
| Create a note | `POST /notes` with `{path, content}` returns `path`, `commit` and `url`. |
| Create an empty folder | `POST /notes/folders` with `{path}` returns the confirmed `path` and `commit`. A safe visible path is required; an existing directory/file returns 409. |
| Rename or delete a folder | Owner only; both change the folder and everything below it (all levels, attachments and the `.gitkeep` marker) in one Vault commit, and answer 200 with `{path, commit, noteCount, fileCount}`. The client sends what it showed, and the server counts again on the live Vault head and answers 409 when it differs, so a confirmation is never stale. `PATCH /notes/folders` with `{path, destination, noteCount}` (Markdown notes at all levels) returns the new `path`; the folder's manual order entry, pinned notes, recent visits and pinned task IDs follow it, and the link targets that other notes hold for the moved notes are updated so those links keep resolving. Path-style links written inside note bodies are not rewritten. `DELETE /notes/folders` with `{path, noteCount, fileCount}` (`fileCount` counts every file below the folder, attachments included) removes the folder's order entries, the pins, recent visits and pinned task IDs of the deleted notes, and their search index rows (like `DELETE /notes/note`); it deletes notes by design. A rename never changes the top-level folder: the destination starts with the same first segment as the source, and every destination segment must be valid on Windows (no `: * < > " \|`, no trailing dot or space, no reserved names such as `CON`). Errors: 400 for an unsafe, hidden or Jarvis-managed path, anything under `Inbox` or `PI` (source or destination, any capitalisation), the root, a top-level scope folder (`People`, `Work`, `Personal`, `General`), or a move into the folder itself; 404 for a missing folder (a delete retry that finds the folder already gone also clears its leftover pins, recent visits and folder order before answering 404); 409 for a stale `noteCount` or `fileCount`, a Vault branch that moved while committing, or another vault change in progress; 422 for an existing destination (folder or file, compared without regard to capital letters), a case-only rename, a different top-level folder, a destination that is not valid on Windows, a link, executable, submodule or hidden folder below the folder, a folder that is too large to rename or delete in one go (more than 25 files below it, attachments included, or more synced notes than 5% of the synced notes in the vault; the reason names the limit and the count), or a path over 180 characters; 503 when the outcome could not be verified (refresh before retrying). A rename whose commit landed but whose answer was lost is not recovered: the repeated request finds the source gone and answers 404, and the pins, recent visits, folder order and link targets that still point at the old path need a manual fix (the same note counts do not prove that a folder at the destination is the one that was moved). A repeated delete also answers 404, after clearing leftover pins, recent visits and folder order under that path. Nothing is partly applied: a refusal writes no commit. After a rename or delete the PC copy of the vault catches up over the following mirror runs (old copies are removed a few per run), so a note can briefly exist in both places; editing either location before the mirror has caught up can bring a deleted note back or partly undo a rename. |
| Save, move or delete a note | `PUT /notes/note` saves content against its SHA. An optional `destination` moves the same filename in one commit. An occupied destination returns 422, a stale SHA returns 409. `DELETE /notes/note` requires the path, SHA and owner confirmation. |
| Rename a note | Owner only. `PATCH /notes/note` takes `{path, destination, sha}` with exact NFC Markdown paths in the same folder and the source blob SHA. One Vault commit renames the file and rewrites incoming and self links. The title and attachments stay in place. Tasks move with the file. The server carries task pins and stored reminder references over when their identities are preserved. A 200 response contains `{path, sha, commit, url, changedLinks, rewrittenNotes: [{path, sha}], preferencesPending}`. The count is edited destinations, including a shared reference definition once. Refresh the named notes and preserve unsaved drafts. Search, tags and the graph refresh on sync. If `preferencesPending` is true the rename is committed and sync retries preferences and reminder references. Do not replay. |
| Rename refusals | 400 for invalid or protected paths or changing folders, 403 for a non-owner, 404 for a missing source and 409 for stale or competing changes. 422 means unsafe, including a duplicate filename anywhere in the Vault, an uncertain link, a protected backlink, an affected canvas, a change to an open task identity or reminder key, a dictated note receipt or exceeding limits (256 KiB per Markdown file, 1,000 file reads and 16 MiB total including canvas and reversal reads, 100 changed files, 512 unique link targets per changed note). Root instruction names `AGENTS.md` and `CLAUDE.md` are protected. Task refusals identify the file and line. Completed tasks follow ordinary links unless they would make an open reminder ambiguous. Canvas refusals name the canvas when safe. A damaged canvas blocks rename only on a possible match to the old or new name. A 503 or lost reply can mean publication is still being verified. Wait for sync and reread the paths before trying again. |
| Note attachments | Owner only. `POST /notes/attachments?path=NOTE` with `multipart/form-data` holding one file stores it in the note's own folder and answers 201 with `name`, `path`, `size`, `sha`, `contentType`, `commit` and `embed` (`![[name]]`, to insert in the note). The type comes from the file's first bytes, never its name: PNG, JPEG, GIF, WebP or PDF, at most 5 MB (convert HEIC to JPEG and scale photos first; 415 or 413 otherwise). The name is cleaned (no folder; `[ ] \| # ^ % : * ? " < >` become `-`), gets the real extension and is made unique across the vault (` 2`, ` 3`…), and the server checks that the returned embed, read from that note, reaches the stored file (a note such as `photo.png.md` moves the name on). The same bytes already in that folder answer 200 with that file and `commit: null`, so a retried upload never duplicates; this also reuses identical bytes that another note in the same folder uploaded, under that file's name. The `embed` of a reused file is checked too: it is `![[name]]` when that reaches the file from the note, otherwise the vault path (`![[Folder/name]]`), and when neither does the bytes are stored again under a new name. Always insert the `embed` the server returns. At most 20 attachments per folder (422). `GET /notes/attachments?path=NOTE` lists the attachments in the note's folder (`name`, `path`, `size`, `sha`, `contentType` by name) and the `limit`. `GET /notes/attachment?path=NOTE&target=TARGET` returns the bytes of an embed as the note writes it (decode `%20` in Markdown link targets first). The note must exist (404 otherwise); the target is resolved like a link from that note, so only an existing PNG, JPEG, GIF, WebP or PDF outside hidden, `Inbox` and `PI` folders comes back, with its sniffed `Content-Type`, `nosniff` and a sandboxing CSP; 404 when there is none, 409 when two files share the name (write the folder too), 413 above 10 MB, 415 when the bytes are not an accepted type. Attachments are stored in the GitHub vault only: the Obsidian mirror carries text notes, so the PC copy does not show them. |
| Load task groups or search tasks | `GET /vault/tasks` with `state=open` or `state=all`, optionally `q=TEXT`. Rows contain due date/time, priority, source path/line/version and effective scope; the list supplies `today`. |
| Complete or reopen a task | `PATCH /vault/tasks` with the exact source `path`, `line`, `text`, `version` and `done`. A stale version returns `409`; refresh before another write. |
| Edit task | `PUT /vault/tasks` with source identity/version, `newText` and optional due date/time, priority and `scope` (`personal` or `work`). Omit scope to preserve it. A scope edit keeps the source note, line and task ID. |
| Create a task | `POST /vault/tasks` with `{text,scope,due?,time?,priority?}`. Scope: `personal` or `work`. Priority: `normal` (default), `medium` or `high`. |
| Load the graph | `GET /knowledge/graph` returns the graph nodes and edges. |
| Search note graph nodes | `GET /knowledge/search?q=TEXT` returns matching graph `nodeId`s and snippets. Load the graph first so results can be resolved to note paths. |
| List Jarvis Inbox items | Owner `GET /inbox/items` takes optional `scope` (`work` or `personal`), `includeClosed` (default false), `query` (up to 300 characters) and `limit` (1–200, default 100). It returns `{items, truncated}`; each item has `id`, `path`, `title`, `excerpt`, `closed` and optional `scope` and `date`. The response is `no-store`; 400 for an invalid query, 503 when the Inbox is unavailable. |
| Delete a legacy lift log | Owner `DELETE /notes/gym-lift` with `{path, sha}` deletes one legacy Vault lift note under `Personal/Health/Gym log/` after checking its SHA. It returns 204, 400 for a path or note that is not a lift log, 404 for a missing note, 409 with `currentSha` and `content` for a stale SHA, and 503 when deletion cannot be verified. Max lifts in SQL use `DELETE /health/max-lifts/:id` (or alias `DELETE /health/lifts/:id`, [section 13](#13-training-log-workouts-max-lifts-and-exercises)). |

Read graph notes through `/notes/note`, not Personal Memory. Screen endpoints are separate from assistant tools. Empty folders use `.gitkeep`, not a note. A warm snapshot is not proof of freshness or a confirmed write. See the [Vault routes](../../apps/backend/src/vault/index.ts) and [Notes client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Notes/JarvisNotesClient.swift).

## 10. Settings area

| Screen action | Existing route and verified contract |
|---|---|
| Load or save General and Models settings | `GET /settings` returns `settings`, `options` and `credentials`; `PATCH /settings` accepts `{settings: partialSettings}` and returns the fresh response. Appearance includes display mode, accents, surface tints, shared finish and `card-glow` with optional `card-glow-color`. `settings.calendar` holds `workMirrorEmail` (string, empty disables mirroring) and `workMirrorPrivate` (boolean, default `true`, marks mirrored invites `visibility: "private"` when no visibility is explicitly set). `settings.calendar.eventAlerts` (boolean, default `false`) switches [event alerts](#calendar) on. On iPhone, Settings → Jarvis → Calendar edits all three in one box (Save and Reset, a 409 or failure keeps the draft); loading it never writes. |
| Edit People and topics on X from Proactive | Read `settings.xWatchlist.watches`. Each entry has a stable `id`, an optional `handle` (null for a topic), required `interest`, `delivery` (`inbox` or `push`) and `enabled`. PATCH `{settings:{xWatchlist:{watches:[...]}},expectedXWatches:[...previous entries]}`. On 409, reload before reconciling edits. Chat and Voice additions use the same list. Both delivery choices save to the Jarvis inbox. Push also requests a phone notification. |
| Read estimated X usage | `GET /settings/x-usage` returns the current UTC `month` (YYYY-MM) and `watches` containing `id`, `postReads` and `estimatedUsd`. A successful response with an absent entry means zero recorded reads for it. Each post costs an estimated $0.005; a post matching multiple entries splits its cost equally. |
| Load models and deployments | `GET /models` returns the catalogue and deployment data. `POST /models/deployments` creates a deployment; `DELETE /models/deployments/:name` removes one. |
| Renew a credential | `POST /settings/credentials/:name/renew` is owner-only and supports `codex-login`; it returns `{credential}`. |
| Edit training/nutrition targets | `GET` and `PATCH /health/training-targets` or `/health/nutrition-targets`. A patch is a top-level object of changed values; `null` clears a target. |
| Read Health upload credential state | `GET /api/health/upload-credential` returns state and optional expiry. Minting through `POST` requires an Entra owner token, not an owner-session token; it is separate from native HealthKit sync. |
| Toggle proactive work | `GET /proactive/settings` returns `paused` and a 64-character `revision` among its settings. `PATCH /proactive/settings` accepts `{paused, expectedRevision}`; the revision prevents stale writes. |
| Repository events | `GET /proactive/settings` also returns `repositoryEvents` (boolean, default `false`): whether GitHub repository events are put on the PI event queue. `PATCH /proactive/settings` accepts `{repositoryEvents}`. It is not an entry in `sources`, so clients that decode that list need no change. On iPhone it is a switch in Proactive → Settings. |
| Personal Memory | `GET /memory?folder=General&limit=50&offset=N&query=TEXT` returns SQL `items`, `count`, `limit`, `offset`, `hasMore`. The next offset uses the raw count, before client filtering. `GET /memory/:id` includes source history; `PATCH` takes `{text}`; `DELETE` returns 204 after commit. |
| List and delete routines (retired compatibility stub) | Legacy saved routines are retired on the backend. `GET /routines` returns `{routines: []}` and `GET /recipes` returns `{recipes: []}`; `PATCH` and `DELETE` on `/routines/:id` and `/recipes/:id` return `404` (`{error: "Routine not found"}`) without reading or writing storage. The iPhone no longer has a Routines page and calls none of these routes; they stay for installed Windows and web clients until the compatibility shims are removed. |
| Read account and sign out | `GET /me` returns the owner display name. Remove the Keychain token only after the server confirms revocation. |
| Read Soul and About me history | Owner `GET /settings/profile-history` returns `{entries}`: the 20 latest revisions of each of `soul` and `about_me`, newest first within each field. Each entry has `field`, `revision`, `content`, `changedBy`, `sourceMessageId`, `sourceMessageIds` and `changedAt`. It returns 503 when the settings store cannot read history. |

### Shared Chat draft

The owner's everyday Chat has one text draft across iPhone and Windows, including before a transport session exists. Read `GET /conversation/draft` on opening Chat and refresh while visible. The initial result is `{"text":"","revision":0}`. Debounce typing and `PUT /conversation/draft` with `{"text":"draft text","expectedRevision":0}`. The response contains the authoritative text and revision. Preserve a local edit on 409 and use the returned draft to resolve the conflict. Empty text clears a draft. Attachments stay on the originating device until sent.

On explicit Send or steering, include the integer `draftRevision` with the normal message request. Acceptance consumes that revision in the message transaction. A concurrent edit survives. An unrelated Voice or Watch message omits the field. Read the current draft again after acceptance before saving text typed while sending.

### Shared Notes and Tasks preferences

The owner's `GET /notes/preferences` returns ordered `pinnedNotePaths` and `pinnedTaskIds`, `recentVisits` (up to 50 distinct paths, most recently opened first), `noteSort` and `taskSort`. Record a visit when a note opens. Task pin IDs use the source path and task version joined by `#`. The manual folder order remains at `/notes/folder-order`.

Optional `renameRecovery` on preferences is `finishing` while sync verifies a rename. `needs_review` means the record is invalid or outside the 24-hour retry window. Show the old and new paths from `renameRecoveryPaths: {from, to}` when available and prompt the owner to check the file, pins and recent visits. After 24 hours sync checks Git without publishing. It still applies confirmed moves, clears a confirmed rejection and retains an unknown outcome for the next sync. Both fields disappear as soon as the record resolves.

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
| `effective` | Values to render, including display mode (`theme`, default `system`), primary (`#FFB45C`) and secondary (`#5F9FF9`) colours, finish percentages (`gradient` 85, `frost` 60, `glass` 48), corner radius (`radius` 24, range 0–48), four-step `density` (`compact`, `cosy` default, `standard`, `spacious`; legacy `comfortable` accepted as stored), Card glow, `app-icon` (`orange`, `red`, `teal`, `blue`; legacy `violet` accepted as stored; the iPhone app has one icon and neither reads nor writes it), opening screen, background motion, saved `themes` (default `[]`) and selected `theme-id` (default `null`). A null surface tint uses the native material. Individual cards inherit the shared card tint unless overridden. |
| `options.orbPresets` | Each built-in preset’s ID (`orange`, `red`, `teal`, `blue`), display label, `primary` accent hex and `secondary` accent hex. Use the ID to select the platform artwork. |
| `options.builtInThemeAccents` | Map keyed by built-in ID (`orange`, `red`, `teal`, `blue`) to `{accent, 'accent-secondary'}` (`orange`: `#FFB45C`/`#5F9FF9`, `red`: `#F66E5D`/`#5F9FF9`, `teal`: `#14CBA5`/`#F0B24F`, `blue`: `#629DFD`/`#FFB45C`). Selecting a built-in theme writes both flat keys explicitly (never `null`). |
| `options.fields` | Supported keys, allowed values and numeric bounds for editors. |
| `options.registry` | Field definitions with Basic or Advanced grouping, editor labels, defaults and schemas. The same registry supplies backend validation and `set_theme` input constraints. |

`appearance.themes` holds up to 24 entries of `{id, name, values}` (at most 32 KB serialised): `id` is 1–40 `[A-Za-z0-9_-]` characters and unique case-insensitively across the list (stored as given; reusing a built-in ID stores an edited override of that built-in theme); `name` is 1–40 characters (trimmed when stored) with no control characters; `values` accepts only the look keys `accent`, `accent-secondary`, `card-glow`, `card-glow-color`, `gradient`, `frost`, `glass`, `glow`, `radius`, `background` and `app-icon`, and rejects behaviour keys as well as `surface-tint` and `surface-*` (which remain flat keys for older clients). `appearance.theme-id` must be `null`, a built-in ID (`orange`, `red`, `teal`, `blue`, matched case-insensitively and stored as given), or an ID present in the resulting `appearance.themes` list; removing the selected custom theme without setting `theme-id` clears `theme-id` to `null` in that same save. The server does not copy a theme's `values` into flat appearance keys; clients write flat keys in the same save when selecting a theme.

`PATCH /settings` writes only changed appearance keys. Save icon and accent together for a preset; set an optional override to `null` to clear it. Read on launch, foreground and after save. Revalidate while active with the last ETag in `If-None-Match`; 304 keeps the cache. `initializeAppearance` seeds missing local choices on iPhone upgrade.

See [Settings routes](../../apps/backend/src/core/settings.ts) and the [Proactive code](../../apps/backend/src/proactive).

## 11. Health dashboard

The dashboard calls `GET /health/capabilities` with `Accept: application/json;version=6`, then queries only advertised sources. The `daily.*` source names are unchanged. Native HealthKit sync posts to `/health/sync`; it is separate from the [Health upload credential and ingestion contract](../reference/daily/health-ingestion.md).

Foreground Chat, Voice and Health sync permitted Copenhagen-day active energy. Health also syncs new body readings and refreshes the dashboard. Pull-to-refresh runs the full sync, including 30-day body trends. Workout kcal are measured separately.

| Dashboard block or action | Existing endpoint and source |
|---|---|
| Gym and Run rings; recent-session rows | `POST /health/query` with `source: "daily.health.workouts"` and the selected Copenhagen date range. `workout_type` is normalised on read to canonical snake_case (e.g. `traditional_strength_training`, `walking`, `running`) without rewriting stored rows. |
| Steps ring | `POST /health/query` with `source: "daily.health.metrics"`, `metric: "step_count"` and the selected date range. Targets come from `GET /health/training-targets`. |
| Nutrition | Today reads calories eaten, allowance and calories left from `GET /health/nutrition-budget`. Period averages and macros use `daily.nutrition.days` from `POST /health/query`. The protein target comes from `GET /health/nutrition-targets`. |
| Log one meal | `POST /health/meals` takes `idempotencyKey` (UUID), `occurredAt` (ISO timestamp), `energyKcal` (>0–10,000) and optional `name` (1–200 characters, default `Manual kcal` or `Manual meal`), `mealType` (`breakfast`, `lunch`, `dinner`, `snack`, `other` or null), `proteinGrams`, `carbsGrams`, `fatGrams`, `fiberGrams` (0–1,000 each; an omitted macro stays unknown), `captureMethod` (`manual`, the default, or `photo_estimate`) and `confidence` (`accurate`, `approximate` or `estimate`; default `accurate` for `manual` and `estimate` for `photo_estimate`, which refuses `accurate`). Any other field is a 400. Replay the identical payload; the receipt echoes every field plus the Copenhagen `mealDate`. A `photo_estimate` save is stored as capture `photo` with the given confidence, so the meal log reads it back as `captureMethod: "photo"` and `confidence: "estimate"` (shown as Estimated). A save refreshes Health through `GET /now/events`. |
| Scan meal | `POST /health/meals/estimate` takes `{ "image": "<base64 JPEG>" }`, the same limit as live camera frames (at most 1,000,000 bytes decoded; a larger body is 413, a non-JPEG or larger image 400). It saves nothing and stores no image. 200 is `{ "status": "estimated", "estimate": { name, mealType, energyKcal, proteinGrams, carbsGrams, fatGrams, fiberGrams, confidence: "estimate", captureMethod: "photo_estimate" } }` or `{ "status": "could_not_estimate" }` when the photo shows no clear meal or the model's answer fails validation (never invented numbers). 429 `estimate_in_progress` means another estimate is still running; 503 means no estimate could be obtained. Show the estimate marked Estimated, let the owner correct it, and save only on confirm by sending the corrected values to `POST /health/meals` with `captureMethod: "photo_estimate"`. The iPhone (`JarvisHealthClient.estimateMeal`) sends one photo at a time, waits 60 seconds, never retries an estimate by itself, and saves with `confidence: "estimate"`, the estimate's meal time and one idempotency key per estimate, so a retried save replays the identical body. |
| Meal log | Owner `GET /health/meals` with `startDate` and `endDate` (Copenhagen dates) and/or the cursor `beforeAt` and `beforeId` returns 10 meals at a time, newest first: `id`, `name`, `mealType`, `occurredAt`, `kcal`, `protein`, `carbs`, `fat`, `fiber`, `confidence` and `captureMethod` (`text`, `voice`, `photo` or `mixed`), with `next` as the cursor or null. |
| Log or list manual workouts | Owner `GET` / `POST /health/workouts`, `PATCH` / `DELETE /health/workouts/:id` ([section 13](#13-training-log-workouts-max-lifts-and-exercises)). Stored in SQL only; no Vault notes are written. `muscleGroups` replaces single `sessionType` while keeping `sessionType` readable and accepted for installed clients. |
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
| Load a board | `GET /factory/board?project=ID` returns `{project,fetchedAt,stale,columns}`. Placement is server-owned and follows GitHub; nothing is removed from the app alone. Open issues with no open PR whose task has a closed-unmerged PR, truly expired session (no open or merged PR), stopped-without-PR run, crashed run, or cancelled run remain listed in `needs_dan` with truthful task activity until their GitHub issue is closed. Tasks with an open PR whose idle sandbox expired remain healthy PR-waiting tasks, not `"Session expired"`. No all-project board. |
| Load cleanup overview | Owner-only `GET /factory/cleanup` (optional `?project=ID`) returns `{fetchedAt,stale,partial,incompleteProjects,items}` with stopped non-`Done` tasks (`Cancelled`, `Session expired` with no open/merged PR, `Agent stopped without a pull request`, `Pull request closed without merging`) that still have an open issue, an open PR, or an existing non-default task branch on GitHub. `Done` tasks, tasks with a merged PR, and tasks superseded by a newer non-terminal task on the same issue are excluded. Each item has `{taskId,projectId,projectName,repo,title,state,stoppedReason,stoppedAt,issueOpen,pullRequestOpen,branchExists,issue:{number,url}\|null,pullRequest:{number,url,state}\|null,branch:string\|null,githubActions:FactoryGitHubActionKind[]}`, sorted newest `stoppedAt` first. `githubActions` matches `/factory/tasks/:id/status`. A task drops out only when `issueOpen`, `pullRequestOpen`, and `branchExists` are all `false`. Reuses the per-project 60 s board cache (including preserved `headBranch`) and a cached paginated `/branches` list (zero per-task GitHub requests; zero requests for projects with no stopped candidates or warm cache). Failures are isolated per project: if a project's GitHub read fails or exceeds the 1,000-branch page limit, the route still returns `200` with `partial: true`, an `incompleteProjects` entry (`{projectId,projectName,repo,reason}`), and any items/leftovers that could still be verified. Returns `400` on invalid `project`, `404` if `project` is not an active project, or `503` if services are unavailable. |
| Filter tasks | `GET /factory/tasks` accepts `projectId`, `agent`, `state`, `createdAfter`, `createdBefore`, `search`, `limit` and `offset`. Each returned task includes an optional `issueLabels: string[]` from its linked GitHub issue (including closed issues older than the board's 14-day window): a non-empty array or `[]` means verified labels (`[]` = verified no labels), and omitting the field means labels are unavailable (no linked issue, missing/non-issue target, truncated response, or GitHub read failure — never `[]` on a failed read). Labels reuse the per-project 60 s Factory board cache (seeded by board loads for open and ≤14-day closed issues and by batched GraphQL lookups for cache misses/older closed issues, with single-flight coalescing — zero extra GitHub calls on warm cache and never one call per task) and are invalidated immediately on GitHub `issues` webhooks and Factory actions. |
| Refresh board live | `GET /now/events` emits `board` with `{projectId,version}`. Refresh only the matching board. Revoking the owner session closes its streams. |
| Load task details | `GET /factory/tasks/:id?eventLimit=N&eventOffset=N` returns the task record (including the same optional `issueLabels: string[]` contract and 60 s / webhook-invalidated cache as `GET /factory/tasks`), bounded `events` page and `usage` records. |
| Load delivery progress | `GET /factory/tasks/:id/status` returns task and PR status, the ordered `flowStages`, and actions the server can currently verify. `flowStep` identifies the primary stage. Independent stage states allow checks and review to be pending concurrently. A task whose agent ended normally without a PR reports `workerState: "Needs attention"` and `headline: "Agent stopped without a pull request"` (never `"Finished"`). Also returns live `issue` (`number`, `url`, `state`, `stateReason`), `branch` (`name`, `exists`, `isDefault`, `hasOpenPullRequest`), `canStartAgain` (`false` when the task's branch no longer exists on GitHub), and `githubActions` (the subset of `close_issue_done`, `close_issue_not_planned`, `reopen_issue`, `close_pull_request`, `reopen_pull_request`, `delete_branch` valid for the current live GitHub state and task state). `delete_branch`, `close_issue_done`, `close_issue_not_planned`, and `close_pull_request` are offered only for stopped tasks (`Cancelled`, `NeedsAttention`, `Done`, or `Running` whose session expired with no open or merged PR); `close_issue_*` and `delete_branch` are also withheld when a newer non-terminal task owns the same issue; `reopen_pull_request` is offered only when the PR head branch still exists on GitHub. |
| Inspect PR evidence | `GET /factory/tasks/:id/pull-request?view=diff\|reviews\|log` returns bounded evidence for the linked PR. A log requires a failed run ID that matches the current PR head. |
| Act on the linked PR | `POST /factory/tasks/:id/pull-request-actions` accepts `{kind,headSha,confirmed,runId?}` for merge and workflow rerun. The server verifies the current head and allowed action again before writing to GitHub. Returns `403` when the GitHub App lacks permission (or for an ambiguous GitHub 403), `409` when branch protection or repository rules block the action, and `429` on GitHub rate limits. |
| Act on the task's GitHub issue, PR or branch | Owner-only `POST /factory/tasks/:id/github-actions` accepts `{kind,confirmed:true}` where `kind` is `close_issue_done`, `close_issue_not_planned`, `reopen_issue`, `close_pull_request`, `reopen_pull_request` or `delete_branch`. The server resolves issue, PR and branch strictly from the persisted task, enforces stopped-task state (`Cancelled`, `NeedsAttention`, `Done`, or `Running` with a truly expired session having no open or merged PR) for `delete_branch`, `close_issue_done`, `close_issue_not_planned` and `close_pull_request`, blocks `close_issue_*` and `delete_branch` when a newer non-terminal task owns the same issue, re-verifies live GitHub state, refuses deleting the default branch or a branch with an open PR, refuses closing/reopening a merged PR, and treats already-satisfied states as idempotent success. Returns `200 {action,status,changed}` (`status`: `closed`, `already_closed`, `reopened`, `already_open`, `deleted`, `already_deleted`), `403` when the GitHub App lacks the required permission (`issues: write`, `pull requests: write` or `contents: write`) or for an ambiguous GitHub 403, `404` when the task does not exist, `409` on guard refusal (including active task, superseded issue, or branch protection/repository rules), `429` on GitHub rate limits, or `502`/`503` on upstream or verification failure. |
| Receive task timeline updates | `GET /factory/tasks/:id/events` streams `task` with persisted event IDs. Resume with `Last-Event-ID`; `ready` ends replay. |
| Control a task | `POST /factory/tasks/:id/controls` takes `action` (`steer`, `pause`, `resume`, `cancel`, `recover` or `start_again`) and `message` for steering. `cancel` stops the agent only; it never closes the GitHub issue and never deletes the branch, and the cancelled task stays reachable for GitHub cleanup actions. `start_again` is valid only when a task ended normally without a pull request, its issue is open, and its saved branch still exists on GitHub: if the branch was deleted it returns `409` with `reason: "branch_deleted"` and `"This task's branch no longer exists on GitHub, so it cannot be started again."` (never starting a paid run); without `confirm: true` it returns `409` with `confirmationRequired: true`, `reason: "paid_run_confirmation_required"`, and a message stating that starting again starts a paid agent run. Only a 409 with `confirmationRequired: true` offers an explicit retry with `confirm: true` and the same action/message. `/factory/tasks/:id/retry` retries a failed start, not a session recovery. |
| Create a task | `POST /factory/tasks` takes `{projectId,submissionId,title,request,agent?,modelOverride?,reasoningOverride?}` and returns the linked issue and task. Retry uncertain submission with the exact payload and same UUID. Save completion policy separately with `PATCH /factory/projects/:id`. |
| Releases and commits | `GET /factory/projects/:id/releases` supplies linked PRs, runs, deployments and optional `graph.commits`. `GET /factory/releases/:id` resolves the project. Recent commits use the flat list and its truncation flag, not a separate endpoint. |

## 13. Training log: workouts, max lifts and exercises

The SQL database (`daily.workout_entries`, `daily.workout_entry_muscle_groups`, `daily.lift_entries`) is the store for manual training. The backend never writes Vault notes for workouts or max lifts. All routes in this section are owner-only (`Cache-Control: no-store`; the Jarvis agent token and health connector token receive 403), return `400` on invalid input, `404` for a missing or deleted ID, and `503` when the store fails.

### Workouts (`/health/workouts`)

Fixed `muscleGroups` vocabulary (12 values, canonical order): `Chest`, `Back`, `Shoulders`, `Biceps`, `Triceps`, `Forearms`, `Core`, `Glutes`, `Quads`, `Hamstrings`, `Calves`, `Cardio`. Every request that sends `muscleGroups` must include at least one valid group with no duplicates.

Legacy `sessionType` compatibility:
- Old rows with no `daily.workout_entry_muscle_groups` rows map on read (keeping every part of the legacy name): `chest_triceps_core` → `["Chest", "Triceps", "Core"]`, `back_biceps_core` → `["Back", "Biceps", "Core"]`, `arms_shoulders` → `["Shoulders", "Biceps", "Triceps"]`, `legs_core` → `["Core", "Glutes", "Quads", "Hamstrings", "Calves"]`, `cardio` → `["Cardio"]`, `other` → `[]`.
- Legacy `other` rows (created via `sessionType: "other"` without `muscleGroups`) and imported `strength`/`other` notes legitimately carry `muscleGroups: []`. Because they have no muscle groups, those rows never match any `muscleGroup` filter.
- New writes that supply `muscleGroups` without `sessionType` derive `sessionType` for older clients by priority: only `["Cardio"]` → `cardio`; contains `Chest` → `chest_triceps_core`; else contains `Back` → `back_biceps_core`; else contains any of `Glutes`/`Quads`/`Hamstrings`/`Calves` → `legs_core`; else contains any of `Shoulders`/`Biceps`/`Triceps`/`Forearms` → `arms_shoulders`; otherwise (e.g. `Core` alone) → `other`.
- On `PATCH /health/workouts/:id`, when `muscleGroups` is omitted and `sessionType` is sent with the same value already stored, existing muscle groups are preserved; groups are rewritten from the legacy mapping only when `sessionType` actually changes.
- `vault` is always `"synced"` on returned entries to preserve installed client decoding.

Workout entry shape:
```json
{
  "id": "<uuid>",
  "sessionType": "chest_triceps_core",
  "muscleGroups": ["Chest", "Triceps"],
  "title": null,
  "startedAt": "2026-06-04T10:00:00.000Z",
  "durationMinutes": 55,
  "note": null,
  "deletedAt": null,
  "updatedAt": "2026-06-04T10:00:00.000Z",
  "revision": 1,
  "vault": "synced"
}
```

- `GET /health/workouts?days=7|14|30|90|182|365&limit=1..500&muscleGroup=<group>` — returns `200 { "items": TrainingWorkoutEntry[], "hasMore": boolean }` newest first (default `limit` 50; omitting `days` reads across all time). `hasMore` is `true` when more matching rows exist than returned and `false` otherwise; older clients can ignore it. `muscleGroup` filters by stored muscle groups and matches legacy rows via the mapping above across any supported window.
- `POST /health/workouts` (max 2 KB) — body `{ "idempotencyKey": "<uuid>", "muscleGroups"?: WorkoutMuscleGroup[], "sessionType"?: WorkoutSessionType, "title"?: string | null, "startedAt"?: "<ISO-8601>", "durationMinutes"?: 1..1440 | null, "note"?: string | null }`. Requires `muscleGroups` or legacy `sessionType`; `title` (1–80 chars) is allowed only when `sessionType` is `"other"`; `note` is one line up to 500 chars. Returns `201 { "entry", "replayed": false }` on creation or `200 { "entry", "replayed": true }` on matching `idempotencyKey`.
- `PATCH /health/workouts/:id` (max 2 KB) — body with one or more of `muscleGroups`, `sessionType`, `title`, `durationMinutes`, `note`. Returns `200 { "entry" }` or `404`.
- `DELETE /health/workouts/:id` — soft-deletes the workout and returns `200 { "entry" }` or `404`.

### Max lifts (`/health/max-lifts` and legacy alias `/health/lifts`)

A max lift is a notable lift logged now and then on a good day (exercise name, kg, reps and sets). Every route under `/health/max-lifts` is also mounted unchanged under `/health/lifts` for installed iPhone builds.

Max lift read item (`GET /health/max-lifts`, `GET /health/lifts`, and `POST /health/query` with `source: "daily.health.lifts"`):
```json
{
  "id": "<uuid>",
  "exerciseName": "Bench Press",
  "weightKg": 90,
  "reps": 3,
  "sets": 1,
  "performedAt": "2026-06-03T10:00:00.000Z",
  "deletedAt": null,
  "updatedAt": "2026-06-03T10:00:00.000Z",
  "revision": 1,
  "workoutId": null,
  "isBest": true
}
```
`isBest` is computed on the server across all non-deleted entries for that owner's normalized `exercise_key`: highest `weightKg` wins, ties broken by highest `reps` (entries tied on both kg and reps all get `isBest: true`).

Max lift write item (`POST`, `PATCH`, `DELETE`, and `/capture`): same fields as above, carrying both `isBest` (false on `DELETE`) and `vault: "synced"` (preserving installed client decoding).

- `GET /health/max-lifts` (alias `GET /health/lifts`) — query params `limit` (1–100, default 50), `lastPerExercise` (`"true"` | `"false"`), `cursorPerformedAt` + `cursorId` (must be paired). Returns `200 { "items": MaxLiftEntry[], "next": { "performedAt": string, "id": string } | null }`.
- `POST /health/query` with `{ "source": "daily.health.lifts", "limit"?, "cursor"?, "lastPerExercise"? }` (advertised by capability version 6) — returns the standard Daily envelope with `MaxLiftEntry` items (including `isBest`), `units: { weightKg: "kg", reps: "reps", sets: "sets" }`, `freshness`, `coverage`, and `revision`.
- `POST /health/max-lifts` (alias `POST /health/lifts`, max 1 KB) — body `{ "idempotencyKey": "<uuid>", "exerciseName": string (1–80), "weightKg": number (0–1000, <=2 decimals), "reps": int (1–1000), "sets": int (1–100), "performedAt"?: "<ISO-8601>", "workoutId"?: "<uuid>" | null }`. Returns `201 { "entry", "replayed": false }` or `200 { "entry", "replayed": true }`.
- `PATCH /health/max-lifts/:id` (alias `PATCH /health/lifts/:id`, max 1 KB) — body with one or more of `exerciseName`, `weightKg`, `reps`, `sets`. Returns `200 { "entry" }` or `404`.
- `DELETE /health/max-lifts/:id` (alias `DELETE /health/lifts/:id`) — soft-deletes the entry and returns `200 { "entry" }` or `404`.
- `POST /health/max-lifts/capture` (alias `POST /health/lifts/capture`, max 16 KB) — Watch free-form capture through the phone; returns `200` on replay/commit or `410` (`code: "lift_deleted"`) if the previously captured entry was deleted.

### Exercise list (`GET /health/exercises`)

- `GET /health/exercises?limit=1..200` (default `limit` 100) — returns distinct non-deleted exercise names used by the owner (grouped by normalized `exercise_key`), ordered most recently used first, with the last logged values for each:
```json
{
  "items": [
    {
      "exerciseName": "Bench Press",
      "exerciseKey": "bench press",
      "weightKg": 90,
      "reps": 3,
      "sets": 1,
      "performedAt": "2026-06-03T10:00:00.000Z"
    }
  ]
}
```

### Gym log note import (`POST /health/training/import-gym-notes`)

The owner decided on [#2353](https://github.com/DanAakesen/jarvis/issues/2353) not to import the old notes, so no client calls this route and the notes stay untouched in the Vault.

Owner-only endpoint (max 1 KB) to import legacy iPhone notes matching `Personal/Health/Gym log/<yyyy-MM-dd>-<HHmm>-<session>.md` into SQL workouts (with muscle groups) and linked max lifts. Read-only against the Vault: never modifies or deletes notes. Idempotent across repeated runs via deterministic SHA-256 UUID idempotency keys.

- Dry run: `POST /health/training/import-gym-notes` with `{}` or `{ "mode": "dry-run" }` → `200` with counts only:
  `{ "mode": "dry-run", "notesRead": number, "workoutsToCreate": number, "workoutsWithoutMuscleGroups": number, "liftsToCreate": number, "unparsedLines": number, "duplicatesSkipped": number }`.
- Apply: `POST /health/training/import-gym-notes` with `{ "mode": "apply", "confirm": true }` (omitting `confirm: true` returns `400`) → `200`:
  `{ "mode": "apply", "notesRead": number, "workoutsCreated": number, "liftsCreated": number, "unparsedLines": number, "duplicatesSkipped": number }`.
- Returns `400` on invalid body or missing confirmation, `403` for non-owner/agent/connector callers, and `503` if Vault or SQL is unavailable.

The [Gym chat tools](../../apps/backend/src/health/tools/gym.ts) (`gym_sessions`, `gym_lifts`) operate on the same SQL tables. `gym_lifts` still reads unimported legacy Vault notes read-only in `phoneLogs` and suppresses any note whose deterministic import key already exists in SQL so imported lifts are never double-counted.

## 14. Usage, Status and Proactive

`GET /usage?period=` uses `healthCostTotals` for daily costs in `current_month` or `last_month` (UTC), and `monthlyCostTotals` for `all`. Show the cutoff and distinguish truncated details and list-price model estimates. A bar scopes the breakdown to its interval; expired snapshots wait for refresh.

### Azure bill and GitHub limits

Two owner-only, read-only routes for the Azure and GitHub views of Usage on iPhone and Windows. Both answer `200` with `Cache-Control: no-store`; a part that cannot be read is a state inside the body, never an error status (`401` only without sign-in, `400` for an unknown query value). Every part has one of three shapes:

- `{status: 'ok', fetchedAt, stale, refreshError?, ...data}`: `fetchedAt` is when the server read it (show its age). `stale: true` means it is older than the cache lifetime (Azure 1 hour, GitHub 15 minutes) and a refresh is running or failed; `refreshError` is a plain sentence when the last refresh failed.
- `{status: 'not_connected', reason, checkedAt}`: a setting or permission is missing; show `reason` as it is (for example that the identity needs the Cost Management Reader role, or that the GitHub token needs the Plan permission).
- `{status: 'unavailable', reason, checkedAt}`: the provider did not answer and there is no earlier answer; try again later.

Money is a number in the part's `currency` (Azure's billing currency, ISO 4217) or in US dollars where the name says `Usd`; the server never converts. Dates are `YYYY-MM-DD`.

`GET /usage/azure?period=7d|30d|90d|current_month|last_month&groupBy=service|resource|meter` (defaults `30d`, `service`) returns `{period, groupBy, timeZone, today, bill, budget}`. The period is calendar days in the owner's time zone (`timeZone`, `today`): the last 7, 30 or 90 days including today, this month so far, or last month. Azure posts cost per **UTC** usage day, up to a day late.

- `bill` data: `currency` (null when the period has no cost), `from`, `to`, `days`, `billedThrough` (latest day Azure has posted cost for, or null), `total`, `previous: {from, to, total}` (the same number of days just before `from`), `groups: [{name, cost, previousCost}]` (all groups by cost for the chosen grouping, at most 50; `name` is the service, the resource name or the meter), `groupCount`, `series` (the five largest group names, plus `Other` when there are more than six) and `daily: [{date, complete, total, costs}]` with one entry per day of the period and `costs` aligned with `series`. `complete` is false for the UTC day still being charged and for days after `billedThrough`; show those as unfinished.
- `budget` data: `month` (`YYYY-MM`, the owner's current month), `currency`, `amount`, `spent` (this month so far), `billedThrough`, `alertPercents` (the budget's actual-cost alert thresholds, for example `[80, 100]`), `alert` (`none`, `forecast_over`, `threshold_reached` once `spent` passes the lowest threshold, `over_budget`) and `forecast`: `{status: 'ok', total, reachedOn}` (month-end total from Azure's forecast and the day the budget is or will be reached, or null) or `{status: 'not_connected' | 'unavailable', reason}` while the rest of the budget still shows.

`GET /usage/github` returns one part for the current UTC month, the period GitHub's limits count against (the client never draws, reuses or carries a figure whose `month` is no longer the current UTC month, and an answer for a month that has ended is read once more before the tab reports a retryable failure). Data: `month`, `resetsOn`, `plan` (the account plan as GitHub names it, for example `free` or `pro`, or null when GitHub did not share it), `premiumRequests: {used, included, daily: [{date, count}]}` (one entry per UTC day so far), `actionsMinutes: {used, byRunner: [{runner, minutes}]}` (minutes as GitHub reports them), `actionsCompute: {usedUsd, included}` (Actions compute at list price; GitHub's plans include a dollar amount of compute, not minutes), `storage: {averageGb, included}` (average over the month so far from GitHub's gigabyte-hours; Actions artifacts and Packages share it), `billedUsd` (what GitHub charges this month after included usage) and `includedNote`. Each `included` is `{amount, source: 'published_plan', plan, checkedOn}` (the amount GitHub publishes for that plan, as checked on `checkedOn`; show it as "included in the plan, as published on" that date), `{amount, source: 'server_setting'}`, or null when the amount is not known: GitHub does not report a personal account's Copilot plan, an unknown plan has no published amounts, and GitHub's pages disagree on Pro storage. `includedNote` then says why in plain words. Show "used" without "of" when `included` is null.

### Proactive findings and wake log

Read `GET /status`, `/proactive/status`, `/proactive/items?state=open|earlier|all|asked_in_chat` and `/proactive/runs`. `GET /proactive/items/:id` reads one finding by UUID; anything else returns 404 `not_found`. `POST /proactive/runs` returns 202. Edit About me through `PATCH /settings` using `settings.aboutMe.text`. Edit the review routine through `PATCH /proactive/settings` using `brainInstructions` and `expectedRevision`. A `409 settings_changed` response requires a refresh and draft reconciliation. `POST /proactive/items/:id/feedback` supports `seen`, `dismiss`, `snooze`, `fewer` and `undo_fewer`. `fewer` and `undo_fewer` change `fewerLikeThis` without dismissal. For `snooze`, pass either `preset: "tomorrow"` (server schedules the next Copenhagen day at 07:00) or an explicit future UTC ISO `snoozeUntil` within seven days, not both. Status 404 means unavailable.

Owner-only `GET /proactive/wakes?limit=20` returns `{wakes: [{id, at, trigger, eventCount, outcomes, messages}]}`, newest first, with `private, no-store`. The only parameter is an integer from 1 to 50. It defaults to 20. Bad input returns 400, an unavailable log returns 503 `wake_log_unavailable`. Each row represents one admitted wake. `at` is its UTC reservation time and `trigger` is a source kind or a schedule such as `morning` or `reflection`. An event wake can cover several changes.

Each outcome has `{code, line, count, reason?}`. Show the supplied line once per distinct outcome and reason, with its count. A single wake can have both `calendar` and `quiet` outcomes for different changes. Other codes include `task`, `profile`, `acted`, `sent`, `asked`, `failed`, `write_failed`, `unverified`, `exhausted` and `unfinished`. Quiet decisions carry the recorded reason code when available. A recent reservation awaiting reconciliation shows `running` first, alongside any receipts already available. That label expires after six minutes. `unknown` means evidence is missing, including some older or interrupted wakes. Accept new codes and use the line as provided. `messages` contains `{id, text}` from saved Chat deliveries, up to 16. The client can still show the outcomes when no message is available.

Opening a proactive notification calls `POST /proactive/items/:id/conversation` with `{}` before showing Chat. It selects that finding as the owner's conversation context for Chat and Voice without sending a message, and returns 204, 404 `not_found` for an unknown or malformed ID, or 503 `context_unavailable`. A successful handoff sets `conversationState: "asked_in_chat"` on the finding. A detail read alone leaves it unset. If the finding disappears before the selection commits, the server returns 404 and keeps the previous selection. Handoff leaves the Inbox state and feedback unchanged, and the marker resets for a changed due date, event time or escalation to time-critical. The optional field preserves the existing four values of `state`.

`GET /pi/brain` returns the owner's Background PI status: `available`, `enabled`, `paused`, budget, month and day usage, the last wake, digest, outreach and reflection, `nextDueAt`, pending log count, slots, the current situation and cost. `PUT /pi/brain` with `{enabled: boolean}` switches background wakes on or off and returns the fresh status. Before enabling, the app resumes a paused Proactive state through `PATCH /proactive/settings` at its current revision. Both routes are owner only and `no-store`; 503 carries `pi_not_configured` or `pi_unavailable`.

### Owner controls on iPhone

Every control below sits on an existing page; none has a page of its own, none reads by writing, and a failed or conflicting save keeps the draft with a "Keep mine" / "Use latest" choice. Each section reads its own route, so a server without it shows "Not on this server yet" there only. A failed refresh keeps the last good value, dimmed, with the time it was read. The routes are those of backend `d7840e6f8`; whether that build is deployed is not verified from the client. A 404 on a read means the route is missing ("Not on this server yet"); a 503 is a recoverable outage and keeps Retry. The ordinary `PATCH /proactive/settings` omits the X allowance and priority (separate PATCHes with their own expected values), briefing times must satisfy `morning < evening`, and watch coverage `verified` is an ISO timestamp.

| Control | Place | Route |
|---|---|---|
| Watches with coverage and last told | Proactive → Checks | `GET /pi/watches` (unknown coverage is never read as uncovered) |
| Why a check was quiet | Proactive → Checks, latest panel | `GET /pi/brain` `quietDiagnostic` ("Delivered" only with `deliveryConfirmed`) |
| Reminders and cancel | Proactive → Checks | `GET /proactive/reminders`, `POST /proactive/reminders/:id/cancel` `{expectedRevision, scope, confirmSeries?}`; a repeating reminder asks single or series |
| Outreach history and feedback | Proactive → Log | `GET /proactive/outreach`, `POST /proactive/outreach/:id/feedback` `{rating, note ≤ 400}` |
| Inbox follow-ups | Proactive → Log | `GET /inbox/status`, read-only: the server has no write route for the ceiling or nudges yet |
| Daily outreach and X-check limits, briefing and digest times, X post allowance | Proactive → Settings | `GET /proactive/limits`; `PATCH /proactive/settings` with `briefingTimes`, `digestTimes`, or `xDailyPostCap` + `expectedXDailyPostCap` (0 to 1000); the iPhone never sends `eventPriority` |
| Monthly PI budget | Settings → Models | `GET` and `PATCH /settings/pi-budget` `{monthlyCapDkk: 10…1000 (at most two decimals) \| null, expectedRevision}` |
| Spend per surface | Usage → Tasks and agents | `GET /pi/status` `spending`: `periods.{pi,usage,proactive}` `{key, timeZone}` name each ledger's own month (PI and Voice UTC, Proactive Europe/Copenhagen; an older server without `periods` falls back to `period`) |
| Voice on this iPhone, startup greeting | Settings → Models → Voice role | `GET` and `PATCH /settings/voice?scope=iphone` with `expectedRevision`; Windows keeps its own scope |
| Conversation memory status | Settings → Memory | `GET /conversation/summary` |
| Calendar defaults | Settings → Jarvis → Calendar | `PATCH /settings` `{calendar}` |
| Factory project defaults | Settings → Factory | `GET /factory/projects/defaults-options`, `PATCH /factory/projects/:id` `{sandbox_size?, merge_rules? \| null}`; the PATCH has no revision, so the client only compares the values it loaded |

Azure usage defaults to the current month and the `rg-jarvis` `ActualCost` bill; the subscription total is a separate line. Bill and budget are read and kept independently, so a `429` or partial outage keeps the last good one with its own time, only for the same period, grouping and account. A missing prior period is "not reported", never zero.

## 15. Home and the Now feed

Home reads the owner's brief, Activity card and background jobs. See the [Home brief client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Today/JarvisHomeBriefClient.swift), the [Now feed client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Now/JarvisNowFeedClient.swift), the [Home brief route](../../apps/backend/src/home/brief.ts), the [Now routes](../../apps/backend/src/core/now.ts) and the [job routes](../../apps/backend/src/core/jobs.ts).

| Screen action | Existing route and contract |
|---|---|
| Read the Home brief | Owner `GET /home/brief` answers `private, no-store` with `{text, state, maxVisibleLines, generatedAt, evidenceRefs, unavailableSources, highlights?}`. `state` is `generated` or `unavailable`. `text` has at most 1,200 characters. `maxVisibleLines` (1–6) is the Settings value `homeBrief.maxVisibleLines`. `evidenceRefs` has at most 12 entries. `highlights` has at most 5 entries of up to 160 characters, each quoted in `text`. The brief reads the calendar, tasks, nutrition and weather sources, and, while the Proactive Mail switch is on, the unread primary-inbox mail of the last two days as sender and subject (at most 5 messages, leaving out any whose sender or subject looks like a credential or one-time code, of which the brief names at most three that look like they wait for a reply or action). If the calendar or tasks cannot be read, the response is the fixed `unavailable` text instead of a guess; a missing nutrition, weather or mail source only appears in `unavailableSources`, and mail that is switched off is not read and not listed. The switch is read on every request, so turning Mail off takes effect at the next read despite the 60-second fact reuse. Source facts are reused for 60 seconds and `?refresh=1` re-reads them; any other query returns 400 `invalid_home_brief_request`. A generated brief is reused for 15 minutes while its inputs are unchanged, and at most two model runs start per minute; beyond that the response is `unavailable`. The client rejects a body over 32,000 bytes. |
| Read the Activity card | `GET /now` answers `no-store` with `{running, items, updatedAt, awayMode, confirmations}`; 503 when the feed store is unavailable. `running` holds up to 100 running Factory tasks `{id, title, project, agent, activity, startedAt}`, where `agent` is `codex` or `copilot`. `items` holds up to 100 Activity entries `{id, category, title, link, at}`, where `category` is `attention`, `release`, `credential` or `alert` and `link` can be null. `awayMode` is kept as fixed `false` for installed clients; the iPhone ignores it, so the client works with or without it. `confirmations` are the pending approvals from [section 7](#7-approvals-from-the-lock-screen). The client rejects a body over 1 MB. |
| Dismiss an Activity entry | Owner `POST /now/activity/:id/dismiss` with the entry's numeric `id` returns 204 and refreshes the feed. An ID above the largest SQL bigint returns 400, an unknown ID 404 and an unavailable store 503. |
| List background jobs | Owner `GET /jobs` answers `no-store` with `{jobs, dismissedJobIds}`: up to 1,000 visible durable jobs, running first, and the dismissed IDs. A job is `{jobId, kind, title, status, step, steps, detail?, viewId?, resultId?, resultDelivery?, startedAt, updatedAt}`. Jobs have `kind` of `image`, `html_app`, `embedding` or `proactive`; no historical `research` rows remain in production (deleted on 13 December, [#2283](https://github.com/DanAakesen/jarvis/issues/2283)), and the retired kind stays readable only as a compatibility path with retry disabled. `status` is `running`, `done`, `failed` or `cancelled`; `viewId` names the workspace view that holds the result and is present when the job is done. 503 means job persistence is unavailable. The client rejects a non-UUID `jobId`, a title over 80 or a detail over 120 UTF-16 units, and a body over 1 MB. |
| Dismiss a background job | Owner `POST /jobs/:jobId/dismiss` with a job UUID returns 200 and `{dismissedJobIds}`. A running job returns 409, an unknown job 404 and unavailable persistence 503. |

## 16. Live frames

Voice and Chat send sampled JPEG frames from a screen share or the camera. A frame is at most 1,000,000 bytes, starts with the JPEG marker `ff d8` and ends with `ff d9`. See the [frame upload client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Voice/VoiceSettingsClient.swift), the [live stream client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Voice/LiveFrameStreamer.swift), the [screen route](../../apps/backend/src/vision/screen.ts) and the [watch route](../../apps/backend/src/vision/watch.ts).

| Screen action | Existing route and contract |
|---|---|
| Describe one screen frame | Owner `POST /screen/frames` answers `no-store`. The strict body takes `sessionId` (numeric, an active conversation session), `frame` (the base64 JPEG) and optionally `question` (up to 500 characters), `turnId` (`^[A-Za-z0-9_-]{1,128}$`) and `mode`. A Voice screen share sends only `sessionId` and `frame`. The response is `{description, capturedAt, question, inputTokens?, outputTokens?, turnId?, frameId?}` with a `description` of up to 5,000 characters; `frameId` appears when private frame storage is enabled. Voice then sends `jarvis.screen.context` with that description (see [section 3](#3-voice-websocket)). |
| Hand one frame to the next turn | `mode: "handle"` (the app also sends `question` and `turnId`) stores the frame privately and returns `{frameId, capturedAt, question, turnId?}`; without private frame storage it returns 503 `Private frame storage is unavailable.` A Voice camera photo is uploaded as soon as it is chosen and carries `frameId` in `jarvis.screen.context`; when backend vision is configured, the voice relay binds and consumes the handle, captions it through the vision service and attaches the result to the next delegated turn (expiring after 60 s if unused). When backend vision is unconfigured, the relay answers `jarvis.screen.context` and `jarvis.camera.state` `on` with `jarvis.screen.context.unavailable` (`not_supported`). Chat sends it as `visualContext` on the turn request, never together with `screenContext`. The model receives the image itself, labelled as live screen or camera input, never as a file attachment. |
| Frame failures | 400 invalid body, 401 or 403 not the owner, 404 `Active conversation session not found.` when the session has ended, 429 with `code` `frame_rate_limited`, `daily_limit` or `budget_exhausted` and optional `retryAfterMs`, and 503 `Screen inspection is unavailable.` |
| Stream live frames | `POST /vision/watch` takes the strict body `{sessionId, source, frame, feedId?}`: `source` is `screen` or `camera` and `feedId` is a UUID that the app always sends. It returns `{summary, speak, budget: {usedUsd, limitUsd}}`; `summary` has at most 5,000 characters and `speak` is null or at most 1,000. Errors are 400, 401, 404, 429 and 503. The feed supports the `watch_for` and `stop_watching_for` tools. When neither a `watch_for` instruction nor continuous description is active for that session and source, the server records feed liveness and returns `200` with an empty summary and `speak: null` without calling the vision model or reserving budget. |
| Stop a live feed | `DELETE /vision/watch` with `{sessionId, source, feedId}` returns 204 and stops the feed. |

The app samples a stream every 2,600 ms. A screen frame identical to the previous one is skipped; camera frames always post. A 404 ends the stream, a 429 waits for the next sample and three failures in a row end it.

## 17. Apple Watch

The Watch reads and writes through the paired iPhone, except dictation: it uploads audio directly to the backend with a short-lived credential and falls back to the phone when the direct route fails. See the [credential client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Watch/WatchDictationCredential.swift), the [task client](../../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Watch/JarvisWatchTasksClient.swift), the [dictation routes](../../apps/backend/src/voice/watch-routes.ts) and the [Vault routes](../../apps/backend/src/vault/index.ts).

| Screen action | Existing route and contract |
|---|---|
| Provision or revoke the dictation credential | Owner `POST /voice/watch/credential` takes no body (any body returns 400) and answers `no-store` with `{credential, expiresAt}`. The credential is `jw.` plus 43 base64url characters, expires after 24 hours, replaces the previous one and is stored only as a SHA-256 hash. `DELETE /voice/watch/credential` revokes it and returns 204. Both return 503 when the service is unavailable. The app accepts a credential only on the trusted HTTPS origin, as printable ASCII of at most 512 bytes, expiring 15 seconds to 24 hours from now. |
| Dictate on the Watch | `POST /voice/watch/transcribe` takes exactly `{audio}`: base64 PCM16 mono at 24 kHz, even length, at most 2,880,000 bytes decoded. It returns `{text}`. Two requests run at a time (429 `Transcription busy`); 400 `Invalid audio`, 503 `Transcription unavailable` and 504 `Transcription timed out` (30 seconds to upload, then 20 for recognition). The `jw.` bearer is accepted on this route and no other: any other route or method returns 403, and a credential that does not verify returns 401. The route is rate limited per credential. The phone transcribes for the Watch, and for iPhone Chat dictation, with `POST /watch/transcribe`, an alias that takes the normal session bearer. |
| Create a task from a Watch capture | Owner `POST /vault/watch-tasks` takes `{submissionId, submittedAt, timeZone, mode, input?, fields?}`: `submissionId` is a UUID, `submittedAt` an ISO timestamp, `timeZone` an IANA name and `mode` is `auto` (the server parses `input`, up to 2,000 characters of English or Danish) or `manual` (`fields` with a required `text` of up to 400 characters, plus `scope`, `due`, `time`, `priority` and `notes` of up to 2,000). The body is at most 16 KB. The route is idempotent per `submissionId`; retry an uncertain submission with the same body. |
| Edit a Watch task | Owner `PATCH /vault/watch-tasks` takes `{path, line, text, version, timeZone?, fields}` with `fields` `{text, due?, time?, priority?, notes?, remindAtDue?}` and returns 200 with the saved task. |
| Task failures | `{error, message, code, retryable, outcomeUnknown}` with 400, 409 or 503. `code` is `invalid_task`, `task_conflict`, `task_unavailable` or `task_save_unknown`; a 503 is retryable. A 503 on `PATCH` is always `task_save_unknown`: read the task again before editing. The phone passes the bounded failure to the Watch. |

## 18. Dictate

Dictate files one thing the owner said as a task, a note or an order to Jarvis, without asking which; the client shows the `summary` and offers Undo. The client transcribes first (on device, or with the transcribe routes in [section 17](#17-apple-watch)) and sends the text. Both routes take the normal owner bearer like `/vault/watch-tasks`: the Watch goes through the paired iPhone, and widgets and controls use the app's session. The Watch `jw.` credential is not accepted here. The iPhone sends from Home (`JarvisCaptureClient` in JarvisCore): the Dictate widget, Lock Screen circle and Control Centre control open the app with `jarvis-widget://dictate`, and the app captures with its own session. See the [Dictate service](../../apps/backend/src/vault/dictate-capture.ts) and the [Vault routes](../../apps/backend/src/vault/index.ts).

| Screen action | Existing route and contract |
|---|---|
| Capture | Owner `POST /capture` takes exactly `{submissionId, text, timeZone}`: a UUID, 1 to 2,000 characters of English or Danish, and an IANA time zone. The body is at most 16 KB. It returns 200 with `{submissionId, undoId, kind, summary, decidedBy, fallbackReason?, undoable, undoExpiresAt, task?, note?, order?}`. `kind` is `task`, `note` or `order`. `decidedBy` is `model`, or `fallback` with `fallbackReason` `unsure` (the model was not confident), `model_unavailable` (the deciding model or the task parser could not be reached or answered nonsense) or `task_not_understood` (it looked like a task but the parser found none); a fallback always keeps the words as a note, and `summary` says why. `task` is `{id, path, line, text, version, dueDate, dueTime}` (added to Personal tasks by the Watch task parser: no date means due in one hour). `note` is `{path, sha, title}`: a new note under `Personal/Dictated/` named by local date, time, title and the full `submissionId`, holding the title, the exact words and a closing HTML comment with a server-made capture token (hidden in rendered Markdown; leave it in place, because Undo and a retry recognise the note by it); a dictated line that starts like a list item is escaped (`\- `) so it never becomes a task. `order` is `{status: "started", sessionId, messageId}`: the words are an owner message in a new Chat conversation and PI has started on it. Whatever happens next (a reply, a question or a failure) appears in that conversation; Dictate itself returns no "Needs you" state (#2296). An hourly pass drops titles, paths and task text from receipts older than 24 hours, so within about 25 hours of the capture a repeat answers with the kind and a short summary only (no `task` or `note`). |
| Retry | The route is idempotent per `submissionId`: a retry with the same text and time zone returns the first answer and applies nothing twice; different words under the same ID return 409 `capture_conflict`. Before anything is written the server stores the final kind and the exact task line or note it will write, so a retry or a parallel request always finishes that same item; relative task dates are read from when the server first received the submission. A 503 `capture_unavailable` is retryable with the same body: something may already be in the vault, and the retry finishes that capture. While the first item is still where it was written and unchanged, the retry adopts it and never writes a second copy; if it was changed in place, the retry answers 409 `item_changed` and writes nothing more. A retry cannot see an item that is gone from its place: if, before the retry, the owner renamed, moved or deleted the note, or replaced the task line without its `🆔` marker, the retry writes it again. Attempts and Undo of one capture take turns under one database lock, on any server; once Undo has begun, a retry answers 409 `capture_undone`, writes nothing and never reports the item as saved. One case is not covered: if the database connection holding the lock drops while an attempt is writing to the vault, or a vault write completes after the attempt stopped waiting for it, that attempt's item can appear after Undo removed it. Undo cannot see it then; delete it in Notes or Tasks. A 503 `capture_outcome_unknown` means an order may already have reached Jarvis: do not resend it, open Chat instead; an unfinished order keeps that answer after 24 hours too. Any other capture not finished within 24 hours answers 410 `capture_expired`. |
| Undo | Owner `DELETE /capture/:undoId` (no body) with the `undoId` from the capture; treat it as opaque. It returns 200 `{undoId, kind, undone: true, summary}` after removing exactly the task line or note the capture planned, and the same answer again on a repeat. It works for 24 hours after the capture (`undoExpiresAt`, then 410 `undo_expired`) and only while the item is exactly as written: a task that was edited, ticked or moved, or a note that was edited or deleted, returns 409 `item_changed` and nothing is removed. An order cannot be undone, because it starts at once: 409 `order_started` (and `undoable` is `false` in the capture answer, so hide Undo). 404 `not_found` means the capture made nothing. If the server already holds an unfinished receipt for it, within the 24 hours, that Undo also cancels it, so a later retry answers 409 `capture_undone`. An Undo that arrives before the capture has reached the server (no receipt yet) answers 404 and does not stop the capture. A 503 `capture_unavailable` on an undo (the capture is busy, or storage is down) removed nothing and is retryable. A 503 `capture_outcome_unknown` on an undo is retryable; it never removes anything else. |
| Failures | `{error, code, retryable}` with 400 `invalid_capture` (bad body, or text that looks like a secret), 403 for anyone but the owner, 404, 409, 410 or 503 as above. A 503 `capture_unavailable` before anything was decided (Dictate is busy, 20 decisions a minute, or its storage is down) says that nothing was saved. |

## Calendar

Home and Calendar read the owner’s calendars through `GET /calendar/events`. With nothing else passed it reads the `primary` calendar, exactly as before. Summaries include the ETag and, on occurrences, `recurringEventId`. `GET /calendar/events/:id` returns `{ event, timeZone }` for the selected event or master, including its description, full `recurrence` rules and `originalStartTime` when present. Its time zone comes from the event when Google supplies it.

**Several calendars, search and the calendar list.** All of this is optional; an older app that sends none of it keeps working.

- `GET /calendar/calendars` returns `{ status: "ok" | "needs_consent", iCloud: state, calendars: [{ id, name, colour?, accessRole, primary, selected, source: "google" | "icloud", readOnly: boolean }] }`. `accessRole` is `freeBusyReader`, `reader`, `writer` or `owner`; `colour` is a `#rrggbb` string. When Google answers 403 to the call (reported for any 403, normally because the stored sign-in predates the calendar-list permission), the answer is `200 { status: "needs_consent", iCloud: state, calendars: [...] }` with any available iCloud calendars. Only the main Google calendar is available. The owner clears it once by running `infra/setup-google.ps1` and consenting again.
- `GET /calendar/events` also takes `calendarIds` (comma-separated calendar ids, at most 20, each URL-encoded; ids such as `…#holiday@group.v.calendar.google.com` need `%23`) and `q` (text search over title, description, location and guests; with `q` the window may be up to 366 days instead of 43). Events from several calendars come back merged in time order. Every event carries `source`, `calendarId`, `readOnly` (true on a `reader` or `freeBusyReader` calendar) and `transparency` (`busy` or `free`). If one named calendar fails the others are still returned and `failedCalendarIds` lists it; if all fail the call fails.
- The same event id can exist on two calendars. Send the event’s `calendarId` with every later read or write: `calendarId` as a query parameter on `GET` and `DELETE /calendar/events/:id`, and as a body field on `POST` and `PATCH`. Without it the call uses `primary`. An event cannot be moved to another calendar. The calendar rejects a write to a read-only calendar and the answer is `403`.
- `GET /calendar/events/:id` also returns `calendarId`, `transparency`, `reminders` (`{ useDefault, minutes: [..] }`, when set) and `noteId` (when linked).

**iCloud connection (owner only).** The Calendar API is registered with the Google module. Settings shows status only. The server reads the optional `icloud-calendar` Key Vault secret on demand. Clients do not collect credentials or need EventKit or a CalDAV client.

After `az login` in the deployment subscription, run the appropriate command from the repo root in a private Windows PowerShell console. The first connects or replaces the account. The second removes it.

```powershell
.\infra\setup-icloud.ps1
.\infra\setup-icloud.ps1 -Remove
```

The script reads the deployed vault name or accepts `-VaultName`. Use an account with permission to set or delete that secret. Type the Apple account and a new app-specific password at the hidden prompts. Discovery lists the owned calendars on the PC. A failed verification changes nothing. After `-Remove`, revoke the password at Apple immediately. The value stays recoverable in the vault during its retention period unless purged. If a replacement encounters HTTP 409, the script uses the signed-in owner’s existing recovery permission and retries the verified replacement. It never purges a secret. If replacement fails after recovery, the old version can be active again. Revoke the old password and retry setup.

| Request | Response |
| --- | --- |
| `GET /calendar/icloud` | `200 { state }`. Values are `not_connected` (missing secret), `connected` (successful discovery), `needs_sign_in` (invalid stored pair or Apple 401 for the current pair) and `unavailable` (temporary failure). |
| `PUT /calendar/icloud` | Returns 501 before parsing the body. Never send credentials. The PC script handles verification and storage. |
| `DELETE /calendar/icloud` | Returns 501. The server cannot remove the secret or revoke the password. |

Errors have shape `{ error: string }`. The server never echoes the pair. Do not display a successful connection on 501.

The server caches successful discovery for 15 minutes and a missing secret for one minute. If Apple rejects a cached password with 401, the server rechecks the secret once. A changed pair is used immediately for fresh discovery and a retry. If Apple rejected the pair still in the vault, the server waits 15 minutes before checking again. A replacement saved during that cooldown takes effect on the first read after it expires.

**iCloud event rules.** Treat both IDs as opaque. An iCloud calendar has the prefix `icloud:` and an event ID starts with `icloud_` and includes the calendar hash. Always send both for a detail read, change or deletion. A missing or mismatched calendar ID returns 400. Only calendars with the signed-in principal as DAV owner are included. Subscriptions and calendars owned by others are excluded. PI reads the same owned calendars when available and writes only to Google primary. Writes recheck access and respect the sign-in cooldown.

- A mixed range returns Google results with `iCloud: "unavailable"` and `failedCalendarIds` when an iCloud calendar fails. An iCloud-only outage returns 503. Each calendar returns up to 200 events and signals more with `truncated`. A skipped resource (unsupported name, malformed event or unresolved time zone) leaves the other events visible and returns `truncated: true` with `incompleteCalendarIds: string[]` naming the affected calendars. Show the partial results with an incomplete notice.

- Summaries contain `{ id, calendarId, source: "icloud", subject, start, end, allDay, readOnly, transparency, etag?, location?, startLocal?, endLocal?, recurringEventId?, originalStartTime? }`. Detail returns `{ event, timeZone }`, adding optional `description` and master `recurrence`. Timed values are ISO instants. All-day dates have an exclusive end. The configured display zone applies to floating times.
- On a writable calendar, create a single event with the same stable 32-character ID and required fields as Google. Optional fields are `location`, `description` and `transparency`. Store the **returned** ID from `201 { id }`. Creation uses `If-None-Match: *`. New timed events use UTC. Edits preserve existing named time zones. Use whole seconds. A local time that cannot round-trip is refused.
- `PATCH` and `DELETE` require a strong quoted `If-Match` from the last read. A missing header gives 400. The server checks the current resource and forwards the same tag on the write. Success gives 204, a stale version 409 and a missing resource 404. Refresh before retrying an uncertain result.
- Unknown zone names use the event file’s `VTIMEZONE` definition when available. Edits preserve untouched properties verbatim and update modification timestamps. Changing the location removes Apple’s old structured location. Saving an untitled event with the displayed `(No title)` leaves its title unset.
- Calendars without confirmed write access are read-only (403). Events without a strong tag, repeating events (including one occurrence, this and later, and the whole series), invitations, alarms, attachments and duration-based events are read-only. Unsupported edits return 400, including repeat rules, guests, reminders, work mirroring, note links and edits that cannot safely preserve the original properties. The Google editor fields, series operations, mirror and alerts below apply only to Google.

**Create and edit fields.** `POST` and `PATCH /calendar/events` also accept `reminders` (`{ useDefault: true }` or `{ minutes: [0 to 40320, at most 5] }` for pop-up reminders; an empty `minutes` list means none), `transparency` (`busy` or `free`), `workMirror` (boolean; optional per-event override for the work calendar mirror) and `noteId` (a Jarvis note id of up to 128 characters from `A-Z a-z 0-9 _ . : -`; `null` on `PATCH` removes the link). `noteId` is stored as the private extended property `jarvisNoteId`. Omit a field to keep its current value on edit.

**This and later.** `PATCH /calendar/events/:id` with body `scope: "following"` and `DELETE /calendar/events/:id?scope=following` take the id and ETag of one occurrence. The series ends just before that occurrence, and for `PATCH` a new series starts there with the body’s details (`recurrence` omitted copies the old rules, with a `COUNT` reduced to what is left and earlier excluded dates dropped; later occurrences the owner had deleted stay deleted, as excluded dates on the new series). The new series keeps only `subject`, times, `recurrence`, `location`, `description`, `reminders`, `transparency`, `workMirror` opt-out (`jarvisWorkMirror=off`, unless `workMirror` is explicitly supplied) and `noteId` (copied from the occurrence when the body omits them; `noteId: null` leaves the new series unlinked). Colour, visibility, conference data and guests are not carried over. `PATCH` answers `200 { id }` with the new series’ id; `DELETE` answers `204`. On the first occurrence the old series is replaced or deleted. Both `400` and change nothing when the series has guests (other than the configured work calendar mirror address), or when a later occurrence was moved or edited (change the whole series or undo that edit first). Google splits preserve the series time zone including UTC. The server follows up to ten pages per lookup and refuses incomplete results, moved occurrences crossing the boundary, extra dates, multiple rules, counted rules with explicit exclusions and changes that cannot preserve cancelled dates. If closing the old series fails after creating the new one, retry the same call. The fixed id identifies the replacement. Different saved details or a cancelled replacement return `409` and leave the original intact.

**Work calendar mirror.** When `settings.calendar.workMirrorEmail` is set, eligible primary-calendar writes (addressed as `"primary"`, omitted, or by the owner's primary calendar id from `GET /calendar/calendars`, matched case-insensitively; owner-organised, busy, future, default `eventType`; recurring masters unless explicitly opted back in) automatically invite that address and send updates (`sendUpdates=all`); while `settings.calendar.workMirrorPrivate` is `true` (default) and the event has no owner-set visibility (`"default"` or absent), the write also sets Google `visibility: "private"` (`CLASS:PRIVATE`), leaving `"public"` and `"confidential"` untouched. Turning `workMirrorPrivate` off later does not rewrite existing events. Side effect: those events are also private in Google Calendar, so view-only viewers see only "busy"; Outlook's rendering of `CLASS:PRIVATE` can only be confirmed on a real invitation.
- **Per-event `workMirror` field (optional, additive).**
  - iPhone: the event editor's "Add to work calendar" switch (`JarvisWorkMirrorSwitch`) is hidden when the field is absent, locked off while the event is free, and sends `workMirror` on create or update only when the owner changed it (a new event on the main calendar starts on, the server's own default).
  - On `GET /calendar/events` and `GET /calendar/events/:id` (and `calendar_list_events`): `workMirror: true` means the event is or will be mirrored to the work calendar; `workMirror: false` means the event is opted out (`extendedProperties.private.jarvisWorkMirror = "off"`) or excluded because it is `"Show as Free"` (`transparency: "free"`); absent means the work calendar mirror is not configured or the event can never be mirrored (non-primary or read-only calendar, not owner-organised, cancelled, non-default `eventType`, or a past unmirrored busy event).
  - On `POST /calendar/events` and `PATCH /calendar/events/:id`: eligibility is checked first — passing `workMirror` (`true` or `false`) on an event that can never be mirrored (secondary calendar, organised by someone else, special `eventType`, or cancelled) is refused with `400` (`"This event cannot be mirrored to the work calendar."`) and writes nothing. For an otherwise eligible event, setting `workMirror: true` on a `"Show as Free"` (`transparency: "free"`) event is refused with `400` and a plain message. `workMirror: false` stores `extendedProperties.private.jarvisWorkMirror = "off"`, never adds the mirror address, and removes it once if already present (leaving all other attendees untouched, with `sendUpdates=all` only when the mirror attendee was actually present and removed). `workMirror: true` clears the opt-out property and invites the mirror address under the existing rules (including private visibility and no double invitation). On recurring events, `workMirror` follows the edited scope (single occurrence by occurrence id, `scope: "following"` for this and later, or the master id for all). A manual removal in Google also opts the event out when verified by an invitation mark or the previous primary-calendar snapshot. Disabling the mirror removes only invitations bearing the matching private Jarvis mark. Unmarked invitations, including those from older revisions, stay. Replacing a proven invitation uses one conditional update. Visibility is preserved when the mirror is switched off.

To create an appointment, `POST /calendar/events` with a stable 32-character lowercase hex ID, subject, start, end and allDay. All-day ends are exclusive. An event first made recurring in Jarvis uses its existing local time zone or the owner’s calendar time zone for legacy UTC events. Create and edit accept optional `location`, `description` and `recurrence`. Omit an optional field to retain its current value on edit. Pass an empty recurrence array to clear the repeat rule on a series. An individual occurrence uses its own ID and keeps the master repeat rule.

To edit or delete, first read the selected occurrence or series. Send its ETag in `If-Match` to `PATCH` or `DELETE /calendar/events/:id`. Schedule edits for the entire series use the master's ID and dates. A missing ETag requires a new read. A conflict requires reading the same ID and reconciling the draft before retrying.

**Event alerts.** With the Settings value `calendar.eventAlerts` on (`PATCH /settings` with `{settings:{calendar:{eventAlerts:true}}}`, or `update_settings` in Chat; default `false`), the backend sends an alert before each event itself, at the event's own pop-up reminder times. The alert is an APNs push in the `jarvis.proactive` category with `kind: "owner_reminder"`, the usual `proactiveItemID` and `ownerReminderID`, and two more keys: `calendarEventID` (the occurrence's event id, the same id `GET /calendar/events/:id` takes) and `calendarID` (the calendar it is on; left out for the main calendar, whose id is the owner's address, so nil means main). Its title is the event's title and its body says when it starts and where, for example `Starts at 11:00 · Room 4`. A tap with `calendarEventID` opens that event in Calendar: the app reads it with `GET /calendar/events/:id?calendarId=…` and opens it as a tap in the agenda would; an event that has gone shows a short notice. An app without this support ignores the two keys and opens the alert in Chat, like a task reminder. The Watch has no Calendar screen and opens the app as for any other proactive push.
