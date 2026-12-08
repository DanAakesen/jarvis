# Project plan

## Current state

### Current focus

| Priority | Outcome |
| --- | --- |
| **P0** | Every tool, whether a harness built-in or a Jarvis tool, works the same in Chat and Voice, without errors. Use the daily-core device checks below. |
| **P1** | Proactive intelligence: Jarvis reaches out when a signal needs attention, with the context that makes it relevant. See [#2182](https://github.com/DanAakesen/jarvis/issues/2182). |
| **P2** | Polish and everything else. |

The Jarvis Inbox and PI working records share the existing Azure SQL database. The importer and owner isolation have passed a disposable SQL Server test. Production cutover and cleanup require the deployed importer’s verification receipt. Obsidian’s Personal and Work task lists continue to back the Tasks feature.

[#2181](https://github.com/DanAakesen/jarvis/issues/2181) adds the iOS style guard, theme spec, shared UI consumers
and component gallery. The owner Appearance registry supplies Basic and Advanced fields. The iPhone app resolves
native spacing, corners and motion, with the shared profile applied to supported Watch, widget and Live Activity
surfaces. Simulator gallery fixtures exercise corner and density extremes, motion, light/dark, Reduce Transparency
and accessibility text. Settings uses the shared page chrome for its header, footer and background while keeping its navigation stack. Shared explicit sheet detents, state layouts and native loading indicators are in use. The release PR
records the component catalogue and 58 preserved feature-local metrics. Shared size roles now supply the 44 pt hit target
and 20 pt glyph size. Chat, Voice, Health, Factory, Notes, Settings and Workspaces use profile spacing in their standard
stacks and insets. Watch, Home Screen widgets and the Live Activity also use the shared layout components for
the corresponding spacing roles. Shared theme roles and feature-owned metrics replace the global iOS design token enum.
The design guard has no remaining baseline allowances in its current scope. Remaining role, list/form and custom loading
layout migrations, the full appearance comparison, and physical iPhone and Watch acceptance stay open.
The Watch build workflow captures ten iPhone destinations with the same synthetic data at the light, compact,
zero-radius and dark, spacious, 24 pt radius extremes. The light captures also exercise accessibility text and
Reduce Transparency.

These are priority ranks, not the historical phase IDs. Dan's daily core, in order: **1. Jarvis project** (issues, PRs, workers, releases), **2. Notes**, **3. Tasks**, **4. Workouts**, **5. Nutrition** when logging food (kcal logged and left today, protein still needed), **6. Banking** later (see F).

| Delivery | State |
| --- | --- |
| Model routing | Verify the subscription image result, production role settings, and retirement of the superseded deployments after cutover. |
| TestFlight **172** | Apple confirmed internal availability on 6 December at 16:00 Copenhagen. Source `1359785f` contains the signed iPhone build, embedded Watch companion and verified CarPlay entitlement. Device acceptance remains open. [Signed upload](https://github.com/DanAakesen/jarvis/actions/runs/47662432657) · [Apple receipt](https://github.com/DanAakesen/jarvis/actions/runs/47664191588) |
| Jarvis desktop app | The signed ARM64 app update is installed locally and takes effect the next time Jarvis opens. The Factory progress rail and About me editor passed browser fixture checks. Signed-in acceptance remains open. [December release](https://github.com/DanAakesen/jarvis/pull/2186) |
| Mobile | Dan approved Usage, iPhone Voice CC and inline task editing on build 150. The drawer swipe passed on the iPhone simulator. Earlier device checks cover Obsidian tables, themes, Watch complications, iPhone Voice Thinking and windows, and Directions. Watch Voice testing is parked. |
| Production | The [Deploy runs on `main`](https://github.com/DanAakesen/jarvis/actions/workflows/deploy.yml?query=branch%3Amain) show the latest release result and any failed run. A successful Deploy that is not superseded has passed deterministic runtime readiness, including the latest scheduled Vault Mirror execution when the mirror is enabled. #2200, #2201 and #2207 merged after TestFlight 172's source `1359785f`; the Deploy for #2201 failed and later successful Deploys superseded it. The 6 December manual Proactive check verified Vault retrieval and decision logging and chose silence. Device delivery still needs acceptance. |

### Next steps and blockers

Connected-source PI acceptance requires an ordinary provider change to reach the background queue, a decision referencing the changed records, a stored chat message when appropriate and a push receipt. For X, verify one ordinary match stays quiet and another produces a useful finding with its original link in the selected destination. Check that the input post was never written to SQL or the Vault. Verify that PI reconciles a dated Vault task with its Gmail correspondence and primary calendar. For an unresolved owner choice found in priorities, notes or tasks, verify PI retrieves the owner's criteria, compares named candidates using current primary evidence, and revisits only after a material source change or due watch; include one bounded public X search when it could change the decision and verify the post itself is not retained. A public question raised by a note, task or priority can use the web or a targeted X lookup outside saved watches. Verify delivery of a useful finding with the original source link and independent immediate delivery of a Tibo reset. Separately verify background delivery of a significant location change on a physical iPhone with permission.

The proactive digest reuses a nearby scheduled wake or reserves one owner turn at 10:00, 14:00 or 20:00 Copenhagen. Its status records the latest review and delivery outcome; ordinary Background PI outreach also reports sent, quiet or a bounded hold reason. For a material P0 edit, match its Git blob to the queued event, Chat message and APNs receipt. Check that the message contributes a finding beyond the edit and that its source supports the claim. Device acceptance includes a Vault edit, a calendar change, an X alert without duplicate outreach and a personal morning update. Confirm that Proactive shows the digest result, outreach outcome and delivery holds. Daily reflection runs at 21:00 Copenhagen under the same proactive cap and turn allowance. Compare About me history and the latest review time after a regular run.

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
| Calendar editing and recurrence | Tap an event in iPhone Day and Week views. Check save and delete for a single occurrence and an entire series. Create a repeating event and select Ends → On date without changing the displayed date. Use a disposable event for these checks. |
| Watch typing and dictation | Dan confirmed one-tap typing and removal of the intermediate screen in build 155. Verify the compact empty row and three-line draft preview on Watch, then edit and send a dictated draft. |
| Swipe actions | The iPhone simulator shows a transparent Notes action tray with the row outline ending beside it. On Notes, Tasks, Home, Health lift history, Proactive, Activity and Workspaces, check that a full swipe just reveals options. Tap an action, reverse the swipe, and test vertical scrolling and VoiceOver. For Proactive, verify the revealed Dismiss and × move the same finding to Earlier. |
| Daily Azure cost report | Verify the push shows subscription spend for the current month and Chat also shows the Jarvis resource-group share. On the first, both totals start with the new month. |
| Plain-text push bodies ([#2228](https://github.com/DanAakesen/jarvis/issues/2228)) | After the backend deploy, trigger a proactive message containing a Markdown link and a long text. Verify the iPhone alert shows the link label with no URL or Markdown marks, long text ends at a word with `…`, and Chat still shows the link. |
| False monthly Azure budget alert | Verify the deployed alert uses charges from the named month and fires once at the threshold. |
| Photos linger in the iPhone composer | Check the photos appear in the outgoing bubble immediately, including on a slow upload. |
| Food logging in Chat and Voice | A clear label logged on build 155; an estimate took three replies. Verify a label for yesterday records one meal on that date and one conversational acceptance after midnight saves the estimate on its original date. Correct or remove one of two same-named meals. |
| Nutrition meal history | Expand Show more, compare the selected period with the logged meals, and verify dates, kcal, macros and pagination after editing or deleting a meal. |
| Body metric measurements | Check newest-first history in Weight, Lean mass and Body fat, including All across years. The chart reads from oldest to newest. |
| Home Screen widget titles and spacing | Check the small, medium and large layouts. Body trends should start with Weight, Factory with counts and Upcoming with a task or its empty state. Check long task titles and stale readings. |
| Generated HTML visuals in Chat | From a saved Voice result, swipe vertically inside the compact preview to scroll Chat. Expand from the ellipsis, scroll the visual and collapse it again. Check both edge fades and the slider. |
| Status header and service checks | Check one chart segment per service. Idle Foundry services and a configured idle runner should show as working. Verify a recorded failure stays visible until recovery. |
| Cross-device continuity | Verify bidirectional pin and recents changes, Notes sort, and a draft started on one device and sent on the other. Exercise simultaneous drafts before device acceptance. |
| Shared Appearance | Test Appearance edits on iPhone and Windows, an offline iPhone edit and an existing alternate icon during upgrade. |
| Windows Chat and Voice | **Not accepted on device.** In signed-in Windows, check that Chat steering and Voice actions stay with the originating app and tab after a focus change or reconnect. In Voice, verify an explicitly shared tab works, revoking sharing stops reads, and closing the tab does not redirect the action. |
| Apple Maps in Chat and Voice | Build 157 feedback confirms the map appeared but the returned store was distant. Verify the precise origin and local-first search against Apple Maps on iPhone, a supplied starting address, and the live answer to “Where am I?” in both Chat and Voice. |
| Usage calendar periods | Check daily bars for this month and last month, monthly bars for All, and totals by source, project and agent. |
| Chat steering and weather | Steering passed on build 155. Verify a fresh forecast for a corrected city when place lookup times out. |
| Generated windows in iPhone Chat | Dan confirmed window swiping and sliders work. Create two distinct windows in typed Chat, reopen both previews, dismiss and revisit the conversation. Check the same flow from Voice. Dan selected one native window style: compact in Chat, full screen on Expand, Close returns to the same conversation. Jarvis designs the contents. |
| Task scope | Dan confirmed the other inline task edits in build 150. Verify switching a task between Personal and Work, then reopening and filtering for it. |

1. **Daily core, Chat and Voice:** Check project status and the approved issue-to-worker flow; save a note, find it without refreshing and edit its title without changing its path; create a task, verify its reminder, then complete it; read workouts and lifts in Danish and English. On the bundle, check Training's session heart rate, daily calorie drill-down and All totals against workout energy. When logging food, save one meal and count it once. Check that foreground sync supplies active energy, then compare Nutrition Today with both channels: logged and remaining kcal, resting target, active kcal, deficit and protein still needed. Record the device results for both channels.
2. **Voice and Watch:** Dan confirmed iPhone Voice works on build 148. Dan approved the Voice caption layout on build 150. Dan confirmed Watch transcription and sending on build 148. Dan confirmed direct keyboard entry in build 155 and reported an oversized grey composer. Verify Stop returns the transcription to the compact composer and only Send submits the draft. Watch Voice remains parked; the scrolling Watch Home heading is unconfirmed.
3. **Maps:** On iPhone, ask for the nearest named shop and check that its inline map, expanded place row and Directions appear. Reopen the conversation after the lookup expires and repeat it from the card. Check that a locally available branch takes precedence over distant results. Test with Precise Location on and off. Also check the frameless Chat presentation and borderless actions menu. In Voice, drag an HTML slider and then swipe the surrounding content to switch windows.
4. **Proactive:** Verify an [ordinary Inbox follow-up](docs/inbox-loop/acceptance.md) and its device delivery separately. Save and reopen About me and the Advanced review routine; Advanced is **not accepted on device**. On the bundle, check **Show me fewer like this**/Undo and location freshness from Home. Check that both feedback icons show their saved state after reopening a finding. Check the daily Azure cost breakdown in Chat and the shorter subscription banner after the backend update. Verify no weather-only wakes, at most one forecast reservation per Copenhagen day and no reuse after changing the trip's start or destination.
5. **CarPlay and widgets:** The three tabs, Voice orb, filters and rows are visible on the head unit. Check plain-text titles and excerpts, readable deadlines, pin updates, note expansion and task completion. Test smaller controls in both mute states, reconnect, End returning to the same tab, and an expandable result inline with the phone transcript still visible. Check Upcoming order and rollover, Gym charts (including the medium layout) and missing-data states. Verify sign-out and a launch without a usable session clear widget data, including during an in-flight refresh.

**Unverified in Foundry:** a usable `_meta` call ID for replay and the live provider rate-limit cause.

### Open decisions A–F

| | Decision | Next check |
| --- | --- | --- |
| **A · decided** | PI owns scheduled reviews; the legacy slot runner is gone. The separate legacy event consumer is not the PI queue path. | Verify capture and a qualifying follow-up in production. |
| **B · decided** | Manual entry adds one meal with kcal and optional protein on iPhone. | Run the Nutrition check above. |
| **C · decided** | Chat and Voice share one stored conversation, including through compaction. Foundry controls context management on this endpoint. | Compaction timing and method stay open. Revisit configurable compaction when the [Copilot harness](https://learn.microsoft.com/en-us/azure/foundry/agents/concepts/limits-quotas-regions#microsoft-copilot-harness-preview) supports it. |
| **D** | What could be removed from the PI instructions? | Dan owns the Foundry edit and activation. Keep the `KEEP THIS BLOCK` tool contract. |
| **E · decided** | Jarvis may administer Foundry at the owner's request. | [#2009](https://github.com/DanAakesen/jarvis/issues/2009) (closed) covered instructions, versions, activation, models and deployments. Live acceptance is open. |
| **F** | Banking is deferred until Dan sets the approval rules. | No banking implementation or money movement. |

## Active issue backlog

This table tracks open GitHub issues. Device checks for previously closed issues are listed above.

| Issue | What remains |
| --- | --- |
| [#2181](https://github.com/DanAakesen/jarvis/issues/2181) — shared iOS theme and components | Complete the remaining token, role, list/form and loading migrations. Compare Appearance extremes across screens and verify on iPhone and Watch. |
| [#2182](https://github.com/DanAakesen/jarvis/issues/2182) — personal and proactive Jarvis (umbrella for #2183, #2184 and #2185) | The owner confirmed personal context retrieval in Chat and in Voice on the installed iPhone app on 7 December. Device receipts include the 6 December morning push and a 7 December priority edit that led to public research and a relevant finding. The revised morning preparation, an ordinary Loose Ends follow-up, first Vault map creation and post-acceptance cleanup still require verification. [Device report](https://github.com/DanAakesen/jarvis/issues/2182#issuecomment-7480624056) |
| [#2183](https://github.com/DanAakesen/jarvis/issues/2183) — one Soul across Chat, Voice, wakes and Home | Soul is the single editable character field, and the retired Tone and Style values were folded into it. It reaches Chat, Voice through PI, wakes and the Home brief, and History restores earlier versions. Dan confirmed Chat, Voice and morning behavior on 7 December. The issue's acceptance list stays open. The GPT-Live companion instruction update shipped in Foundry as `jarvis-pi-live` version 17 and the 6 December production readback recorded it at 100% traffic; today's serving version was not rechecked. Dan owns the edit and activation of the Foundry-owned PI instruction text (decision D). |
| [#2184](https://github.com/DanAakesen/jarvis/issues/2184) — About me, memory and recall | About me, fused recall over Personal Memory and the 21:00 Copenhagen reflection are in the repository. Dan confirmed personal context retrieval in Chat and Voice on 7 December. Compare About me history and the latest review time after a regular run, and verify the first Vault map creation. |
| [#2185](https://github.com/DanAakesen/jarvis/issues/2185) — change digest and companion routine | The change digest and the sent, quiet and held outreach outcomes in Proactive are in the repository. A held outcome now ends with a fixed refusal code, and a new-mail wake that cites the mail by its printed reference is accepted ([#2227](https://github.com/DanAakesen/jarvis/issues/2227)); after the next deploy, read `holdCode` in `pi.brain_run` for any held mail wake. Device acceptance covers a Vault edit, a calendar change, an X alert without duplicate outreach, the 07:00 opener and an ordinary Loose Ends follow-up. A GitHub pull request should reach Dan only when it is relevant. |
| [#2223](https://github.com/DanAakesen/jarvis/issues/2223) — notify after autonomous durable changes | Code and offline tests are in [#2219](https://github.com/DanAakesen/jarvis/pull/2219); the SQL store contract runs in hosted CI only. Receipts are declared per tool, written ahead of the external write, honest when an outcome is unknown, retried with a limit, and pushed with a generic title at once, at any hour. Acceptance: a background calendar change produces one Chat message and one push, a conflict or no-op produces none, and a restart between the write and the message still tells Dan once without repeating the change. Reserving a daily slot for the 07:00 check-in is the next, separate task. |
| [#2225](https://github.com/DanAakesen/jarvis/issues/2225) — owner events before background noise | Implemented in the repository: owner-class events are claimed first, background-only wakes are paced through the day (`floor((allowed − scheduled runs ahead − owner reserve) × share of the day elapsed)`, so none right after the reset and no turn taken from the 07:00, 18:00 and 21:00 runs or from a small reserve for a later owner event), a refused background wake still wakes for the next due owner event, watch or later-due event, a due timer review is never paced, and mail and Calendar echoes no longer wake PI (a changed description, meeting link or attendee response does). The owner reserve follows the daily turn setting; making it editable is left to [#2229](https://github.com/DanAakesen/jarvis/issues/2229). Remaining: confirm on production that the next owner mail is acted on within 2 hours and that background events are drained by the scheduled runs. A failed CI `workflow_run` is not identifiable yet (no default-branch field), so only a failed Deploy and a failed default-branch check run count as urgent GitHub events. |
| [#2238](https://github.com/DanAakesen/jarvis/issues/2238) — repository events out of the proactive queue | Implemented in the repository: GitHub repository events are no longer queued for PI unless `repositoryEvents` is switched on in the Proactive settings (default off), and pending `github` events are closed at start-up without a turn. Remaining: after deploy, confirm on production that the queue stops filling with repository events and the backlog is closed (`rule: repository_events_off`). No screen shows the switch yet. Bringing repository events back through the scored priority policy is part of [#2229](https://github.com/DanAakesen/jarvis/issues/2229). |
| [#2198](https://github.com/DanAakesen/jarvis/issues/2198) — retire Routines and Present, Away and On the move modes | Backlog planning. Deliver a removal plan with a dependency inventory across the clients and backend, a rollout order for independently updated clients and acceptance tests. The editable Proactive routine, scheduled reviews and calendar recurrence stay. Both legacy features still exist; implementation needs a separate start. |
| [#2199](https://github.com/DanAakesen/jarvis/issues/2199) — client-owned settings and business logic | Backlog planning. Deliver a source-linked inventory of settings and rules that iPhone, web and Windows own, and a prioritized plan to move them to the backend and API with parity tests. It depends on #2198 so retired features are not migrated. |
| [#2210](https://github.com/DanAakesen/jarvis/issues/2210) — reconcile documentation and skills | Three pull requests reconcile the repository documents and skills with the code: the process docs and skills ([#2211](https://github.com/DanAakesen/jarvis/pull/2211), merged), the product, plan, design and Windows docs, and the architecture, decisions and operations docs. The issue closes after all three merge. |

## Phase task tracking

Check open PRs, GitHub issues and Git history before assigning the next unused P15 task ID.

Use the table for active numbered work. `Complete` means task delivery, not physical acceptance. Keep any remaining device checks in the backlog above; completed tasks are in GitHub and Git history.

| ID | Issue | Task | Acceptance criteria | Depends on | Status |
| --- | --- | --- | --- | --- | --- |

[Plan status](.github/workflows/plan-status.yml) reconciles only numbered rows. On a plan push or manual run it creates issues for new IDs and resolves `Depends on` by issue title against **all** GitHub issues, including closed ones. Never reuse an ID. Keep the Issue/Status columns and issue checklist links to [Development workflow](docs/agent-context.md#development-workflow), [Start a task](docs/agent-context.md#start-a-task) and [Finish a task](docs/agent-context.md#finish-a-task) intact.

## Windows app

Windows implements the live widget and desktop in `apps/windows`. The [parity inventory](apps/windows/desktop-parity.md) tracks the iPhone scope. Windows sign-in survived a restart. Production reads and navigation passed on 2 December. Backend release `0b81f3ed2` negotiated Windows origin. The portable package passed signed-in read checks and simulated media tests. Remaining acceptance includes real cross-device writes, hosted decisions, spoken Voice, physical capture and notification delivery. Cold notifications and iPhone-only hardware integrations remain open.
