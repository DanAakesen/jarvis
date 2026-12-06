# Project plan

## Current state

### Current focus

| Priority | Outcome |
| --- | --- |
| **P0** | Every tool, whether a harness built-in or a Jarvis tool, works the same in Chat and Voice, without errors. Start with [the daily-core acceptance issue #2012](https://github.com/DanAakesen/jarvis/issues/2012). |
| **P1** | Proactive intelligence: Jarvis reaches out when a signal needs attention, with the context that makes it relevant. See [#2011](https://github.com/DanAakesen/jarvis/issues/2011). |
| **P2** | Polish and everything else. |

The iOS design-system preparation in [#2181](https://github.com/DanAakesen/jarvis/issues/2181) has U0's guard,
seeded tests, visible-component gallery inventory and baseline captures implemented locally. The baseline records 229
`JarvisDesignTokens` and 17 `JarvisPageHeaderMetrics` expressions. U0 awaits exact-head CI and macOS app compilation.
U1's pure-data theme vocabulary, SwiftUI adapter, profile resolver and baseline tests are implemented locally. Fifty-four
dead token declarations are removed; 23 iPhone files use shared page/header metrics. U2 spacing roles now cover common
padding and stack gaps across the app, with profile density consumed by migrated call sites and Home Screen widget
insets/list rows. U3 profile radius and motion reach shared surface, control, loading and selection components; OS
Reduce Motion takes precedence. U5 now has an App Group profile provider, WidgetKit/Watch profile relay and limited
native consumer support: Watch cards/orb, Live Activity internals and widget density. The owner Appearance editor/root
wiring is owned separately. U0 awaits exact-head CI and macOS app compilation. U4's full legacy inventory and golden
comparison, broad remaining screen migration, and U6/U7 are not complete; keep unrelated settings hidden until their
consumers are wired and device/leak checks are available.

These are priority ranks, not the historical phase IDs. Dan's daily core, in order: **1. Jarvis project** (issues, PRs, workers, releases), **2. Notes**, **3. Tasks**, **4. Workouts**, **5. Nutrition** when logging food (kcal logged and left today, protein still needed), **6. Banking** later (see F).

| Delivery | State |
| --- | --- |
| Model routing | Verify the subscription image result, production role settings, and retirement of the superseded deployments after cutover. |
| TestFlight **166** | Apple confirmed internal availability on 4 December for the signed iPhone build with the embedded Watch companion. Device acceptance remains open. [TestFlight build](https://github.com/DanAakesen/jarvis/actions/runs/47240359424) |
| Windows Factory progress | The signed ARM64 app was built and installed locally. The progress rail and linked evidence passed browser fixture checks. Signed-in acceptance remains open. [Factory release](https://github.com/DanAakesen/jarvis/pull/2176) |
| Mobile | Dan approved Usage, iPhone Voice CC and inline task editing on build 150. The drawer swipe passed on the iPhone simulator. Earlier device checks cover Obsidian tables, themes, Watch complications, iPhone Voice Thinking and windows, and Directions. Watch Voice testing is parked. |
| Production | The Factory release applied backend revision `0000796` from `70879e6`, passed deterministic readiness, and produced an accepted receipt before the reporting job timed out. Live model acceptance was skipped. [Deploy receipt](https://github.com/DanAakesen/jarvis/actions/runs/47237564895/artifacts/15791127638) |

### Next steps and blockers

The proactive digest has owner-scoped reservations at 10:00, 14:00 and 20:00 Copenhagen and records each admitted result. Device acceptance includes a Vault edit, a calendar change, an X alert without duplicate outreach and a personal morning update. Confirm that Proactive shows the digest result and delivery holds.

Dan confirmed the iPhone transcript follows a CarPlay call live. The revised controls and inline visuals still need an in-car check.

| Feedback | Remaining verification |
| --- | --- |
| Factory Live Activity notice | With background updates unavailable, open Chat and verify the header stays clear. Open Factory or the task detail to check where the notice appears. |
| Factory delivery progress | After the owner starts a Factory task, follow it on iPhone, Windows, the Lock Screen and Dynamic Island. Verify that only applicable GitHub stages appear, each transition lands once in the originating Chat and sends one push, and the linked PR opens from both apps. The live GitHub App review-event subscription still needs owner verification. |
| Personal context in Chat and Voice | After the backend deploy, ask about the same saved preference or project in separate Chat and Voice turns. Verify the answer and check the matching tool activity or recall log. The installed iPhone build can run both checks. |
| Shared Maps result ([#2157](https://github.com/DanAakesen/jarvis/pull/2157)) | Open a new result in iPhone Jarvis Chat, then check its map and ranked places in the same Windows conversation within five minutes. |
| People and topics on X | On iPhone, open the list from Proactive. Check add, edit, delivery, pause and monthly usage. Ask Jarvis to find a public X handle and add a specific interest. Open Proactive and check the same entry appears without duplicates. Check that Proactive Sources reflects the current X connection status. Verify phone delivery with a real matching post. |
| Pinned notes on Home and Notes | Check equal-height tiles, two-line titles and truncation. On Notes, check the gap above Recently opened with one and multiple rows of pins. Long-press a tile and check Unpin and Delete from both screens. |
| Automatic dictation | Verify two separate recordings in Danish and English from the iPhone Chat and Home and the Watch composer, with the same keyboard and phone language. Stop records audio once, then appends an editable draft. |
| Watch typing and dictation | Dan confirmed one-tap typing and removal of the intermediate screen in build 155. Verify the compact empty row and three-line draft preview on Watch, then edit and send a dictated draft. |
| Swipe actions | On Notes, Tasks, Home, Health lift history, Proactive, Activity and Workspaces, check that a full swipe just reveals options. Tap an action, reverse the swipe, and test vertical scrolling and VoiceOver. For Proactive, verify the revealed Dismiss and × move the same finding to Earlier. |
| Daily Azure cost report | Verify the push shows subscription spend for the current month and Chat also shows the Jarvis resource-group share. On the first, both totals start with the new month. |
| False monthly Azure budget alert | Verify the deployed alert uses charges from the named month and fires once at the threshold. |
| Photos linger in the iPhone composer | Check the photos appear in the outgoing bubble immediately, including on a slow upload. |
| Food logging in Chat and Voice | A clear label logged on build 155; an estimate took three replies. Verify a label for yesterday records one meal on that date and one conversational acceptance after midnight saves the estimate on its original date. Correct or remove one of two same-named meals. |
| Nutrition meal history | Expand Show more, compare the selected period with the logged meals, and verify dates, kcal, macros and pagination after editing or deleting a meal. |
| Body metric measurements | Check newest-first history in Weight, Lean mass and Body fat, including All across years. The chart reads from oldest to newest. |
| Home Screen widget titles and spacing | Check the small, medium and large layouts. Body trends should start with Weight, Factory with counts and Upcoming with a task or its empty state. Check long task titles and stale readings. |
| Generated HTML visuals in Chat | From a saved Voice result, swipe vertically inside the compact preview to scroll Chat. Expand from the ellipsis, scroll the visual and collapse it again. Check both edge fades and the slider. |
| Status header and service checks | Check one chart segment per service. Idle Foundry services and a configured idle runner should show as working. Verify a recorded failure stays visible until recovery. |
| Cross-device continuity | Verify bidirectional pin and recents changes, Notes sort, and a draft started on one device and sent on the other. Exercise simultaneous drafts before device acceptance. |
| Shared Appearance | Connect the Windows Appearance editor to the owner API. Test edits on both devices, an offline iPhone edit and an existing alternate icon during upgrade. |
| Windows Chat and Voice | **Not accepted on device.** In signed-in Windows, check that Chat steering and Voice actions stay with the originating app and tab after a focus change or reconnect. In Voice, verify an explicitly shared tab works, revoking sharing stops reads, and closing the tab does not redirect the action. |
| Apple Maps in Chat and Voice | Build 157 feedback confirms the map appeared but the returned store was distant. Verify the precise origin and local-first search against Apple Maps on iPhone, a supplied starting address, and the live answer to “Where am I?” in both Chat and Voice. |
| Usage calendar periods | Check daily bars for this month and last month, monthly bars for All, and totals by source, project and agent. |
| Chat steering and weather | Steering passed on build 155. Verify a fresh forecast for a corrected city when place lookup times out. |
| Generated windows in iPhone Chat | Dan confirmed window swiping and sliders work. Create two distinct windows in typed Chat, reopen both previews, dismiss and revisit the conversation. Check the same flow from Voice. Dan selected one native window style: compact in Chat, full screen on Expand, Close returns to the same conversation. Jarvis designs the contents. |
| Task scope | Dan confirmed the other inline task edits in build 150. Verify switching a task between Personal and Work, then reopening and filtering for it. |

1. **Daily core, Chat and Voice:** Check project status and the approved issue-to-worker flow; save a note, find it without refreshing and edit its title without changing its path; create a task, verify its reminder, then complete it; read workouts and lifts in Danish and English. On the bundle, check Training's session heart rate, daily calorie drill-down and All totals against workout energy. When logging food, save one meal and count it once. Check that foreground sync supplies active energy, then compare Nutrition Today with both channels: logged and remaining kcal, resting target, active kcal, deficit and protein still needed. Track parity in [#2012](https://github.com/DanAakesen/jarvis/issues/2012).
2. **Voice and Watch:** Dan confirmed iPhone Voice works on build 148. Dan approved the Voice caption layout on build 150. Dan confirmed Watch transcription and sending on build 148. Dan confirmed direct keyboard entry in build 155 and reported an oversized grey composer. Verify Stop returns the transcription to the compact composer and only Send submits the draft. Watch Voice remains parked; the scrolling Watch Home heading is unconfirmed.
3. **Maps:** On iPhone, ask for the nearest named shop and check that its inline map, expanded place row and Directions appear. Reopen the conversation after the lookup expires and repeat it from the card. Check that a locally available branch takes precedence over distant results. Test with Precise Location on and off. Also check the frameless Chat presentation and borderless actions menu. In Voice, drag an HTML slider and then swipe the surrounding content to switch windows.
4. **Proactive:** Verify an [ordinary Inbox follow-up](docs/inbox-loop/acceptance.md) and its device delivery separately. Save and reopen My preferences and the Advanced review routine; Advanced is **not accepted on device**. On the bundle, check **Show me fewer like this**/Undo and location freshness from Home. Check that both feedback icons show their saved state after reopening a finding. Check the morning Chat breakdown and the shorter subscription banner after the backend update. Verify no weather-only wakes, at most one forecast reservation per Copenhagen day and no reuse after changing the trip's start or destination.
5. **CarPlay and widgets:** The three tabs, Voice orb, filters and rows are visible on the head unit. Check plain-text titles and excerpts, readable deadlines, pin updates, note expansion and task completion. Test smaller controls in both mute states, reconnect, End returning to the same tab, and an expandable result inline with the phone transcript still visible. Check Upcoming order and rollover, Gym charts (including the medium layout) and missing-data states. Verify sign-out and a launch without a usable session clear widget data, including during an in-flight refresh.

**Unverified in Foundry:** a usable `_meta` call ID for replay and the live provider rate-limit cause.

### Open decisions A–F

| | Decision | Next check |
| --- | --- | --- |
| **A · decided** | PI owns scheduled reviews; the legacy slot runner is gone. The separate legacy event consumer is not the PI queue path. | Verify capture and a qualifying follow-up in production. |
| **B · decided** | Manual entry adds one meal with kcal and optional protein on iPhone. | Run the Nutrition check above. |
| **C** | Keep the same stored conversation for Chat and Voice. Foundry controls context management on this endpoint. | Revisit configurable compaction when the [Copilot harness](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/limits-quotas-regions#microsoft-copilot-harness-preview) supports it. |
| **D** | P1-5: what could be removed from the PI instructions? | Dan owns the Foundry edit and activation. Keep the `KEEP THIS BLOCK` tool contract. |
| **E** | Foundry administration is approved. | [#2009](https://github.com/DanAakesen/jarvis/issues/2009) covers instructions, versions, activation, models and deployments. Live acceptance is open. |
| **F** | Banking stays out of scope. | No banking implementation or money movement. |

## Active issue backlog

Issues stay open until the owner accepts the result, even when the implementation PR is merged. These are existing GitHub issues, not generated phase tasks. Do not create new issues for this table.

| Issue | What remains |
| --- | --- |
| [#2012](https://github.com/DanAakesen/jarvis/issues/2012), [#1967](https://github.com/DanAakesen/jarvis/issues/1967) — daily core and tools | Verify Today’s resting target, active kcal and deficit against the shared budget. Full Chat/Voice parity still needs device checks. |
| [#1988](https://github.com/DanAakesen/jarvis/issues/1988) — GPT-Live sounds and behaves like Jarvis | Whole spoken turn, relay and state fixes merged. Physical and provider acceptance open. |
| [#2011](https://github.com/DanAakesen/jarvis/issues/2011) — proactive companion | Verify a suggestion from an eligible review, its linked evidence and delivery to the device. |
| [#2005](https://github.com/DanAakesen/jarvis/issues/2005) — Notes titles | Verify an edited title in Notes, Pinned and the reader; the path and existing links stay unchanged. **Not accepted on device.** |
| [#2010](https://github.com/DanAakesen/jarvis/issues/2010) — truthful Chat status | In ordinary PI Chat, a working reply must not show Failed; check failure, cancellation and supersession separately. Verify **Test a reply** reports its selected runtime's outcome. Both are **not accepted on device**. |
| [#2111](https://github.com/DanAakesen/jarvis/issues/2111) — iPhone sidebar swipe | Check the right-edge drawer swipe and left-edge Back on iPhone. In Voice, swipe within results to page and from above to open the drawer. **Not accepted on device.** |
| [#2026](https://github.com/DanAakesen/jarvis/issues/2026) — iPhone Chat typing | Check rapid typing in a conversation with 100+ messages, focus, keyboard dismissal and draft retention. |
| [#2007](https://github.com/DanAakesen/jarvis/issues/2007) — Proactive switch | Settings and Proactive still show the same switch. Keep it only in Settings, then verify persistence and wake behaviour on iPhone. |
| [#2008](https://github.com/DanAakesen/jarvis/issues/2008) — iPhone Voice controls | Thinking and windows are confirmed; Dan approved the caption layout in build 150. Reconnect and long-caption scrolling still need device checks. |
| [#2006](https://github.com/DanAakesen/jarvis/issues/2006) — Watch reliability | Transcription after Stop passed on device. Opening the draft editor and correcting text still need device verification. Call startup, playback and recovery are **not accepted on device**; call testing is parked. |
| [#1971](https://github.com/DanAakesen/jarvis/issues/1971) — incremental refresh, search and delivery | `repo_read` reads GitHub's default branch without waiting for MCP discovery. Chat counts streamed bytes incrementally. Gmail refreshes unread membership and reuses headers; Calendar pagination keeps the original query. Neither uses a cursor across polls. |
| [#2009](https://github.com/DanAakesen/jarvis/issues/2009) — Foundry administration | Ask “show my Foundry agents”, then read the serving version and its model. Verify a version change on a test agent when authorized. |
| [#1972](https://github.com/DanAakesen/jarvis/issues/1972), [#1973](https://github.com/DanAakesen/jarvis/issues/1973) — verified dead code | Open. No broad deletion until the replacement and relevant contracts are qualified. |

## Phase task tracking

Check open PRs, GitHub issues and Git history before assigning the next unused P15 task ID.

Use the table for active numbered work. `Complete` means task delivery, not physical acceptance. Keep any remaining device checks in the backlog above; completed tasks are in GitHub and Git history.

| ID | Issue | Task | Acceptance criteria | Depends on | Status |
| --- | --- | --- | --- | --- | --- |

[Plan status](.github/workflows/plan-status.yml) reconciles only numbered rows. On a plan push or manual run it creates issues for new IDs and resolves `Depends on` by issue title against **all** GitHub issues, including closed ones. Never reuse an ID. Keep the Issue/Status columns and issue checklist links to [Development workflow](docs/agent-context.md#development-workflow), [Start a task](docs/agent-context.md#start-a-task) and [Finish a task](docs/agent-context.md#finish-a-task) intact.

## Windows app

Windows implements the live widget and desktop in `apps/windows`. The [parity inventory](apps/windows/desktop-parity.md) tracks the iPhone scope. Windows sign-in survived a restart. Production reads and navigation passed on 2 December. Backend release `0b81f3ed2` negotiated Windows origin. The portable package passed signed-in read checks and simulated media tests. Remaining acceptance includes real cross-device writes, hosted decisions, spoken Voice, physical capture and notification delivery. Cold notifications and iPhone-only hardware integrations remain open.
