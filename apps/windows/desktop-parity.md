# Windows acceptance inventory

This inventory describes the target. See [PLAN](../../PLAN.md) for verified progress.

### Acceptance on 2 December 2026

Set `JARVIS_BACKEND_SOURCE` to the Windows backend source folder with
dependencies installed and run `npx electron scripts/check-browser-routing.mjs`.
The check used aa1299767, the Windows event feed, the backend broker and
Decision loop, two real Electron tabs with identical titles, synthetic HTTPS
pages and an additional web client. It intercepted Chat submission, switched
tabs, reconnected and confirmed the initial tab on the first Voice frame.
The original shared tab followed the link and the second tab stayed put.
Revocation discarded an in-flight inspection and invalidated the captured
grant even after sharing resumed. A simulated provider and audio socket
were used. PR #2148 adds explicit tab grants to Voice. The client only
shares when the server advertises support. Stop sharing keeps Voice open.
Deploy 46879476409 passed for merge f57385f67. After rollout, the authenticated production event stream returned
both Windows origin and Voice tab support to check-voice-capability.mjs.
This check sends no audio and does not verify a hosted spoken action.

With JARVIS_LIVE_READS=1 and JARVIS_SETTINGS_AUDIT=1, run
`npx electron scripts/check-live-reads.cjs`. The packaged app matched
53 production Settings controls including values, choices and applicable
numeric limits. The audit counted 29 enabled Appearance controls in the
current configuration, four loaded orb presets, matching accents and the
selected preset. It does not assert every tint or make writes. A synthetic
four-line brief folded to its advertised two lines and expanded in place.

Home and Calendar share an inline event editor and one recoverable draft per signed-in owner. The sample layout check creates, renames, switches pages,
reopens and confirms removal. check-calendar-conflict.cjs simulates a stale
event and an account change during a retry. Time tests cover Copenhagen
clock changes, preserved seconds and exclusive all-day ends. Live reads
passed. Live calendar writes and conflicts remain unverified.

Notes uses independent expandable folders in the widget and desktop.
The layout test covers editable widget rows, desktop keyboard traversal, sibling branches and
draft retention. The packaged live read check opened three nested folders
and compared the inline body with the owner's server response without
writing a visit or an edit. Keep context visible and expose editable fields
directly across desktop and widget surfaces.

Map cards keep the last 32 edited searches and routes in memory for the
active owner. The desktop opens a separate tab and the widget opens an
external link. Driving and walking require an explicit origin. Arrival
and buffer are shown in the card. The shared lookup ID retrieves a temporary MapKit preview and the ordered places from a compatible iPhone. The card can start a fresh nearest lookup using the phone or an explicit origin. With Vite running, `npx electron scripts/check-map-result.cjs`
checks widget-to-desktop edits. The separate public
`npx electron scripts/check-maps-web.mjs` opened Times Square to Central
Park in a real panel tab and verified the landmarks, walking controls
and ETA. It uses English page labels. See
[Apple Maps URLs](https://developer.apple.com/documentation/mapkit/unified-map-urls).

Saving an existing task keeps its editor open with the returned version.
Saving a note preserves the Notes search query. The library fixture rejects
a mismatched task ID without dropping the edit. Run
`node scripts/check-vault-contract.mjs <backend-folder>` with backend
dependencies installed. The Windows request builder passed the Fastify
routes from f69767da1 with an in-memory Vault, including stale writes,
task scope, date, time, notes, completion, reopening and deletion. The
older 2b2613b5b backend lacks task scope in the receipt.

Both Health target pages matched the live values and input bounds. The
Settings conflict fixture checks refresh, remount, an external edit, an
explicit clear and retry of only the unconfirmed field. Drafts stay in
memory for the current account and participate in the exit warning.
The target API has no conditional PATCH. A write can still race the
preflight read. No live target was changed.

The signed-in lift form matched the structured workout and last-per-exercise
responses, including the empty-list case. The packaged sample repeated a
lift, selected a workout and inherited its date, then saved. Run
`node scripts/check-training-contract.mjs` to test Windows requests against
the backend parsers and receipt presenters. No production save or device
round trip was performed. Shortcuts use structured history only. iPhone
gym notes remain separately editable.

The packaged collapsed-widget check withheld two existing messages, then
released them while Chat was closed. The bubble opened and focused the matching
server ID. Both rows appeared once. Add `JARVIS_LIVE_ORB=1` to the live read
check when the newest two records include a reply. No new turn is sent.
With Vite running, `npx electron scripts/check-orb-replies.cjs` checks a
target beyond the recent eight and five-second dismissal. Notification unit
tests check private wording, click routing and clearing with a fake Windows
notification adapter. Actual OS delivery still needs a device check.

Chat can copy the original reply, generated text or code. Tables and chart
data copy as tab-separated rows with unrounded numbers and blank missing
values. The width check intercepts a sample reply copy event and checks
that a generated table's copy and expand controls do not overlap. It
does not write to the Windows clipboard.

The latest packaged check repeated the seven reads below and matched the
shared location label. Location reporting remains on iPhone. Health and
Settings share device-local chart goals. Enter and focus loss save a valid
value, including a decimal comma. The shared daily allowance and protein
target take precedence where applicable.

With Vite running, `npx electron scripts/check-settings-conflict.cjs`
simulates concurrent settings edits and a partial acknowledgement. Windows
retains unresolved edits and offers a choice of values. Checking before
a write and comparing its receipt cannot guarantee atomic concurrency.

The packaged renderer from 5017fd1be passed seven signed-in checks using the
Windows owner service. The widget and desktop displayed the latest message ID.
After the test withheld the last two server messages, the open widget
automatically caught up and displayed each exactly once. The composer
matched the shared draft. Theme, orb and both accent tokens
matched effective Appearance. Calendar loaded its current grid. A gym note
opened with its server version and matching editable text beside Health.
Closing it kept Health visible.

To repeat, set `JARVIS_LIVE_READS=1` and run
`npx electron scripts/check-live-reads.cjs` after packaging. It needs a
signed-in account, at least three messages and a gym note. Its isolated preload
allows only the named reads and simulates window expansion. It blocks visits
and preference retries. This verifies rendering, not live writes or the
arrival of a turn from another device.

The signed-in Windows service passed 23 production read-shape checks across
settings, models, routines, targets, proactive controls, Activity, jobs,
status, library, shared draft, usage and Factory. No records were edited.
With Vite running, `npx electron scripts/check-chat-width.cjs` checks Chat at
900, 1600 and 1920 px, with the right pane open, and drags the scrollbar.
The conversation and composer share a fluid width capped at 1440 px.

Additional signed-in reads verified the current and previous UTC month
boundaries, entry dates and one linked Factory task and project. Usage defaults
to this month. The chart and headline use daily cost aggregates, or monthly
aggregates for All time. Both reconciled with production monthly totals within
0.01 DKK across all six ranges. Truncated reports identify partial detail
breakdowns and label partial totals if aggregates are unavailable.
The desktop layout check exercises both months and opens a synthetic linked task.

The later docked-widget check compared FEE756CC82 with the staged shell
using three paired software-rendered Electron runs and 100 sample messages.
Median callback times to a width above 66 px fell from 238 to 152 ms
on first open and 116 to 62 ms on reopen. The first chat rows mounted
in 260 versus 573 ms on first open. Frame gaps above 50 ms persisted.
This measures renderer callbacks, excluding native input and display latency.

The startup log recorded a 429 on GET /notes/folder-order during session
verification. Windows now caps concurrent owner GETs awaiting headers at
four. A throttled read waits for Retry-After and retries at most once.
Delays above 15 seconds surface a cooldown instead. Mutations never enter
this retry queue. Local tests cover bursts, cooldown and cancellation.

Earlier opening performance was compared with build E59263410D using 100 synthetic
messages and three paired, software-rendered Electron runs. Median time to
the first animation callback with the destination mounted fell from 263 to
118 ms for the widget and 435 to 103 ms for desktop. This excludes native
resize and display latency. Some frame gaps still exceeded 50 ms.
`npx electron scripts/check-opening.cjs` checks initial rendering and
scrolling through all 100 messages after building. Both composers grew to
100 px and collapsed to 40 px. Native resize calls took 1.9–5 ms in ten
hidden-window trials, excluding presentation. Orb clicks no longer save
the position or reset bounds. Simulated drags committed once.

With Vite running, `npx electron scripts/check-appearance-sync.cjs` checks
same-field conflicts, unrelated edits and failed verification without a
duplicate write. The pre-save check is not an atomic server-side lock.

Two independent Windows transports attached to the same local backend turn
over HTTP. Either could start, the other could steer, and both received the
continuation and final answer. The isolated Electron check covers incoming
messages, missed broadcasts, reconnect and late steering without resubmission.
It recovered 117 intervening messages across three pages in order, once each.
Production iPhone-to-Windows steering still needs device verification.

The signed-in portable bundle read the live owner session, Appearance, Notes
preferences, draft, conversation search and surrounding history. Navigation
covered three widget tabs and twelve desktop destinations. The server negotiated
Windows turn origins. Health queries checked response shapes, including workout
heart-rate minutes.

The packaged widget passed sample creation and inline editing for notes and tasks
and a sample Chat exchange. Isolated backend tests covered conflicting edits,
pinned note moves, task completion and reopening, preference retries, and draft
conflicts across two simulated clients. Unsaved note and task edits survive
navigation. Windows also keeps an encrypted, session-bound local copy with
original versions. On restart these edits appear under Unsaved changes and
are never submitted automatically. Saves and discards remove the corresponding
copy. Sign-out and detected session expiry clear recovery data. This is
best-effort recovery with a 300 ms typing delay and a 16 MiB limit. A crash
before the write completes or before a new Windows profile initializes its
encryption key can lose recent changes. Confirm uncertain submissions before
retrying. Settings and Appearance drafts stay in memory when changing pages. Normal close warns about pending
library writes, unsaved library or settings edits, unsynced Chat text and
unsent attachments. Run `npx electron scripts/check-recovery.cjs` to
verify encrypted synthetic records in a separate Electron process, session
isolation and removal. The library sync test remounts the editor and checks
both recovered versions and explicit discard. With Vite on port 5178,
`npx electron scripts/check-exit-guard.mjs` checks staying, leaving and
a clean exit using real window events and simulated dialog choices.
Live writes across devices remain
unverified.

With Vite on port 5178, run `npx electron scripts/check-settings-navigation.cjs`
to exercise seven settings destinations and an unsupported command. This test
uses a local command stream and checks the visible category and reported view.
It checks the voice-start preference with and without an embedded browser.
Only existing Jarvis results are minimized. Browser tabs remain open.
It also opens a Factory task and a specific issue, and rejects a missing issue
or mismatched identifiers. Task IDs identify their project. Issue-only commands
require a single project and a current board. Hosted navigation is unverified.

The title bar toggles maximized and restored bounds. Return to widget lives
beside the Windows controls. Home scrolls underneath its heading and composer.
Search and Knowledge share one graph and search field. Notes and tasks with a
matching source animate from their node, with reduced motion respected.
Run `npx electron scripts/check-desktop-layout.cjs` after packaging to check
the layout, title-bar gestures, search motion and Backlog order with samples.
The packaged check covers translucent headings across desktop pages, Chat
clearance and visible displacement of a striped backdrop through the composer.
A separate read-only run used the signed-in Windows service and Search page.
All 17 note matches mapped to nodes and rendered. A matching live note opened
in the right pane. Search shares the panel width and resizer with Chat, and
opens the shared inline Notes and Tasks editors and read-only message context.
The packaged check changes sample titles and reopens them from results. It
expands independent nested folders and verifies that collapsing a branch keeps
the desktop editor open. Notes search covers the vault. The selected folder
sets the creation destination. Markdown preview is optional. Signed-in reads
at 50 and 100 notes per page confirmed unique paths and matching directories
through the final page. The first index page is usable while the rest loads.
With Vite running, `npx electron scripts/check-library-sync.cjs` simulates
out-of-order reads, editor closure, an incorrect save path, a verified save
and a task conflict during refresh. A production
read verified the matching path, content and version required by the editor.
Home captures and opens notes and tasks in the same pane. Calendar opens due
tasks there and preselects the current calendar selection for new tasks.
Health opens linked vault notes beside the dashboard. The packaged check
opened and cancelled a Home draft, created and reopened a sample task in
the following week and verified the selected day after closing the pane.
Graph nodes open by click or Enter. A source note returns to its task before
the result list. An isolated backend confirmed that only a successfully
displayed note adds a shared visit. Draft and history reads
succeeded. With Vite running, `npx electron scripts/check-chat-reconnect.cjs`
simulates a failed history read and both automatic and manual recovery.
The original intermittent network failure has not been attributed.

In isolated Electron runs, synthetic audio passed capture, mute, resume and
playback. A simulated camera opened and stopped in the widget. Sample records
exercised lift creation from Home, correction, removal, calendar drag and save,
graph zoom and reset, and a period-preserving Home drill-down. Native browser
checks used two local test pages.

Due task reminders are Jarvis messages in the owner's shared conversation.
Each occurrence links to its reminder detail. Discuss in Chat selects its
server context, and Open task uses the occurrence's Vault identity when available.
While the desktop is open, each new Jarvis message gets a silent Windows
notification with private wording. Clicking opens the exact message. The visible
collapsed widget shows up to three amber reply rows for five seconds. A minimized
or hidden widget uses the Windows notification. History loaded on sign-in stays
quiet. Reconnect delivers each newly received message once.

The local Vault integration created and reloaded an exact-time reminder with
task notes. Lowering priority removed the reminder and kept the notes.
The task editor shows the recorded time zone when present. Actual reminder
delivery remains unverified. Activity groups older items by category and
dismisses only the displayed snapshot. An isolated test retained a new
arrival and an unrelated category.

The packaged Activity sheet opened both running and linked Factory tasks by ID.
With Vite running, `npx electron scripts/check-activity.cjs` checks selection
by activity ID and expiry. The local notification preference includes generic
activity alerts, coalesced to the newest item after the initial snapshot.

With Vite running, `npx electron scripts/check-voice-ui.cjs` exercises
Web Audio and the relay transport with generated input, silent playback
and simulated sockets. It verifies mute across reconnect, origin, transcript,
playback acknowledgement, stale output rejection and track release.
`npx electron scripts/check-visual-input.cjs` uses a generated video track
to check a JPEG photo, window selection, camera and screen frames, stop and
a cancelled permission request. Neither test opens a physical device.

Outstanding production checks include cross-device writes and conflicts, remote
notification activation, simultaneous browser clients, hosted tool execution,
a real spoken call, physical dictation, camera, screen sharing and attachment
upload and non-image retrieval. A signed-in read reopened one saved chat
image twice, decoded it in memory and verified its byte length. With Vite,
`npx electron scripts/check-image-viewer.cjs` verifies retry, zoom, fit and
release with a sample image. Automatic review blocked the live browser test because it would
persist a test turn in the owner's conversation and could incur a service charge.

The local x64 build is unsigned. Notifications require a running app. Windows
uses installed speech languages and a separate in-memory browsing session.
The tested PC reported en-GB, en-US, fr-FR, de-DE and es-ES. Set
`JARVIS_SPEECH_EVENTS` to a temporary JSON path, run
`node scripts/check-speech.mjs`, then with Vite on 5178 run
`npx electron scripts/check-dictation-ui.cjs`. The temporary recognizer
uses synthesized English instead of microphone input. It produced partial
and final results but misheard "milk". Both composer sizes passed selection
replacement, cancellation, late-event rejection and manual correction
without sending. Recognition accuracy and a physical microphone remain
separate acceptance checks.
The embedded browser executor supports reading, following links, scrolling and
waiting. Maps can open through Apple Maps on the web. Hardware-specific Apple
services remain on their devices. Windows Voice can request one caption per utterance from the explicitly selected screen or camera. Windows training entries use the structured service and its Vault
mirror. Individual iPhone gym notes open in Notes. A single lift has inline
exercise, weight, reps and sets fields plus the full Markdown note. An isolated
Vault test verified a decimal-comma edit and unchanged surrounding bytes.
Session-only and multi-lift gym notes support inline session and lift fields alongside the Markdown editor. The remaining table is the
target for full cross-device acceptance.

### Full desktop inventory

Each row includes all ways to enter that workflow. Actions in the same row must resolve to the same underlying record. Use the iPhone’s actual client and the backend handler to settle payloads; the published integration contract is a guide. In particular, backend code and the Swift client include task deletion, the paged meal log and source-specific lift handling. Route examples below are relative to the configured API base.

| Surface | Desktop implementation and backend contract | Proof of parity |
| --- | --- | --- |
| Startup, account and lock | Opening experience, signed-out, signing-in, wrong-owner, expired, offline and locked states. Use a public desktop Entra client with system-browser authorization code + PKCE, API scope `access_as_user`, owner/tenant check, `POST /auth/session`, `GET /me`, current/all-session revoke. Register and test the desktop redirect. Implement Windows unlock and notification privacy. | Sign in, cancel, suspend, lock, resume and revoke from another device. No cached PHI, note text, reply bubble, task title or late response appears for the next account or a locked desktop. Test live-call Mute and End while the rest is covered. |
| Widget | Keep click-to-open Chat, mini header, centered orb, four edges, drag-open, free-edge resize, last monitor/position/size, five-second completed replies and up to three rows. Bind progress, Stop, Open Chat and dismiss to the turn ID. Compact Notes/Tasks offer search, new, inline edit and open source. Expand into the same selected record and section. | Exercise all four edges, including negative monitor coordinates, display removal, mixed DPI and maximized/restore. Send then collapse; select an individual reply and reach the original message. Repeat while a field menu is open or a draft is dirty. |
| Home and Calendar | Home brief, Up Next, Activity periods and drill-down, Schedule, pinned notes in saved order, shared composer and + for note, task, workout and lift. Use `/home/brief`, Vault, Health and `/calendar/events`. Calendar includes day/week/month, Today, search, inline details, create, drag/move, edit and delete. Use stable event IDs and ETag/`If-Match`. | Timed and all-day events appear in the primary calendar and Home. An all-day end is exclusive. Exercise the Copenhagen DST transition, stale ETag, a task due at the same time and partial Home source failures. |
| Chat, dictation and visual input | One ongoing conversation with editable draft, file/photo/camera capture, attachment retry/removal, chronological history, follow-latest, steer, cancel and retry within the owner’s one ongoing conversation. Support sampled Chat screen/camera context and stopping the feed. Upload through the existing attachment/visual contracts. Stream turn SSE, resume by session/message IDs, reload committed history. Dictation appends editable text with explicit accept/cancel. | Dictating alone sends nothing. A sent photo stays on the correct bubble after an interrupted upload. Reconnect during a tool call, steer while working and verify one effect. Grouped activity expands while running and folds on final reply. A failed tool or missing final reply retains its actual receipts. |
| Voice | One live call from widget or desktop through `/voice`, subprotocols `jarvis.voice.v2` and authenticated session protocol. Use 24 kHz mono PCM16, ordered transcripts, response-ID playback, mute, output selection, end, reconnect and generated result panels. GPT-Live delegates tools to backend PI. Release the correct OS audio handles on end/error or device change. | Speak in Danish and English, interrupt, mute input while the answer plays, change headset, sleep/resume, queue one typed follow-up and return to history. Speaking ends when playback drains. Check a spoken tool call’s receipt and persisted effect. The audio-only call and an explicitly requested Chat visual feed have separate lifecycles. |
| Notes, Tasks and Graph | Vault tree, root and nested folders, paging, content/title search, sort, folder scope, pin/unpin/reorder, folder creation and manual ordering. Markdown reader/editor preserves front matter, tables, links and aliases; title edits keep file identity, folder move commits explicitly. Support confirmed delete, missing pin removal and 3D graph search/list/recenter/open. Use `/notes`, `/notes/note`, `/notes/tree`, `/notes/folders`, `/notes/folder-order`, `/notes/summaries` and `/knowledge/{graph,search}`. Tasks use `/vault/tasks` for search, create, edit, complete, reopen and delete. Keep due date/time, priority, Work/Personal scope, source link and server “today”. | Save a title-only note, a linked table and a folder move. Reopen from search, Home and graph. Use two clients to provoke a stale SHA and stale task line version. Refresh deliberately and preserve the draft. Changing task scope preserves the source and ID. Check each destructive operation’s actual confirmation/receipt. |
| Software Factory | Project selector, Needs you, six server-owned board columns, search/filter, request, issue, PR/checks, worker attempts, event history, usage, artifacts, releases, deployments and commit detail. Reuse `/factory/projects`, board, tasks, controls, retry, project releases and task-event SSE. New task takes a stable submission UUID, title/request and optional agent/model/reasoning. Save completion policy on the project. Support steer, pause, resume, cancel, recover and confirmed restart as returned by the service. | Track one issue → task → PR → checks → release using real IDs. Resume task events with Last-Event-ID. A retry of an uncertain submission creates one task. Project changes never reuse stale cards from another project. Distinguish a stopped worker from a shipped build. |
| Health, workouts, lifts and Nutrition | Training, Steps, Sleep and Nutrition have independent periods, monthly All history and drill-down. Include workout types, workout-only kcal, session HR, recent sessions, lift maxima/history, body measurements by metric, nights and paged meal detail. Query capability version 6, `/health/query`, dashboard history, workouts, meals, nutrition budget and targets. Manual workout/lift from Home and Health follows iPhone’s Vault-backed gym save; read both Vault and structured Health entries and edit/delete at the original source. PI uses its existing gym and food tools. Manual meal supports energy and optional protein; scan-meal attaches a photo to Chat. | Compare the same Copenhagen day across Windows, phone, typed Chat and spoken Voice. Log and correct one item per applicable channel. Verify period, units, source ID and absence of duplicate Vault/HealthKit/SQL records. Show partial HR or kcal coverage honestly. Test a meal estimate, later confirmation for the original date, kcal remaining and the protein upper bound. |
| Generated results and Maps | Render the shared versioned view contract: list, details, text/Markdown, table, timeline, chart, map, task card, status, image, HTML app, graph and code. Include forecast cards, copy/view data, accessible alternatives, results attached to the ongoing conversation and their saved revisions. Expand from Chat or Voice and return to the same scroll position. Fetch a fresh authenticated image URL on reopen. Isolate generated HTML and validate every host action. | Open an interactive HTML result, operate it, close, restart and reopen the saved revision. Test expired links, unavailable types and revoked ownership. Test MapKit phone targeting, no match, ambiguous/nearest and expired lookup. Use the Windows capability decision below for results requested on this PC. |
| Activity, notifications, approvals and reminders | Global activity sheet with categories, running/failed/completed jobs, older entries, dismiss, open task, approve/decline and expiry. Use `/now`, `/jobs`, `/now/events` and `/now/confirmations/:id`. Route replies, reminder occurrences, proactive findings and Factory/job changes by their distinct IDs; exact message wins over latest-message routing. Fold equivalent iPhone widget/Live Activity information into desktop Home/activity and Windows notifications. | Exercise foreground, orb-only, minimized, locked, closed and cold launch. For each kind record server acceptance, dispatch, device display and activation separately. Cross-device resolution, double activation and expired confirmations never repeat an action or overwrite a draft. |
| Proactive | Deliver findings in the single conversation and expose their preferences in Settings. PI can append a trail to a captured loose end during a background run. Useful, fewer/undo, snooze, dismiss, add to tasks; preferences, advanced routine, scope/categories, sources, feeds, budget and cadence. Bind the shared suggestions control in Settings, revision-aware `/proactive/settings`, `/proactive/items`, feedback and conversation, `/proactive/runs`, status and PI brain controls where exposed. | Follow an actual test finding through notification → evidence → task. Change preferences on the phone mid-edit, rebase on 409 and verify persistence. Paused and disabled sources keep their promised behavior. |
| Usage and Status | Current UTC month, previous full UTC month and monthly All history. Inspect bars, source/project/agent breakdown, resources, linked tasks, tools, estimates, cutoff and missing data. Status shows service segments, current issues first, details between uses, Vault mirror and smoke/maintenance evidence. Bind `/usage` and `/status`. | Reconcile one UTC range and one linked Factory task with the server. Keep unavailable totals distinct from zero. A refresh error keeps the previous timestamp visible. Viewing Status must not start a smoke run or worker. |
| Settings | Build all General, Models, Health and Account groups, search, detail forms, reset actions, validation and partial-update/reload. The field inventory below includes device-owned settings and resources with their own endpoints. | Change one approved reversible setting per group, cold-reopen and compare with its owner. Contract-test every editable field, read-only state, failure and unknown option. Prove a partial update preserves other keys. |
| Platform-specific and web coverage | iPhone Home widgets and Live Activities surface existing data; Watch and CarPlay use separate hardware and device routes. Reuse their applicable outcomes on Windows and preserve coexistence. Include enabled web desktop functionality such as Factory project/kanban and release details, generated results in Chat and feature-gated Health/Proactive routes; inventory any extra web actions before implementation. Banking is currently a disabled destination pending Dan’s policy. | Test an active phone and PC together, including target selection, activation and duplicate delivery. A disabled or hardware-dependent capability has a visible explanation and owner. Banking transactions need a separate approved scope. |

### Settings field inventory

| Group | Fields and operations to implement |
| --- | --- |
| General · Appearance | System/light/dark, primary and secondary accents, orb theme, shared gradient/frost/glass, surface tints, card glow and optional glow color, per-card overrides and reset. Apply to the live widget, composer and desktop together. Opening screen and background motion have device-local semantics today. |
| General · Jarvis and behavior | Identity description, tone, response style, general and present/away/on-the-move instructions, Home brief instruction/line limit, show-work, minimize windows on Voice start, research depth/max sources, Proactive suggestions and notification permission/preview state. Preserve the phone’s distinction between server settings and OS permission. |
| General · Routines and Memory | List and delete routines via `/routines` and `/recipes/:id`. Search/page Personal Memory, open source-linked history, correct and forget via `/memory`. Explicit “remember” in Chat/Voice creates SQL Personal Memory. Vault notes and task files have their own store. |
| Models | Jarvis model/reasoning, decision provider, each advertised role, Codex/Copilot choices, concurrency/check limits, visual frame/budget and summary limits. New-project owner, visibility, template repo, default agent, policy, concurrency and branch. Catalogue, versions, SKU/capacity, deployment request/removal and read-back via `/models`. PI-managed Foundry agent inspection, new versions and serving activation also need both conversational channels. |
| Health | Training and nutrition targets, clearing optional values, upload credential state and expiry. Protein is a server target. Sleep, calorie, carb and fat chart goals are device-owned on iPhone today. Keep credential status separate from provisioning an upload credential, which has a different auth requirement. |
| Account | Owner profile, credential state/expiry and supported renewal, revoke this session and revoke all sessions. Gate on owner identity and invalidate streams, cache, drafts, push registrations and pending callbacks after sign-out. |
| Windows preferences | Orb/mini mode, remembered screen/size, shortcut, reduced motion/transparency and notification privacy. Offer OS device selection/permissions where supported. Save display geometry per Windows device and scope personal data per owner. |
