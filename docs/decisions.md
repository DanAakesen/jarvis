# Decisions

Read [PRODUCT.md](../PRODUCT.md) for requirements and [PLAN.md](../PLAN.md) for what to do next. Merged code and offline fixtures are not live provider or physical-device acceptance.

## Standing rules

Windows Chat uses a separate embedded browser session. A tab-specific request follows the tab that originated it across focus changes. Switching to another desktop or browser profile requires a separate request.

| Date and source | Rule |
| --- | --- |
| 2026-12-01 — CarPlay Voice visuals | An ordinary request to show a visual uses the workspace. From CarPlay it appears inline in iPhone Chat with manual expansion. Small adaptive call symbols leave the native touch targets intact. |
| 2026-12-01 — Phone and Windows continuity | Share the everyday Chat text draft, ordered note and task pins, recent note opens and sorting. Manual folder ordering already uses the Notes API. |
| 2026-12-01 — Shared Appearance | Store all existing iPhone Appearance choices in the owner profile. Windows reads the same preset catalogue, defaults and overrides and writes changes through the same settings API. |
| 2026-12-01 - Medium Gym widget | Show Daily steps below Body fat and give workout count and workout active kcal a shared rolling seven-day period. Body trend lines span the first through last measured date in the 30-day window, preserving the intervals between readings. Weight, Body fat and workout kcal use the primary theme color. Lean mass, Daily steps and workouts use secondary. |
| 2026-12-01 - Generated windows on iPhone | Native Chat keeps a compact preview with Expand and Close. Jarvis lays out the content on a transparent page so the window is framed once. Web Chat opens generated windows in the browser workspace on phones, tablets and desktops. |
| 2026-12-01 - Daily Azure cost report | Show posted month-to-date subscription spend each morning and the rg-jarvis share in Chat. Reset both periods on the first of each month. |
| 2026-12-01 - Service status | Treat configured Foundry services and the runner as working between uses. Only a conclusive result can clear a reported runtime failure. |
| 2026-11-25 — Dan’s Voice layout | Keep the iPhone orb fixed behind captions and generated windows. Window selection belongs to one call; its results remain in Chat. |
| 2026-11-25 — Dan’s orb themes | Orange, Red, Teal and Violet pair an iPhone icon with its primary accent. Display mode (System, Light or Dark) is independent on iPhone and web. Card glow follows Primary, Secondary or a custom colour across all dashboard cards. |
| 2026-11-24 — Dan’s Appearance decision | Every app-owned native card and control inherits one configurable glass finish. Per-card overrides change colour only. See the [material ownership rule](ui/style-guide.md#3-glass-and-surfaces). |
| 2026-12-01 — Apple Maps and current location | Use on-device MapKit for Chat and Voice. Keep map data temporarily on iPhone, save the owner’s lookup and hand navigation to Apple Maps. Maps uses the precise phone fix and checks the 10 km area before widening an explicit nearest search. Direct location questions can return a street address or coordinates to Chat and Voice. Passive context stays coarse. A supplied origin works with location permission denied. [Apple’s Maps terms, Attachment 6](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/). |
| 2026-11-22 — Dan, [#2009](https://github.com/DanAakesen/jarvis/issues/2009) | Jarvis may administer Foundry instructions, versions, activation, models and deployments at Dan’s request. Preserve the protected backend tool contract. |
| 2026-11-21 — Dan, recorded in [#2011](https://github.com/DanAakesen/jarvis/issues/2011) and [#2012](https://github.com/DanAakesen/jarvis/issues/2012) | Do not add PI approvals, confirmations or guardrails except for DELETE actions. Prefer model judgement; use deterministic logic for exact results. Keep banking outside that ruling until Dan decides its policy. |
| 2026-11-22 — PI migration direction reaffirmed, [cutover checklist](pi/cutover.md) | Build and test the replacement, then delete the old path in an explicit final phase. No fallback, dual path or shim. A deliberate short break is acceptable if called out. |
| 2026-11-22 — Dan's owner handoff; [cost and safety](agent-context.md#cost-and-safety) | No paid or live tests, including `measure_pi`, provider/model smoke, Foundry probes and benchmarks, without approval of the exact command. Ask before adding cost. |
| 2026-11-22 — Dan's owner handoff; [merge procedure](agent-context.md#merge-and-release-procedure) and [CI](../.github/workflows/ci.yml) | Keep related work in fewer, larger issues and PRs. Open only review-ready PRs, not placeholders. Require independent exact-head review and green exact-head CI. High findings block; Mediums become fixes or tracked follow-ups. |
| 2026-11-22 — Dan's owner handoff | Work locally. Cloud sandboxes are billed; do not open one unless Dan approves. Workers use `gpt-6.2-sol` at the highest reasoning effort. |
| 2026-11-22 — Dan's owner handoff | Consult Astra on real decisions. `CopilotAndCodex.md`, Astra's advice file, exists only on Dan's machine. Never commit it. |
| 2026-11-22 — Dan's owner handoff | Do not ask Dan to test before the build lands or retest a fix in flight. Once shipped, name the build and give exact checks in daily-core order. |
| 2026-11-22 — Dan's owner handoff | Answer first, keep replies very short and put a legend on diagrams. |

## Decisions of the last 14 days

Add confirmed decisions here, newest first. When an entry is older than 14 days, keep a dated link to its text in Git history in the relevant [monthly index](#index-of-older-decisions). Preserve existing IDs and anchors; do not duplicate the text.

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

### 18–19 November 2026 — PI is the normal runtime; situational state is not the source archive ([#1910](https://github.com/DanAakesen/jarvis/pull/1910), [#1964](https://github.com/DanAakesen/jarvis/pull/1964))

Use PI for Chat and Voice and keep isolated tests separate. One engine prevents drift. Model-maintained, revisioned situation can go stale; its canonical sources still own the facts. Use the [cutover checklist](pi/cutover.md) before deleting legacy paths.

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

The [November index](archive/decisions-index-2026-11.md) links to the Daily rename, the original Inbox design and other November decisions.

## Windows app

One standalone Electron application in `apps/windows` owns the desktop and floating widget. Dan chose one ongoing conversation, click activation, a separate embedded browsing session, the shared Microsoft registration, and shared iPhone Appearance. The PC bridge remains independent.
