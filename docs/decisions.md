# Decisions

## Decisions of the last 14 days

| Date | Decision |
| --- | --- |
| 2026-12-07 — Jarvis Inbox scope and Proactive access | Keep owner Inbox notes separate from Proactive Findings. Show Inbox inside existing Proactive areas on iPhone, Windows desktop and web, with All, Work and Personal filters. Store only explicitly known scope; omit scope for legacy notes and keep metadata out of visible content. |
| 2026-12-07 — #2185 operational document SQL cutover | Import only paths accepted by the shared Inbox and PI operational path guards. The admin runner uses the Vault GitHub App's read-only Contents permission, validates Git blob SHAs, pins and rechecks the full `master` tree around a transactional SQL activation, and records a stable path/SHA manifest. Same-manifest retries are safe; a changed manifest stops. Verification allows reviewed source deletions after cleanup but flags changed or new operational files. The cutover is a separate operator action; health and deployment do not run it. |
| 2026-12-07 — [#2184](https://github.com/DanAakesen/jarvis/issues/2184) | About me supplies the owner profile to background review and Inbox follow-up. Proactive settings control delivery and the review routine. The iPhone, web and desktop readers accept a settings response without the former guidance property. Older iPhone builds receive an empty string while the clients roll out. |
| 2026-12-07 — Proactive calendar and research | Use corroborating mail or Vault details to fill a missing appointment address on the primary calendar. Reserve 30 minutes as estimated travel on either side when the corresponding location is unknown. An open choice in the owner's priorities can justify a comparison and a standing watch for material changes. |
| 2026-12-07 — Direct provider evidence | PI can cite a record it retrieved during an active wake, including an archived email outside the recent situation sample. At message commit, recheck source enablement and invalidation. Citations from the situation sample retain their generation checks. |
| 2026-12-07 — Private Memory and Vault export intent | Remembered facts stay in the private SQL store. A separate Git-backed note or freeform task write requires semantic verification of the exact stored owner request against the destination and complete proposed addition or note diff. Do not truncate proposals; refuse those too large for verification. Keep PI-supplied reasons out of commit metadata. |
| 2026-12-07 — Background turn allowance | The owner can select 1–30 combined event and scheduled turns per Copenhagen day. The default stays at 12, and widening the range preserves saved preferences and the monthly spending limit. |
| 2026-12-06 — Vault priority updates | Compare the previously indexed Git blob with the current root `p0.md`. A material owner edit, including one delivered by the Vault mirror, queues a budgeted wake with both excerpts. Initial indexing and verified Jarvis writes do not notify. |
| 2026-12-06 — Calendar recurrence and editing | Use native Google repeat rules and open one iPhone editor from a timed or all-day Day/Week event or an agenda row. **This event** targets that occurrence. **Entire series** loads the master, its dates and its ETag. Keep unrecognized rules until the owner selects a new pattern. |
| 2026-12-06 — proactive APNs reply text | Use a concise, contextual title from the same PI turn or deterministic sender and the full persisted PI message as the alert body, preserving multiline text and truncating only at the serialized 4,096-byte APNs limit. Older pending rows derive title from run type or evidence category. Keep ordinary Chat reply previews unchanged and reuse the existing outbox identity and retry path. |
| 2026-12-06 — PI wake continuation budget | Before each additional background Responses request, top up the existing SQL batch reservation with completed-round estimated cost plus one request allowance. Reuse its run ID and daily-turn slot. Stop on a cap denial or Copenhagen month rollover. The Jarvis cap governs its estimated-cost ledger; it cannot guarantee Azure's eventual bill equals that estimate. |
| 2026-12-06 — [#2185](https://github.com/DanAakesen/jarvis/issues/2185) | The change digest supersedes the November 26–27 rule that GitHub and Vault activity only provide context. Use the existing SQL queue and budget for new digest windows. Weather still provides context. The 07:00 Copenhagen run sends one short personal Chat update through the existing notification outbox. |
| 2026-12-06 — [#2185](https://github.com/DanAakesen/jarvis/issues/2185) | Proactive status distinguishes ordinary Background PI outreach as sent, quiet or held. Persist only bounded outcomes in existing queue/run receipts; expose a hold reason only from the fixed reason set. A saved 07:00 Chat message takes precedence over a held tool attempt. |
| 2026-12-06 — [#2184](https://github.com/DanAakesen/jarvis/issues/2184) | Fold saved Proactive preferences into About me. Daily 21:00 Copenhagen reflection reads owner messages through a cursor, cites changes, and uses the existing background turn and spend limits. In that same completion it curates the private Vault map from SQL-indexed paths and titles, writes only its marked section, and indexes it lexically without embedding or a digest wake. |
| 2026-12-06 — [#2181](https://github.com/DanAakesen/jarvis/issues/2181) | U0 guard uses a Linux Python ratchet for screen-owned `glassEffect` and `ButtonStyle`; shared controls/renderers are the documented owners. U1's pure-data theme vocabulary lives in `JarvisCore/Theme`. U2 profile density and U3 radius/motion reach migrated shared UI recipes, preserving defaults; OS Reduce Motion wins. U4 adds a semantic icon adapter, central animation and haptic entry points, and guard rules. U5 shares the profile through the App Group and Watch appearance context; only selected widget, Watch and Live Activity consumers respond so far. The iPhone root and Appearance editor source the owner's shared profile. U3 has three scroll-page adopters (Status, Usage, Proactive), three existing `JarvisPageScaffold` call sites and Workspaces on the shared page chrome; the shared sheet chrome serves all 21 explicit-detent call sites, and the shared state layout serves Insights sections plus Chat, Activity, Health and Factory PR detail. Default-detent/full-screen modal variants, list/form scaffolds, loading skeleton conversion, and the remaining screen migrations stay open. |
| 2026-12-06 — [#2184](https://github.com/DanAakesen/jarvis/issues/2184) | Personal Memory categories are model-selected, nonblank free-form labels up to 80 characters. Migration 0122 preserves current and historical rows; rollback refuses while free-form values remain. |

Read [PRODUCT.md](../PRODUCT.md) for requirements and [PLAN.md](../PLAN.md) for what to do next. Merged code and offline fixtures are not live provider or physical-device acceptance.

## Standing rules

| Date and source | Rule |
| --- | --- |
| 2026-11-22 — [Factory and release rules](agent-context.md#merge-and-release-procedure) | Fewer, review-ready PRs. Independent review and green CI for the exact head; fix High findings and fix or track Mediums. Test on device only after delivery, naming the build and daily-core checks in order. |
| 2026-11-22 — [Cost rules](agent-context.md#cost-and-safety) | Work locally. Get approval for costs and the exact command for paid or live tests. Workers use `gpt-6.2-sol` at highest reasoning. |
| 2026-11-22 — [#2009](https://github.com/DanAakesen/jarvis/issues/2009) | At the owner's request, Jarvis may administer Foundry. Preserve the protected tool contract. |
| 2026-11-22 — [Cutover](pi/cutover.md) | Build and test the replacement, then explicitly delete the old path. No fallback or shim. Call out any deliberate cutover gap. |
| 2026-11-22 — Dan | Use Astra for real decisions; never commit `CopilotAndCodex.md`. Answer first, keep replies short, and put a legend on diagrams. |
| 2026-11-21 — [#2011](https://github.com/DanAakesen/jarvis/issues/2011), [#2012](https://github.com/DanAakesen/jarvis/issues/2012) | Prefer model judgement and deterministic checks for exact results. No new PI approvals, confirmations or guardrails except for DELETE. Banking is outside this rule. |

Add confirmed decisions here, newest first. When an entry is older than 14 days, keep a dated link to its text in Git history in the relevant [monthly index](#index-of-older-decisions). Preserve existing IDs and anchors; do not duplicate the text.

### 2026-12-07 · Route actionable intentions to ordinary Tasks

An actionable intention expressed in Chat or Voice belongs in the existing Personal or Work Tasks flow even when no due date is provided. PI can review, edit and complete that same task by its stable task identity. A casual remark creates no record. Jarvis Inbox remains for ideas or loose thoughts the owner explicitly asks to save there; existing Inbox storage and client surfaces are unchanged.

### 2026-12-07 · Retire legacy Tone and Style settings

Soul is the single editable character field for PI and Home. Response length and per-mode instructions remain separate. Migration 0128 folds only explicitly saved legacy tone/style values into Soul, rejects overflow instead of truncating, and keeps a migration-only snapshot for rollback; down removes only the unchanged folded segment so later Soul edits survive. Web Settings accepts older server responses without retired fields, and the native Settings screens already omitted those controls. Chat, Voice and morning/proactive device acceptance was confirmed by Dan on 7 December. GPT-Live still uses Foundry-owned text; its separate instruction update remains a manual owner action. This records repository behavior and owner-reported device acceptance, not a new provider smoke.

### 2026-12-07 · Investigate changes across connected sources

When a paid turn must wait, retain the underlying events. At the next eligible turn, refresh the evidence and evaluate related changes together. An earlier snapshot or an undelivered suggestion is never the decision for the new turn.

Capture provider changes independently of paid PI turns. Group pending changes under the existing wake and spend budgets. Use the same investigation instructions for Gmail, the primary Google Calendar, GitHub, Vault, permissioned location and watched X posts. PI uses the editable Proactive routine to judge live news against current priorities. Ordinary X matches only deliver a finding with its source link when useful. Preserve each watch’s delivery choice. Keep source posts out of durable storage. A question from any personal source can prompt budgeted public research on the web or a one-time X search beyond saved watches. Personal facts are reconciled against Gmail, the primary calendar and the Vault. Tibo reset alerts remain immediate. A notification should contribute a verified consequence, completed preparation or a concrete decision. The daily PI log records what was checked and why a group was sent, deferred or left quiet. This changes the December 6 digest routing for external Vault and GitHub changes.

### 2026-12-06 · Load one shared Soul on PI and Home

PI now receives the owner's character guidance as a plain-text `jarvis_soul` context block. Existing tone and style notes remain inside that block; response length and mode instructions remain separate. The default Soul gives PI a warm, direct companion voice when no owner text is saved. The Home brief uses the same saved character and style notes. This guidance cannot grant tool permissions; the kernel and tool rules remain authoritative. Chat, Voice through PI, and wakes use the shared PI context. The separate GPT-Live voice front end still needs Dan's Foundry text update. This is local implementation evidence only; no provider call or live verification was performed.


### 2026-12-06 · Collect changed facts for PI digests

A digest collects exact Vault, task, GitHub, workout and nutrition changes in the existing SQL event queue. One reservation per local digest window shares the existing Background PI limits. Exact reminders, calendar, mail and direct X delivery keep their own routing. This supersedes the November 26 GitHub and November 27 background-context decisions for these digest sources.

### 2026-12-06 · Automatically detect dictation language

Use [MAI-Transcribe-2.5](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/mai-transcribe) on the shared iPhone and Watch transcription path in Sweden Central. The backend sends no locale or language candidates. One recording produces one editable draft update. The existing managed identity authenticates to Azure Speech.

### 2026-12-06 · Recall personal context in Chat, Voice and digests

PI combines lexical and semantic Personal Memory matches for the current request, recent owner turns and About me. It gives the model source-linked results and instructions to resolve personal references with the Vault, previous conversations and live sources. Digests reuse the same retrieval over collected event summaries when the owner enables Memory. The 07:00 check-in can ask one new profile question if the owner enables it and a useful gap remains. An About me draft built from known sources stays in Chat for review before it is saved.

### 2026-12-05 · Put X monitoring in Proactive on iPhone

Manage people and topics alongside Proactive findings. Chat and Voice can look up a public X handle and add a specific interest to the same list on request. The list shows delivery and pause state. Monthly read counts and estimated spend sit in their own disclosure.
### 2026-12-05 · Share one iPhone swipe-to-reveal control

Dan chose a row that slides aside to reveal separate icons and labels. All iPhone row actions use the shared control. Full swipes just reveal the actions. A separate tap invokes the chosen action.

### 2026-12-04 · Share Factory delivery progress across platforms

Keep Queued, Coding and PR open as the first three steps. After that, follow the pull request’s repository and target branch. Checks and review can overlap, and a merge queue appears where the branch uses one. Use the same evidence in iPhone, Windows, Live Activity and Chat. Dan chose the labelled glass progress rail with the Appearance primary colour for the active stage and secondary for completed stages.

### 2026-12-03 · Refresh service health on every read

Keep the public container probe lightweight and run the authenticated subsystem checks on each Status read. Send `no-store` on both responses. iPhone requests a fresh snapshot on every open and keeps the previous one available while loading or after an error. Retained runtime and smoke evidence keeps its original timestamps.

### 3 December 2026 — One Windows app with an embedded browser

One standalone Electron application in `apps/windows` owns the desktop and floating widget. Dan chose one ongoing conversation, click activation, a separate embedded browsing session, the shared Microsoft registration, and shared iPhone Appearance. The PC bridge remains independent.

### 2026-12-03 · Use the Codex subscription for image generation

Dan selected a single subscription-backed image route. GPT-6 Luna handles image prompts and bounded tasks. GPT-6.1 Terra continues to handle ordinary Chat and interprets screenshots. GPT-6.2 Sol handles research and is the default coding worker. GPT-6.2 Astra is an explicit per-task coding choice. Voice keeps its realtime model. A failed image request reports the failure and never triggers a separately billed generation.

### 2026-12-03 · Share X interests and delivery settings

Require a description of what matters for each handle or topic. Use a single filtered X stream for all entries. The December 7 decision supersedes the original Inbox storage policy. Inbox now contains Jarvis's finding and the source link.

### 2026-12-02 · Route Windows actions to their origin

Bind Windows Chat and Voice to their originating app and tab regardless of focus. Switching desktops or profiles needs a separate request. Keep Voice sharing scoped to that tab and the grant out of both model prompts. [#2146](https://github.com/DanAakesen/jarvis/pull/2146), [#2148](https://github.com/DanAakesen/jarvis/pull/2148).

### 2026-12-01 · Share owner state; keep Maps private

Share the text draft, ordered pins, recents, note/task sorting and Appearance through the owner API. MapKit keeps resolved results on iPhone. Use the precise fix or a supplied start address; widen only explicit nearest searches. Direct location can include a street address, but passive context stays coarse. [#2143](https://github.com/DanAakesen/jarvis/pull/2143).

### 2026-12-01 · Keep results in Chat

CarPlay visuals go inline on iPhone, never replacing the live transcript. Compact native windows use one frame and manual expansion; web opens them in its workspace. Keep native call targets even with smaller symbols. [#2144](https://github.com/DanAakesen/jarvis/pull/2144).

### 2026-12-01 · Gym, cost and Status evidence

Medium Gym uses real dates for 30-day trends, seven daily step bars and a seven-day workout/energy footer. Primary marks weight, body fat and energy; secondary marks lean mass, steps and workouts. Report posted month-to-date costs, with the resource-group share in Chat. Configured services stay working between uses; only conclusive evidence clears a failure.

### 2026-11-30 · Separate clear food labels from estimates

Log a clear label when asked. For an uncertain portion, store the exact proposal and wait for a later yes. The intake receipt belongs to the originating request, so repeating it does not add another meal. [#2136](https://github.com/DanAakesen/jarvis/pull/2136).

### 2026-11-29 · CarPlay, Training and widgets

Use native car tabs and the shared Voice orb; reserve generated visuals for the phone. Pair workout count with measured workout energy, not total daily active energy. Keep installed Tasks widgets working as Upcoming and give the 30-day Gym trends one scale per metric. [#2124](https://github.com/DanAakesen/jarvis/pull/2124).

### 2026-11-27 · Background context is not a wake trigger

Use enabled Vault notes, open tasks and X only after wake admission. Keep focus in Vault `p0.md`, interests in My preferences and the routine under Advanced. The brain skill owns tool and evidence procedures. [#2118](https://github.com/DanAakesen/jarvis/pull/2118).

### 2026-11-27 · Calendar-gated background weather

Do not spend wakes on routine weather changes. Use the forecast for a qualifying calendar trip as context, not a trigger. Reserve at most one automatic attempt per Copenhagen day, including failures. [#2113](https://github.com/DanAakesen/jarvis/pull/2113).

### 2026-11-26 · GitHub is project context

Dan follows his projects directly. Keep GitHub available for lookups, but do not let its activity wake PI. [#2098](https://github.com/DanAakesen/jarvis/pull/2098).

### 2026-11-26 · iPhone information cards

Lead Factory with decisions, Usage with spend, Status with checks and Proactive with findings. One title per header and card; disclose in place. Keep the background procedure separate from personal guidance. [#2094](https://github.com/DanAakesen/jarvis/pull/2094), [#2099](https://github.com/DanAakesen/jarvis/pull/2099).

### 26 November 2026 — CarPlay shares the phone's authenticated call

Use native templates for the dashboard and active call; reuse the phone's signed-in data clients and Voice session, not a second assistant. [#2104](https://github.com/DanAakesen/jarvis/pull/2104).

### 25 November 2026 — Voice and Appearance

Fix the iPhone orb behind captions and per-call windows. Orb themes pair icon and primary accent; display mode stays independent. From 24 November, app-owned cards and controls use [one shared glass finish](ui/style-guide.md#3-glass-and-surfaces); per-card overrides change colour only.

### 24 November 2026 — iPhone dashboard and editor

Home leads with Up Next. Home and Health share translucent cards and floating chrome; navigation uses the primary accent. Calendar edits the same primary calendar used by Home, Chat and Voice. Notes uses pinned tiles and two-column folders, opens its Markdown editor with an editable table grid, and saves a folder move and content edit together. [#2071](https://github.com/DanAakesen/jarvis/pull/2071), [#2076](https://github.com/DanAakesen/jarvis/pull/2076).

### 24 November 2026 — Personal native palette

Dan chose orange and blue-cyan as independently editable defaults. Use the saved appearance preferences across
iPhone and Watch, including the neural artwork. Use the Watch Up Next card as the reference for the dashboard surfaces.

### 23 November 2026 — Use the local day boundary for capped work

Use the next Copenhagen midnight, not a fixed-hour delay, so queued work can be checked as soon as the allowance resets across daylight-saving changes.

### 23 November 2026 — PI can diagnose its backend requests

Dan approved scoped backend diagnostics in Chat and Voice. Keep other apps, device logs and raw content outside the reader; use [the log reference](reference/logs.md) for what can be correlated.

### 23 November 2026 — Resume the accepted Chat turn and verify internal TestFlight availability

Use server turn state and committed history on return to Chat; do not resend the owner message. After upload, read Apple's processing and internal beta state for the same build instead of inferring availability. [#2043](https://github.com/DanAakesen/jarvis/pull/2043).

### 23 November 2026 — iPhone entry points and Watch navigation

On iPhone, one manual entry adds one meal with kcal and optional protein grams. Omitted macros remain unknown. Log workout and Log lift belong in Home’s + menu beside Upcoming. Watch keeps its existing destinations and uses the native clock and Back area.

Use one Copenhagen-day nutrition calculation for the Today card and the assistant. Choose one daily active-energy total so iPhone and exporter data do not count the same activity twice. [#2055](https://github.com/DanAakesen/jarvis/pull/2055).

### 23 November 2026 — Scoped Azure MCP capabilities

Allow only the pinned Azure MCP leaves for inventory, scoped storage, metrics, health and workbooks. Exclude raw Log Analytics queries: the MCP identity's role union can bypass table-level controls. The separate backend identity handles bounded log reads and queue operations. See [the tool boundaries](architecture.md#tools-retries-and-failure-copy).

### 22 November 2026 — One continuous conversation and direct Settings access

Chat and Voice share one conversation, including through future compaction. Put the single Proactive suggestions switch directly in iPhone Settings. Dan approved manual kcal entry, Inbox capture and nudges, retiring the old scheduler, and Foundry administration.

### 22 November 2026 — Qualify the exact PR tree before merge ([#2038](https://github.com/DanAakesen/jarvis/pull/2038))

The author may merge after exact-head review and CI on current `main`. Deploy requires a qualification receipt for the merged tree. See the [merge procedure](agent-context.md#merge-and-release-procedure).

### 22 November 2026 — One source of truth for agents, only current key files, delete working material

`AGENTS.md` points workers to the [working agreement](../.github/copilot-instructions.md). Keep key docs current; delete finished references and leave history in Git and PRs.

### 22 November 2026 — Give Notes one title and a file inventory ([#2031](https://github.com/DanAakesen/jarvis/pull/2031))

Index file inventory separately from search chunks (`0103`) so title-only notes still list. Read pins by path. Use the leading H1 or readable filename for the one visible headline without rewriting saved Markdown. Refresh newest-first on open.

### 22 November 2026 — Keep the established PI tool names and never replay an uncertain effect ([#2033](https://github.com/DanAakesen/jarvis/pull/2033), [#2032](https://github.com/DanAakesen/jarvis/pull/2032), [#2030](https://github.com/DanAakesen/jarvis/pull/2030))

Use only `find_tools` and `call_tool` for weather, calendar and reminders. Refresh the overview in the existing conversation rather than resetting it. Keep receipts and don't replay accepted work with tool/output evidence; a retry has to fit the turn deadline.

### 22 November 2026 — Show iPhone Voice and Chat state from what actually happened ([#2034](https://github.com/DanAakesen/jarvis/pull/2034), [#2027](https://github.com/DanAakesen/jarvis/pull/2027), [#2028](https://github.com/DanAakesen/jarvis/pull/2028))

Keep draft edits off the transcript update path and preserve the reader's scroll position. Show active Voice state in Chat, keep Thinking during tool work and finish audio independently of transcript writes. The [plan](../PLAN.md) owns physical testing.

### 22 November 2026 — Recover Watch capture and show an honest reconnect ([#2029](https://github.com/DanAakesen/jarvis/pull/2029), [#2013](https://github.com/DanAakesen/jarvis/pull/2013))

Recover broken routes instead of showing a stale connection. A stop reports every response it silenced so Voice can exit Speaking. See [Watch recovery](../apps/ios/Packages/JarvisCore/Sources/JarvisCore/Watch/WatchVoiceRecovery.swift) and the [playback ledger](../apps/ios/Packages/JarvisCore/Tests/JarvisCoreTests/VoicePlaybackLedgerTests.swift).

### 22 November 2026 — Keep write effects and receipts explicit ([#2023](https://github.com/DanAakesen/jarvis/pull/2023), [#2016](https://github.com/DanAakesen/jarvis/pull/2016))

- **Decision:** Log finished calls without arguments, results or IDs. Replay requires the same `_meta` call ID, tool and arguments. Keep the first receipt for successes or `outcomeUnknown`; a distinct request still runs. A JSON-RPC ID or equal arguments alone is not enough.
- **Evidence:** [MCP fixtures](../apps/backend/src/pi/mcp.test.ts) cover repeated and uncertain writes. The [effect map](../apps/backend/src/core/tool-effects.ts) classifies calls. Keep GitHub comment receipts outside the 4,000-character text and Danish aliases searchable on the first try. Live `_meta` IDs are unverified; no new approvals.

### 22 November 2026 — Share turn ordering, cancellation and failure wording ([#2024](https://github.com/DanAakesen/jarvis/pull/2024), [#2017](https://github.com/DanAakesen/jarvis/pull/2017))

Claim the shared conversation FIFO. A waiting turn can expire before admission; Voice supersedes only its own earlier delegation. Release its grant and lock and bound provider cancellation without implying a rollback. Use shared failure copy; only a failed turn looks Failed.

### 22 November 2026 — Prove tool reach and stream contracts offline ([#2022](https://github.com/DanAakesen/jarvis/pull/2022), [#2021](https://github.com/DanAakesen/jarvis/pull/2021), [#2020](https://github.com/DanAakesen/jarvis/pull/2020), [#2004](https://github.com/DanAakesen/jarvis/pull/2004))

- Qualify registered tools and channel differences offline. Read the full Foundry stream; answer only completed client-owned calls and preserve terminal-only text.

### 22 November 2026 — Make brain work and follow-ups observable ([#2025](https://github.com/DanAakesen/jarvis/pull/2025), [#2019](https://github.com/DanAakesen/jarvis/pull/2019), [#2018](https://github.com/DanAakesen/jarvis/pull/2018), [#2014](https://github.com/DanAakesen/jarvis/pull/2014))

Failed-reminder and timed calendar events queue through source switches; code dedupes and the model judges interruption. Background PI defaults to off. Keep foreground and wake accounting separate, clean up only scratch conversations, and link a notification to its exact stored message. Feedback goes to the next otherwise due wake. [Architecture](architecture.md#proactive-wake-and-inbox-review) owns the active scheduler.

### 21 November 2026 — Delegate the whole spoken request ([#2001](https://github.com/DanAakesen/jarvis/pull/2001), [#2000](https://github.com/DanAakesen/jarvis/pull/2000), [#1997](https://github.com/DanAakesen/jarvis/pull/1997), [#1993](https://github.com/DanAakesen/jarvis/pull/1993))

- **Decision:** Use the whole open owner turn after the quiet window, store it once, and let PI finish through ordinary speech/barge-in. `offset_ms` is logged, not a transcript cutter. A new delegation or session end can supersede work.
- **Why/evidence:** Prior requests lost words at the offset and captions/state could disagree with playback. The relay fixtures use captured event shapes; natural audio and transport interruptions remain device checks.

### 21 November 2026 — Keep live agents Foundry-owned ([#1998](https://github.com/DanAakesen/jarvis/pull/1998), [#1994](https://github.com/DanAakesen/jarvis/pull/1994), [#1992](https://github.com/DanAakesen/jarvis/pull/1992))

- **Decision:** Foundry owns `jarvis-pi` instructions and `jarvis-pi-live` instructions, voice, greeting and `store`. Deploy seeds version 1, preserves owner edits and checks the technical contract. Keep `KEEP THIS BLOCK` unchanged.
- **Why/evidence:** A code-owned `store` check blocked Deploy; preserving live settings is intentional. [Provisioner tests](../.github/scripts/tests/test_pi_agent.py) are offline proof of that split, not a production readback.

### 21 November 2026 — Apple granted the CarPlay entitlement (Dan's report)

Dan reported Apple's **Voice Based Conversation** grant. Hands-free conversation is a major in-car use case. See [Apple capabilities](ios/apple-capabilities.md) for signing and device acceptance.

### 21 November 2026 — Start from tools people can actually find ([#1996](https://github.com/DanAakesen/jarvis/pull/1996), [#1999](https://github.com/DanAakesen/jarvis/pull/1999), [#2002](https://github.com/DanAakesen/jarvis/pull/2002), [#2003](https://github.com/DanAakesen/jarvis/pull/2003))

- **Decision:** Search local tools first, resolve exact names and aliases, bind activity to the owner message, and show progress without ending the turn. Diagnose harness item shape, dead streams and weather phases. Do not add a completion classifier, answer buffer, GPT-Live output gate, fresh-conversation replay or read-only default.
- **Why:** Discovery and progress belong to the same turn as the request; a second classifier or runtime would hide the failure rather than fix it.

### 20 November 2026 — Keep Memory separate and use one PI voice action path ([#1983](https://github.com/DanAakesen/jarvis/pull/1983), [#1984](https://github.com/DanAakesen/jarvis/pull/1984))

- **Decision:** Personal Memory belongs in SQL with stable identity and source history, not in a Vault bucket. GPT-Live replaces the old native voice runtime and delegates the owner turn to PI; no ordinary fallback.
- **Why/evidence:** An indexed note is not an owner fact, and the voice model must not run a second tool surface. [SQL Memory store](../apps/backend/src/database/memory-store.ts) and [PI voice relay](../apps/backend/src/voice/pi-voice.ts) show the separate stores and delegated path.

### 20 November 2026 — Store notification receipts with the result ([#1985](https://github.com/DanAakesen/jarvis/pull/1985), [#1991](https://github.com/DanAakesen/jarvis/pull/1991), [#1995](https://github.com/DanAakesen/jarvis/pull/1995), [#1986](https://github.com/DanAakesen/jarvis/pull/1986))

- **Decision:** Durable reply pushes follow the exact stored message; reminders track per-device delivery independently of schedule success. Store situation patches and follow-up outbox changes together; only current, verified evidence can ground a reach-out. Make reply previews useful without exposing credentials.
- **Why/evidence:** Retries, restarts or one device's failed delivery must not create extra messages or lose pending deliveries. Repository SQL fixtures cover durable receipts and revisioned follow-ups. APNs and device acceptance remain separate.

### 19 November 2026 — Situational state does not replace its sources ([#1964](https://github.com/DanAakesen/jarvis/pull/1964))

Model-maintained, revisioned situation can go stale; its canonical sources still own the facts.

## Open questions and proposals

The [plan](../PLAN.md#open-decisions-af) owns unresolved choices and acceptance. Provider call-ID support and live/device behavior are verification questions, not design decisions.

## Index of older decisions

<a name="p7-23-latency-evidence"></a>
<a name="catalogue-count-is-not-a-global-limit"></a>
<a name="catalogue-count-is-not-a-global-limit-22-october-2026-1204"></a>
<a name="keep-the-first-web-push-proof-dark-and-user-triggered-17-october-2026-p13-01-917"></a>
<a name="p14-35--daily-v182-unresolved-delivery-questions-19-october-2026-1095"></a>
<a name="schema-field-mapping-scope"></a>
<a name="selected-tool-packaging"></a>
<a name="favorites-query-contract"></a>

The [October index](archive/decisions-index-2026-10.md) links to P7-23, the historical tool and Daily decisions, and the numbered decisions and learnings.

<a name="daily-renamed-to-health"></a>
<a name="1517-november-2026--use-the-vault-for-loose-ends-and-keep-the-harness-built-ins"></a>
<a name="16-november-2026--keep-one-vault-layout-and-the-harness-built-ins"></a>
<a name="1819-november-2026--pi-is-the-normal-runtime-situational-state-is-not-the-source-archive-1910-1964"></a>

The [November index](archive/decisions-index-2026-11.md) links to PI runtime selection, the Daily rename, the original Inbox design and other November decisions.
