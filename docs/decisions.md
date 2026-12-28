# Decisions

Read [PRODUCT.md](../PRODUCT.md) for requirements and [PLAN.md](../PLAN.md) for what to do next. Merged code and offline fixtures are not live provider or physical-device acceptance.

## Standing rules

| Date and source | Rule |
| --- | --- |
| 2026-12-13 — Owner ([#2296](https://github.com/DanAakesen/jarvis/issues/2296)) | Notification sound is out of scope for good. The owner controls sound on his phone; nothing in Jarvis chooses, changes or offers a setting for it, no design draws it, and nobody asks him about it. |
| 2026-12-13 — Owner ([#2527](https://github.com/DanAakesen/jarvis/issues/2527)) | A fix to something that should reach the owner counts only when a real event has reached the owner's phone. Tests alone do not close such an issue. |
| 2026-12-12 — [#2471](https://github.com/DanAakesen/jarvis/issues/2471) | Work in area rounds (one round issue and one `round/<area>-<round issue number>` branch per area; no PR per fix). Fast iPhone CI lane on every PR push (app compile, `JarvisCore`, design guard, view-type catalogue `--check`, icon checks and single-Simulator view-type size guard); full tap-through and Pro/Pro Max pictures only on demand (`gh workflow run ios-ci.yml --ref <branch> -f full=true`) and nightly on `main`. Cut TestFlight from the round branch before merge (`gh workflow run ios-testflight.yml --ref round/<name> -f branch=round/<name>`); `ios-testflight` allows only `main` and `round/*`, and developers never change `ios-testflight.yml` or its scripts on a round branch. Fixes stay unproven until tested on the owner's phone. Independent review only for data, sign-in, deploy, money and PI-critical changes, running alongside checks. |
| 2026-11-22 — [Factory and release rules](agent-context.md#merge-and-release-procedure) | Fewer, review-ready PRs. Green **CI result** (and independent review where required) for the exact head; fix High findings and fix or track Mediums. Name the build and daily-core checks in order when reporting device acceptance. |
| 2026-11-22 — [Cost rules](agent-context.md#cost-and-safety) | Work locally. Get approval for costs and the exact command for paid or live tests. Development workers run locally on GitHub Copilot with Claude Sonnet 5.5 at extra-high reasoning effort. |
| 2026-12-08 — [#2241](https://github.com/DanAakesen/jarvis/issues/2241) | Few well-chosen backend tests; extend an existing file before adding one; no duplicate cases; no test calls a paid model or Foundry agent or a real outbound host; never run the whole backend suite locally ([details](#2026-12-08--backend-tests-fake-time-no-real-network-few-tests)). |
| 2026-11-22 — [#2009](https://github.com/DanAakesen/jarvis/issues/2009) | At the owner's request, Jarvis may administer Foundry. Preserve the protected tool contract. |
| 2026-11-22 — [Cutover](pi/cutover.md) | Build and test the replacement, then explicitly delete the old path. No fallback or shim. Call out any deliberate cutover gap. |
| 2026-11-22 — Dan | Use Astra for real decisions; never commit `CopilotAndCodex.md`. Answer first, keep replies short, and put a legend on diagrams. |
| 2026-11-21 — [#2011](https://github.com/DanAakesen/jarvis/issues/2011), [#2012](https://github.com/DanAakesen/jarvis/issues/2012) | Prefer model judgement and deterministic checks for exact results. No new PI approvals, confirmations or guardrails except for DELETE and the approvals Dan keeps: calendar changes, Windows PC control, Foundry model deployment changes, and saving a nutrition estimate, which stays a proposal until he confirms it ([details](#2026-12-07--local-development-workers-orchestrator-merge-and-approvals-that-stay)). Banking is outside this rule. |

## Decisions of the last 14 days

Add confirmed decisions here, newest first. When an entry is older than 14 days, keep a dated link to its text in Git history in the relevant [monthly index](#index-of-older-decisions). Preserve existing IDs and anchors; do not duplicate the text.

### 2026-12-28 · Increase Luna capacity within the existing quota ([#2896](https://github.com/DanAakesen/jarvis/pull/2896))

Repeated provider rate limits interrupted background runs even after smaller tool searches and timely retries. With the owner's approval, allocate 300 GlobalStandard units to the shared `gpt-6-luna` deployment, up from 50. Use existing quota and keep the model version, deployment type, output settings, retry policy, monthly budgets and daily turn allowance unchanged. Completing more work can use more of the existing budget.

### 2026-12-28 · Give PI time to act and keep repeated tool searches small ([#2893](https://github.com/DanAakesen/jarvis/pull/2893))

Check an eligible event again when it enters its last hour, even if an earlier assessment failed. Use the same rule for a timely X check when claiming work and reserving the turn. A vault watch due at the same time can run alongside it. Count the X check once and preserve spending limits, spacing and urgency conditions.

Two live runs hit the provider's token rate limit. Tool discovery accounted for 50% and 61% of their tool result bytes. Within one direct background run, keep the first full tool definition in the request and refer back to it only when the name and definition match exactly. Preserve changed definitions, warnings, order and earlier responses. Chat and Voice keep their existing behaviour.

Offline examples reduced discovery bytes by 41–42% for overlapping searches. Distinct searches stayed the same size. A simulated provider rejection became one completed action. Measure real input tokens and completed actions after release. Tool result sizes are recorded before this reduction.

### 2026-12-27 · Keep useful Home insights and pace routine PI work ([#2891](https://github.com/DanAakesen/jarvis/pull/2891))

This supersedes the 9 December decision to remove pacing. The daily spending allowance for background work stays in place. Routine work now also draws from turns released throughout the day. The `paced` outcome means the next turn is still to come.

Pace ordinary PI work using recorded turns and reserve room for manual Home refresh. Preserve urgent work. Retry only the rejected request within its deadline and budget. Keep completed tool work and useful staged Home items when later work fails. Reconcile current dismissals, ratings and publication state before saving, including when a quiet refresh races PI. Carry the selected Home reference into Chat and verify it against the current item.

Use the direct wake request format for priority scoring and validate completed model scores. Distinguish fallback from model scoring in diagnostics. Leave the saved instructions, models, settings and spending limits unchanged.

### 2026-12-27 · Reuse a verified Windows app launch during dictation ([#2890](https://github.com/DanAakesen/jarvis/pull/2890))

For an eligible request to open an app and write text, select the app and the exact words together. If the words remain uncertain, pass the verified open result to PI. Keep the same document, foreground, interruption and timeout checks. Suppress a repeated Voice confirmation only for the same verified action and turn.

The observed gap between the verified launch and the input command was 23.817 seconds. The input itself took 314 milliseconds. Record the stages separately without logging dictated text. Offline replays verify the shorter path. Only a live command can establish the time saved.

### 2026-12-27 · Keep Windows shortcut sequences intact ([#2886](https://github.com/DanAakesen/jarvis/pull/2886))

Read each requested shortcut in full. Offer a sequence only when every step is supported, in order, within the receiving app’s constraints. Keep the existing standard shortcuts and confirmation rules. An unsupported step must never turn into its first letter or leave an Enter behind in the shared browser.

Match the separator words, then trim each step once. Both 4,000-character correction cases passed with the original timeout.

### 2026-12-27 · Preserve completed Windows actions across Chat and Voice ([#2884](https://github.com/DanAakesen/jarvis/pull/2884))

When a Windows Voice decision times out or cannot be reached before any dispatch, hand the verified final request to PI once. Preserve confirmed app opens through a later refusal. Match English and Danish number words with digits for a control independently chosen on screen. Keep the existing foreground, targeting and interruption checks.

Let literal text selection run for up to three seconds while the app opens. Record only its outcome and elapsed time. Suppress the extra PI acknowledgment after a launch and keep the final report.

### 2026-12-27 · Keep the calendar period for a forecast follow-up ([#2882](https://github.com/DanAakesen/jarvis/pull/2882))

For “the same period”, use the dates in the calendar answer. A dated daily request can cover up to 62 days. Show gaps outside the provider’s 16-day forecast window and label partial results. Hourly and undated requests still cover at most seven days.

The failed follow-up used a different turn reference after tool discovery. The backend rejected it before contacting the weather provider. Return the accepted reference with hosted discovery results. Direct calls keep their server-side binding. An inactive reference still runs nothing. Why the caller changed the reference remains unknown.

### 2026-12-27 · Dock the iPhone orb and keep Calendar confirmations compact ([#2877](https://github.com/DanAakesen/jarvis/pull/2877))

Dock one orb between Chat and Search while reading older messages. At the latest message, expand it before the tools appear. Keep the status below the orb in both keyboard layouts. This replaces the earlier placement above the orb in #2871.

Use evidence from the same turn to show one confirmation and Open event until History loads. Keep the details when a write remains uncertain. Add the start to buttons for events with the same name.

### 2026-12-27 · Act on clear commitments ([#2878](https://github.com/DanAakesen/jarvis/pull/2878))

Use current information to check a definite plan for conflicts and duplicates. Take the authorized next step once and verify it before reporting success. Ask only when the answer changes the action. Keep the provider’s exclusive end for all-day events and name the last occupied day in replies. On Windows, keep Open event beside one confirmation and preserve details when another write remains uncertain.

### 2026-12-27 · Carry visual requests into tool selection ([#2873](https://github.com/DanAakesen/jarvis/pull/2873))

The first request for a seven-day forecast produced a text list. Give PI the visual instruction on every owner turn, including Voice. Let PI choose the right view from the request and actual results. Keep explanations in the reply and use the measured forecast series for charts.

### 2026-12-27 · Keep one live Synapse layout on iPhone ([#2871](https://github.com/DanAakesen/jarvis/pull/2871))

Keep the eight sources and their wires together as the keyboard moves. Centre the status above the orb and fade messages behind the header. Reserve enough space to reach the earliest messages. Show detailed cards when the owner opens a saved summary. Respect Reduce Motion, Reduce Transparency and larger text.

### 2026-12-27 · Keep Synapse visible while typing ([#2868](https://github.com/DanAakesen/jarvis/pull/2868))

Show compact sources and progress above the software keyboard. Hide keyboard beside + preserves the draft. Reuse unchanged formatted replies and batch streaming display updates at 80 ms while retaining the complete answer.

### 2026-12-27 · Keep the newest Calendar draft ([#2867](https://github.com/DanAakesen/jarvis/pull/2867))

Identify stored edits by calendar and event. Only the newest editor can overwrite or remove its draft, even if an earlier save finishes later. Dismissing a failed edit in Chat keeps the draft without resending.

### 2026-12-27 · Allow 45 minutes for TestFlight uploads ([#2866](https://github.com/DanAakesen/jarvis/pull/2866))

Build 347 hit the 30-minute limit during export and upload. Extend only the archive and upload job. Check Apple availability separately before reporting delivery.

### 2026-12-27 · Return to Chat after choosing a Calendar event ([#2864](https://github.com/DanAakesen/jarvis/pull/2864))

Return to the conversation after closing a Calendar event opened from either a single result or a list. Identify rows by calendar and event together. Hide the old picker while Delete or Undo finishes. Reopening the result fetches the events again.

### 2026-12-27 · Keep iPhone Chat and calls in one conversation ([#2860](https://github.com/DanAakesen/jarvis/pull/2860))

Chat and calls share one iPhone conversation and preserve the draft. Display names only from authorized results bound to the turn. Keep uncertainty visible. Now holds notifications and pending confirmations. Opening saved evidence never repeats the action.

### 2026-12-27 · Keep the selected Windows item across Chat and Voice ([#2861](https://github.com/DanAakesen/jarvis/pull/2861))

Keep the same conversation and selected item when switching between Chat and Voice. Show tool names and sources from the selected turn. Reopening its history must never replay an action. Preserve unsent drafts, undated tasks and existing editor text.

### 2026-12-27 · Preserve the selected PI alert and Voice context ([#2863](https://github.com/DanAakesen/jarvis/pull/2863))

Keep the opened finding or message primary. Include the latest delivery and earlier pending work beside a valid finding, with their action receipts. Compare newer deliveries with the selected message's send time. Reading unchanged evidence again preserves the selection. Report changed or unavailable selections explicitly. Optional receipts can be missing when lookups fail or exceed their limits.

Bind iPhone screen answers to the broadcast and spoken question. Keep Live open when typed Mail access expires and fail only that turn. Enable Windows Home controls after the backend verifies the briefing. Drain older readers and writers before clients select messages under [migration 0174](runbook.md#backend-container-apps-revision).

### 2026-12-26 · Use feedback from the relevant PI action ([#2862](https://github.com/DanAakesen/jarvis/pull/2862))

Bind a vote to the owner's action report and prefer a matching source over a newer unrelated vote. A changed vote replaces only the vote on that report. Keep a retry opportunity before a time-sensitive deadline, subject to the existing wake interval and budget. Keep native notification delivery independent of the website.

### 2026-12-26 · Keep returned sources with the original result ([#2859](https://github.com/DanAakesen/jarvis/pull/2859))

Attach optional titles and timing to the original owner message and tool attempt. Chat, Voice and History use the recorded outcome even when those details are missing. Keep presentation data out of model context and keep sensitive audit entries redacted.

### 2026-12-26 · Separate active work from assignment ([#2857](https://github.com/DanAakesen/jarvis/pull/2857))

Preserve an open issue’s explicit `status: in progress` during board and plan sync. Worker labels determine assignment independently.

### 2026-12-26 · Recover interrupted PI checks ([#2855](https://github.com/DanAakesen/jarvis/pull/2855))

Keep the spending limit and conservative pricing intact. When a paid check cannot reserve 16,000 output tokens for the next reply, try 6,000 with the full input cost. If neither fits, defer unchanged ordinary events across restarts. Preserve urgent retries and independent reports for actions already taken. Record budget warnings and exhaustion separately once per month. Prefer feedback on the sources under review.

### 2026-12-26 · Move background PI to direct inference ([#2839](https://github.com/DanAakesen/jarvis/pull/2839))

Use one worker across all background work, including reflection and Inbox. Pause new claims and drain existing work before changing routes. Retain the action receipts, versioned event assessments and spend ledger across recovery. The legacy route stays available for rollback on the compatible image. Never restart a pre-migration worker.

The release owner drained the old revision before migrations 0161–0173, confirmed the compatible worker on legacy first and verified direct epoch 1 with GPT-6 Luna Medium. Chat and Voice keep their existing settings. Route activation alone does not establish successful briefings, device delivery or savings.

### 2026-12-26 · Keep native reminders independent of the website ([#2853](https://github.com/DanAakesen/jarvis/pull/2853))

The backend can start, schedule reminders, send Apple notifications and reopen a finding in Chat without a website origin. A configured website retains browser support. When push is off, the proactive route serves finding details and preserves the outreach revision. Website removal and native device acceptance remain separate.

### 2026-12-26 · Bind Windows clicks to the selected window ([#2842](https://github.com/DanAakesen/jarvis/pull/2842))

Chat and Voice use a fresh image of the selected Windows application for native clicks. Input history carries across repeated calls so the next observation can verify the effect and avoid repeated input. Text, keyboard and browser actions retain their existing paths. Decision evaluates a follow-up write to a new document after prior input and the write stays bound to the exact quoted value. The backend and shared contracts passed CI and independent review against Windows 9d121c1fb. Device acceptance remains separate.

### 2026-12-26 · Count attempts to save a meal ([#2841](https://github.com/DanAakesen/jarvis/pull/2841))

The meal confirmation test checks for exactly one write and verifies the saved meal in Chat and Voice. A repeated request can return the first result and hide a second attempt. Injecting an extra write reproduced that gap offline.

### 2026-12-26 · Keep Calendar results with the original request ([#2838](https://github.com/DanAakesen/jarvis/pull/2838))

Chat, Voice and History use itemized booking receipts. Keep confirmed, failed, uncertain and untouched entries separate. Recover a missing answer from the receipt without repeating a booking. An unrelated or unidentified voice transcript cannot confirm an action.

End lets an answer already in progress finish within its deadline. Stop withdraws pending speech and further answer storage and prevents remaining inserts. Preserve the actual outcome of a dispatched write. Independent synthetic tests covered both orders of speech and Stop. Verify provider outcomes and History on each device separately.

### 2026-12-26 · Report cancelled and stale checks consistently ([#2837](https://github.com/DanAakesen/jarvis/pull/2837))

Factory, `pr_get` and `checks_list` share one classification. Count cancelled and stale checks as failures. Preserve skipped and neutral conclusions without counting either as passed. Report uncertainty for incomplete evidence. Leave untrusted names out of spoken and text summaries and retain structured names and IDs for log lookup.

### 2026-12-26 · Recover interrupted iCloud series edits ([#2833](https://github.com/DanAakesen/jarvis/pull/2833))

Use the original occurrence and strong revision to protect edits. Coordinate ordinary edits and splits through shared SQL claims for the original and replacement resources. Preserve interrupted splits for identical retries. Verify both CalDAV resources before reporting completion. Do not automatically delete a replacement or change PI write permissions.

Use a lower-case hexadecimal digest of the calendar ID in the settings key. Check that the worker still holds the claim before a provider write. When a replacement is missing after an interrupted split, allow the owner to keep the unchanged original only when the durable reservation proves dispatch never began. Verify the recovery token, exact request, original revision and absence of the replacement. Record the owner's choice so a paused retry cannot reopen that split. If dispatch may have begun, a missing copy cannot rule out a late write. Keep the reservation and reconcile a matching copy instead. This operation releases the reservation without writing to Apple.

### 2026-12-26 · Separate Live 1.2 estimates from posted charges ([#2836](https://github.com/DanAakesen/jarvis/pull/2836))

Estimate call costs at read time from provider-reported seconds and dated list prices. Keep the active estimate and standby comparison outside the usage ledger. Show the billing owner the posted Azure total separately for the matching scope and calendar period. That total cannot establish a single call’s price. Preserve missing and partial data.

### 2026-12-26 · Protect Gmail sends and Calendar bookings on retry ([#2831](https://github.com/DanAakesen/jarvis/pull/2831))

Claim each write in SQL before calling Google. An identical retry on the same stored message reuses the recorded outcome across restarts. A fresh spoken turn creates a new message, so repeating the words can repeat the action. If confirmation is lost, check Sent or Calendar before trying again. Keep confirmed, failed, uncertain and untouched bookings distinct. Never replay a Google write to repair its receipt or resume a stopped batch as individual bookings.

### 2026-12-26 · Refresh connected devices after a Health goal save ([#2830](https://github.com/DanAakesen/jarvis/pull/2830))

Publish one empty refresh event after an authorized training, sleep or nutrition goal write succeeds. Connected clients read the saved goal from its existing store. Health values stay out of the event stream. Route tests verify that reads, invalid requests and failed writes stay silent.

### 2026-12-26 · Recover completed Health and Factory reads in Chat and Voice ([#2826](https://github.com/DanAakesen/jarvis/pull/2826))

When the model gives no answer, use the completed tool result to summarize food, workouts, targets, tasks, deployments and pull requests in memory. Distinguish missing and partial results. Exclude worker free text, check names and pull request bodies. Offline tests cover recovery without repeating the action. Write permissions and model instructions stay unchanged.

### 2026-12-25 · Stage direct inference for background PI ([#2818](https://github.com/DanAakesen/jarvis/pull/2818))

Keep the existing worker as the sole production owner during Phase 1. The staged backend path prepares context and uses a separately selected PI model through Foundry Responses. It remains inactive. Every substantive assessment requires inference, including a decision to stay silent. Chat keeps its Copilot harness. The approved Phase 2 switch disables the previous worker and preserves its code and data for rollback. Removal needs a separate discussion.

### 2026-12-25 · Count workouts and muscle days separately ([#2795](https://github.com/DanAakesen/jarvis/pull/2795), [#2811](https://github.com/DanAakesen/jarvis/pull/2811), [#2812](https://github.com/DanAakesen/jarvis/pull/2812))

Only Apple Health Traditional Strength Training (HealthKit type 50) counts toward the gym goal. Keep unverified types visible. Associate muscles automatically by Copenhagen calendar day and count each muscle once per day. Muscle logs never add sessions. Runs count separately. The untitled Cardio regression test protects this rule without changing runtime behaviour. Qualify the combined tree through normal CI and automatic deployment.

### 2026-12-24 · Keep ordered app launches and literal writes together ([#2810](https://github.com/DanAakesen/jarvis/pull/2810), [#2799](https://github.com/DanAakesen/jarvis/pull/2799))

Chat and Voice share one app-control instruction. Execution order determines scheduling and does not by itself transfer the request away from Jev. Restore focus only to a target named in the current request. A verified fresh tab and original message ID allow one exact literal write without another model decision. Composing text still requires the relevant context.

### 2026-12-24 · Preserve adjusted trips in Chat and Voice ([#2802](https://github.com/DanAakesen/jarvis/pull/2802))

Extend the Chat flows from [#2526](https://github.com/DanAakesen/jarvis/pull/2526) and [#2548](https://github.com/DanAakesen/jarvis/pull/2548) to Voice. Return route and place details, including nearby and numbered choices. Use one speaker for the result. Preserve the owner’s adjusted departure when adding a matching travel buffer.

### 2026-12-23 · Share delivery evidence across Factory, Chat and Voice ([#2732](https://github.com/DanAakesen/jarvis/pull/2732))

Use the same in-memory record of GitHub results for the board and spoken or written status. A partial read can hide a newer change. Keep the last confirmed merge and any running or failed deployment visible without treating an older success as proof that the newer change shipped. Refresh the evidence when GitHub recovers.

### 2026-12-23 · Separate Live sessions across reconnects ([#2756](https://github.com/DanAakesen/jarvis/pull/2756))

Use the broker’s session epoch to identify requests, transcripts, stored messages and Stop targets because a replacement session can reuse provider IDs and starts its own timeline. Match a spoken answer within the session that requested it. Keep late speech from an earlier session separate in History.

### 2026-12-22 · Keep Live progress within the current lookup ([#2748](https://github.com/DanAakesen/jarvis/pull/2748))

Send the first progress note only while its spoken or typed lookup is active. Capture the speech stop counter before saving spoken words so Stop during that save also suppresses the note. Discard unsent notes on disconnect to prevent replay. [Deploy 1255](https://github.com/DanAakesen/jarvis/actions/runs/51189902889) passed readiness on revision 1070. Provider acknowledgement alone cannot establish that the caller heard the note.

### 2026-12-22 · Check the provider's video direction ([#2744](https://github.com/DanAakesen/jarvis/pull/2744))

A nonzero video port can still leave the provider unable to receive video. Live now reports video as negotiated only when the answer accepts incoming video (recvonly or sendrecv). Logs record the direction category without the session description. [Deploy 1254](https://github.com/DanAakesen/jarvis/actions/runs/51180685199) passed readiness on revision 1069. A negotiated connection alone cannot establish that the model saw a frame. Live conversation acceptance was skipped. Speech attribution stayed unchanged.

### 2026-12-22 · Share Voice preferences on deliberate edits ([#2738](https://github.com/DanAakesen/jarvis/pull/2738))

Each model keeps its own preferences. Editing a shared setting on either device applies it to both for the next call. Existing differences remain until that setting changes. No manual sync or silent model substitution. Hardware settings stay local. Reconnect-capable clients preserve the active call’s settings across a reconnect.

### 2026-12-22 · Log a displayed meal on the first direct instruction ([#2740](https://github.com/DanAakesen/jarvis/pull/2740))

A request to log an estimate already shown authorizes one entry per requested day. Use the dates read from the reply when the tool omits them. Conflicting dates require clarification. A changed retry cannot add a second meal, and unseen values remain proposals.

### 2026-12-22 · Report overdue open tasks separately ([#2727](https://github.com/DanAakesen/jarvis/pull/2727))

When Chat or Voice asks for tasks due within a date range starting today, keep the list within that range and report the count of earlier open tasks separately in Danish and English. An empty date range no longer suggests that all tasks are complete. The task API and tool instructions stay unchanged.

### 2026-12-22 · Keep spoken Live replies in Chat ([#2725](https://github.com/DanAakesen/jarvis/pull/2725))

Save spoken replies, including descriptions of camera and screen content, in Chat history. Flush pending speech on session loss. Suppress matching readbacks and keep paraphrases even when this produces a second copy. A direct reply can appear without the caller’s question. History does not establish that the caller heard the audio.

### 2026-12-22 · End a stranded Live call ([#2720](https://github.com/DanAakesen/jarvis/pull/2720))

Allow five seconds for a replacement session while a call remains open. Let pending lookups finish before ending with session_lost. Hang-up and server shutdown bypass this wait. Record the stage of a failed sideband connection. Only session.closed confirms provider closure.

### 2026-12-22 · Keep missing decision data visible in Windows Factory ([#2721](https://github.com/DanAakesen/jarvis/pull/2721))

When the decision lookup fails, show its status and Retry in the task panel even if the list is empty. Keep the last available decision and its age visible until fresh data arrives. Only an open decision makes that status red.

### 2026-12-22 · Show incomplete Windows Live usage ([#2718](https://github.com/DanAakesen/jarvis/pull/2718))

Show missing reports as unknown and direct users to All time for undated calls. Label elapsed time as a lower bound when a listed call lacks a duration. Only the newest 20 calls are listed, so earlier gaps may go undetected. Show local call times and UTC reporting periods.

### 2026-12-22 · Date Live usage by wall clock ([#2714](https://github.com/DanAakesen/jarvis/pull/2714))

Use wall time for reporting dates and a monotonic clock for elapsed time. Process uptime had placed calls in 1970, outside recent reports. Preserve old records without inferring dates or charges. Three regression tests reproduced the error. The fix passed 285 focused checks and SQL CI. Deploy 1247 accepted the reviewed tree.

### 2026-12-22 · Use one Windows Voice button ([#2711](https://github.com/DanAakesen/jarvis/pull/2711))

Read the saved device model from the server at each start. If Live cannot start, explain why and leave the call stopped. Switching silently to Realtime would change the voice, cost and privacy expectations. Offline checks confirmed a refused Live start opened neither a call nor the microphone.

### 2026-12-22 · Share delivery evidence across Factory, Chat and Voice ([#2708](https://github.com/DanAakesen/jarvis/pull/2708))

Reserve red for open issues labelled needs-decision. Show technical waits in grey with the reason and active recovery in yellow. A missing deployment run alone cannot prove delivery. Require a default-branch merge and evidence of deployment or a complete file list and workflow filters showing no deployment was needed. When the model gives no answer, use the same status in English or Danish without repeating the action.

### 2026-12-22 · Keep the saved background when changing styles ([#2709](https://github.com/DanAakesen/jarvis/pull/2709))

Store the private photo separately from the active background style. Dots, colour and unrelated settings preserve the photo. Only an explicit removal or replacement clears it. A background wake cannot remove it. The next upload or background save cleans up abandoned uploads older than an hour.

### 2026-12-22 · Keep the selected Home briefing through Live ([#2707](https://github.com/DanAakesen/jarvis/pull/2707))

Validate the selected message ID and revision before starting a call and again when Live first delegates a question to Jarvis. Use the selection once. If it has expired or cannot be checked, tell the client and withhold that request. Never substitute a newer briefing or automatically replay the question. Later questions can continue without the selection.

### 2026-12-22 · Separate Mail recovery from import ([#2703](https://github.com/DanAakesen/jarvis/pull/2703))

Migration 0159 prepares storage while the mirror stays off by default. Ordinary Mail and PI search keep using Gmail directly. Enabling the mirror permits an authenticated read, including a background search, to start import. A cold mirror must confirm the linked mailbox before serving it. Attachment eviction uses a sequence because two writes can share a timestamp. SQL Server tests verified ordering and account isolation. Reader recovery for damaged messages works independently of the mirror.

### 2026-12-22 · Bind visual decisions to the active share ([#2704](https://github.com/DanAakesen/jarvis/pull/2704))

The transport identifies the active source. Stopping, switching or reconnecting retires observations tied to the previous source. Offline tests confirmed that unrelated work continues. The editable instruction allows proactive observations without a prior request. Diagnostics record stages and counts only. Keep shareContext disabled until a production caller handles refusals and Dan approves its wording. Real perception and spontaneous speech still need device verification.

### 2026-12-22 · Switch video during a Live call ([#2701](https://github.com/DanAakesen/jarvis/pull/2701))

An advertised video reservation lets a compatible client add a camera or screen on the same connection. Capture still requires an explicit choice. A switch stops the old source before starting the new one and preserves unrelated work. The optional shareContext signal remains disabled. Offline checks covered switching during a lookup. Real provider negotiation, perception and billing remain unverified.

### 2026-12-21 · Make Home briefing instructions editable ([#2702](https://github.com/DanAakesen/jarvis/pull/2702))

Home can address Dan and ask questions. Its generator and PI review receive the editable instruction separately from evidence and keep their own existing format and privacy guidance. A deliberately blank instruction stays blank. The planned Settings integration exposes the guidance and explains when credential-like text is withheld without repeating it. The calendar Daily brief stays separate. Offline checks covered both paths. Actual generated messages and device delivery still need verification.

### 2026-12-21 · Choose the Voice model per device ([#2699](https://github.com/DanAakesen/jarvis/pull/2699))

Voice settings v3 stores the iPhone and Windows choices separately. Realtime is the default. Changing the choice leaves an active call alone. If Live becomes unavailable, preserve the saved choice and show its status without silently switching models. Older clients preserve the choice on the new backend. After a backend rollback, writing settings can lose it.

### 2026-12-21 · Consolidate Windows on main ([#2686](https://github.com/DanAakesen/jarvis/pull/2686))

New Windows work starts on main so Chat, encrypted Mail, Usage and Live share one baseline. Older signed-in sessions use an in-memory identifier for local matching without changing server authentication. Camera and screen sharing grant no browser control. A tab grant requires both windowsContext and windowsUnshare. The reviewed merge tree matched the qualified head and the preview differed only in documentation.

### 2026-12-21 · Caption uploaded Chat frames ([#2695](https://github.com/DanAakesen/jarvis/pull/2695))

The backend captions the frame bound to the Chat turn before handing it to the text agent. Keep that work in the shared vision budget and avoid duplicate client captioning. Continuous Live video follows its own path.

### 2026-12-21 · Declare the shared Live video source on each offer ([#2691](https://github.com/DanAakesen/jarvis/pull/2691))

The client declares camera or screen for each new offer. Sharing requires negotiated video. The device must detach the track on Stop because the host only records the sharing state. An unrelated tool call carries no visual evidence and must never replay a previous Stop.

### 2026-12-21 · Preserve the Live opt-in across infrastructure deployments ([#2681](https://github.com/DanAakesen/jarvis/pull/2681))

Deploy reads both Live deployment names from the running backend and passes them together to Bicep. Removing both keeps Live off. An invalid or incomplete pair fails deployment visibly. Bicep creates no model deployment and Realtime remains the default.

### 2026-12-21 · Keep failed TestFlight deployments out of Now ([#2679](https://github.com/DanAakesen/jarvis/pull/2679))

The shared Now feed filters failed deployments at read time using the exact environment title written by the producer for ios-testflight. It leaves other alerts intact and preserves diagnostic history without deleting or dismissing records.

### 2026-12-21 · Verify each Vault change against its request ([#2682](https://github.com/DanAakesen/jarvis/pull/2682))

Evaluate each proposed note change against the corresponding owner request. A referenced attachment from that same message may supply facts about the named person or item. Only the owner can authorize an action and choose its destination. Report a verifier outage or missing readable evidence separately from a refusal when text alone cannot establish the request.

### 2026-12-21 · Share Voice context and confirmed answers ([#2678](https://github.com/DanAakesen/jarvis/pull/2678))

Live, Realtime and Chat share proactive and prior-turn context. The host verifies Windows origin and tab identity on the app channel at the first offer. Clients preserve the requested context on failure. Sharing ends with the call. Earlier revocation requires a separate unshare message. The backend stores each confirmed PI answer once in History. A speech request alone cannot establish that Dan heard it.

### 2026-12-21 · Keep Live usage, closure and charges separate ([#2675](https://github.com/DanAakesen/jarvis/pull/2675))

The host records one row per provider session in migration 0158. Reports group calls by start time. Only a provider receipt confirms closure. Keep provider seconds separate from elapsed time and leave missing figures unknown. Azure supplies charge evidence. A failed Live query sets `liveUsageUnavailable` and leaves ordinary Usage readable. Provider session identifiers stay internal.

### 2026-12-21 · Verify Live closure separately from End ([#2673](https://github.com/DanAakesen/jarvis/pull/2673))

End returns immediately. If the control link is lost, the backend makes up to four attempts to close the orphaned session. Only Foundry’s `session.closed` confirms closure. Keep host elapsed time, provider-reported duration and billed cost separate. Azure aggregate usage provides a delayed cross-check.

### 2026-12-21 · Keep a Realtime follow-up tied to its own words ([#2672](https://github.com/DanAakesen/jarvis/pull/2672))

When a lookup resumes, a fresh `ask_jarvis` can serve one distinct unanswered request using Dan’s stored words. Ignore equivalent repeats and turns superseded by later executed work. Keep device controls bound to their original turn. Rephrasing may still cause a second write, and a short acknowledgement may trigger an extra reply. Track device evidence on [#2634](https://github.com/DanAakesen/jarvis/issues/2634).

### 2026-12-21 · Keep Live 1.2 opt-in ([#2669](https://github.com/DanAakesen/jarvis/pull/2669))

Realtime remains the default. The separate Live route requires both trial deployments and an explicit Start from the client. A spoken lookup uses the provider transcript. History keeps the spoken request, omits the spoken answer and retains both sides of a typed exchange. End the call manually and verify provider closure separately.

The Windows channel keeps active motion during idle cleanup and ends motion when its share is replaced. Ordinary commands under an older share still reach the app for a sharing-ended response.

### 2026-12-21 · Separate Voice playback, active work and delivery ([#2668](https://github.com/DanAakesen/jarvis/pull/2668))

Speaking or typing interrupts playback. A dispatched lookup continues until completion or an explicit Stop for that lookup on a supporting relay. Voice and Chat share tool execution and result handling.

Store a typed Voice request before dispatch. Only a completed final answer links to that request. History checks are read-only and a retry is a new press. Migrations 0155–0157 preserve evidence of undispatched requests and earlier draft versions so a late receipt cannot resend old text or remove a later edit.

### 2026-12-21 · Keep visuals and recover tool results in Chat and Voice ([#2666](https://github.com/DanAakesen/jarvis/pull/2666))

When the closing reply is missing, Chat and Voice use the tool's declared owner-facing fields (`readout`, `listReadout` or `searchEvidence`). Model notes and free text stay out of the summary. Memory results use keys or categories only. Search matches are partial evidence, so an empty search cannot establish absence. Day labels use Copenhagen time.

Chat keeps a completed visual beside a failed lookup or an unconfirmed change and explains each outcome separately. Add coverage for the remaining reads when trustworthy fields become available or actual use shows a gap.

### 2026-12-21 · Recover completed work when the closing reply is missing ([#2663](https://github.com/DanAakesen/jarvis/pull/2663))

Chat and Voice use the same tool results when the model omits its closing reply. Report confirmed changes first, in call order. Keep unrelated reads. Mark an earlier result as predating a change if the change could have affected it. Mail and Notes searches prove a match only. Report incomplete lists as potentially cut off. Releases use the same list reader as other structured results.

A visual can stand alone when every call supplied its own visible result or successfully presented one. A confirmed display settles a presentation-only call. It does not settle another read or prove a write. Preserve separate read results and uncertainty about failed, partial, running, staged or unconfirmed work. Apply the same rule at completion, on a broken stream and at the deadline. Keep the underlying timeout in the record.

### 2026-12-21 · Keep one Chat message per Send or Steer ([#2664](https://github.com/DanAakesen/jarvis/pull/2664))

A lost reply can leave Dan unsure whether to press Send again. Store the owner's optional `submissionId` with the message, attachments and draft update in one transaction. An explicit retry with the same ID and payload returns `409 submission_received` without starting work again. Reusing the ID for a different request returns `409 submission_conflict`. A refusal leaves the ID available. A new press can repeat the same words. Keep later edits and return `409 draft_already_sent` for the sent revision or an older one.

Check the original turn ID after looking up the receipt so a targeted Steer cannot land on a replacement turn. A stopping turn accepts no more corrections. Show the press ID only to the owner in active turns and History. Match the Chat channel, session and press ID. A receipt proves storage. Delivery and the answer need separate evidence.

Concurrent writers deadlocked in SQL testing. Take the owner's receipt lock first and release it with the transaction. A five-second lock timeout stores nothing and leaves the draft intact. Migrations 0152–0154 protect stored evidence on rollback. The [SQL Server 2022 checks](https://github.com/DanAakesen/jarvis/actions/runs/50733089624/job/156551513214) passed. The Voice storage code has no active transport in this release.

### 2026-12-21 · Recover tool answers, interrupt Voice and preserve Proactive votes ([#2660](https://github.com/DanAakesen/jarvis/pull/2660))

Chat and Voice can receive a final answer without streamed text. Use that answer once. If it is missing, report only what the completed tools establish, without running them again. Keep failed reads brief and flag uncertainty when a write may have happened. Missing calendar sources leave both the next event and an empty day uncertain. Keep delivery instructions out of the answer and diagnostics limited to counts and recognized terms.

Track queued audio by reply so a typed message can interrupt an earlier reply. Release abandoned microphone claims using voice activity and the optional capture suspension signal. Preserve pending speech and unrelated work.

Check the vote and note on the newest linked finding inside the feedback transaction so an older edit cannot replace a newer one. Keep independent items separate. A pooled connection can carry over its isolation level, so the four voting transactions explicitly use `READ COMMITTED`. The [SQL Server run](https://github.com/DanAakesen/jarvis/actions/runs/50716916354/job/156500264498) passed all seven suites.

### 2026-12-19 · Review missed News articles on first sync and after gaps ([#2635](https://github.com/DanAakesen/jarvis/pull/2635))

News now uses the feed’s 48-hour discovery window and retains publication time. Other sources keep their 24-hour limit. Each poll admits up to 12 new or updated articles. Duplicate offers after a restart leave room for older unseen articles. Previously closed baseline records stay closed. Explanations for old decisions avoid attributing them to a newer rule that would have admitted the article.

PI scores RSS articles alongside watched X posts when the live post text is available. The same announcement can still have separate X and RSS records. Recent delivery context helps PI avoid repetition, but cannot guarantee a single alert across sources.

### 2026-12-19 · Rank individual news articles and X posts together in PI ([#2630](https://github.com/DanAakesen/jarvis/pull/2630))

Feed and watch importance (Critical, High or Normal) informs PI’s existing scoring, fallback and scheduling. Vault `p0.md` remains the sole free-text source of personal priorities. Recheck each subscription before delivery. Combine routine X checks and deduplicate matching articles.

Editing the built-in Tibo watch’s interest had disabled immediate delivery. A confirmed Critical reset now retains that route through interest edits. Lower importance uses ordinary PI review. Pause, source controls, delivery preference and spending limits still apply. A stored Chat receipt cannot prove phone delivery.

At the daily cap, stop provider reads and settle admitted writes before clearing the recovery checkpoint. A failed overlapping write retains the gap and attempts a separate billing receipt. Recovery covers at most four hours.

### 2026-12-19 · Retain Azure Usage through backend replacement ([#2631](https://github.com/DanAakesen/jarvis/pull/2631))

Migration 0150 keeps successful Azure readings, access denials and quota waits in SQL by owner and scope. Coordinate refreshes across replicas. Keep the original reading time, separate subscription and resource group totals, and preserve independently authorized Consumption data. An empty daily response cannot establish zero spend or support a forecast.

Enforce a denial locally and retry a failed SQL write once with its original timestamp so newer authorization still wins. Subsequent access checks can retry persistence. If the process disappears before SQL accepts any write, the denial can be lost. Offline tests covered throttling, replacement, denial and renewed access.

### 2026-12-19 · Build the Windows Home briefing during existing PI wakes ([#2629](https://github.com/DanAakesen/jarvis/pull/2629))

PI can publish up to seven useful items during an eligible wake. Morning, midday and afternoon opportunities start at 06:00, 11:00 and 15:00 Copenhagen time. Changes and refresh requests can prompt another assessment after 15 minutes. Reading or rotating the feed makes no model call. The Calendar summary stays separate.

Migration 0149 stores the feed and feedback per owner. Recheck permissions, source revisions and freshness before publication, display and an explicitly selected Chat or Voice follow-up. Items expire within 24 hours. Follow-ups use a temporary provider conversation. Count publication only after a confirmed write or matching readback. Offline checks caught copied source identifiers and substantial excerpts. Short quotations and paraphrases can still escape detection.

### 2026-12-18 · Keep Windows Mail cancellation independent of Gmail ([#2621](https://github.com/DanAakesen/jarvis/pull/2621))

SQL holds each queued send for ten seconds. The owner can cancel or recover a receipt through Jarvis even when Gmail is unavailable. A worker claims a due send once and checks the account and draft revision before dispatch. If delivery is uncertain, check Gmail before taking further action. Never resend automatically.

Bind Chat and Voice to the selected message and its revision. Keep the reply source separate from the saved draft. Gmail credential expiry asks the owner to reconnect Google while leaving the Jarvis session intact.

### 2026-12-18 · Separate Azure billing from usage estimates ([#2618](https://github.com/DanAakesen/jarvis/pull/2618))

Use month-to-date Azure ActualCost for `rg-jarvis` as the default bill. Label the subscription separately. Share cached reads with the morning report and retain the current bill when a comparison, budget or breakdown fails. Mark older figures as stale.

Count cached input once. When Terra cache details are missing, retain observed token quantities and mark the estimate unverified. Reserve budget capacity separately so an unpriced turn cannot bypass the cap or inflate displayed spending. Leave historical records unchanged.

### 2026-12-18 · Keep spoken commands tied to their originating workspace ([#2616](https://github.com/DanAakesen/jarvis/pull/2616))

Jev and PI act on the owner's final transcript and the authenticated workspace that sent it. Use the live snapshot to identify open visuals. An archived result or an ambiguous focus cannot identify the current window. When a device disconnects before acknowledging a command, another device's refusal cannot prove that nothing happened.

Keep audio playback independent of transcript storage. Give a direct reply up to 1.5 seconds to wait for its question before writing it. Drain pending writes before ending the session. A later transcript can still appear after the reply in saved history, even though PI receives the question first in the active conversation.

### 2026-12-18 · Let Voice control the current screen and keep PI responsible for saves ([#2613](https://github.com/DanAakesen/jarvis/pull/2613))

Bind navigation, selection, filtering and draft edits to the foreground device, session and view. Ordinary turns need no extra Decision call. Use one Windows execution per utterance, even when Realtime resumes. A save needs the reviewed draft and evidence that PI changed the right record and field. A request identifies an attempted change. Only the tool can confirm what it stored. If a response is lost, keep the text and the uncertain outcome to prevent a duplicate. A known failure before sending allows retry. Calendar cleanup checks the current address generation before each change.

Use the owner's enabled sources for personal greetings and follow-ups, keep CarPlay brief and allow useful observations alongside PI answers. Rank by relevance and revisit topics when circumstances change. Read up to 512 priority chunks and report incomplete coverage as unknown. Ordinary English and Danish tasks provide context without authorizing actions.

Windows Voice preferences apply on the next connection. The original settings contract stays available. Version 2 defaults to Cedar and requests masculine British delivery for English when unset. Transcription can reconnect once before sending audio. Commands need the owner's final words. Log connection stages, wait outcomes and actual dispatch counts without transcript text.

Keep separate daily limits for ordinary outreach and X checks. Shorten spacing only for verified urgent developments and honor linked snoozes. Check settings revisions inside the write transaction. Deduct unverified cost reserves from available budget while reporting measured spend separately. Preserve model assignments during discovery outages and report a missing sandbox catalogue explicitly. OpenAI deployments can support several roles.

### 2026-12-17 · Choose the model and reasoning on the serving PI agent ([#2610](https://github.com/DanAakesen/jarvis/pull/2610))

Foundry owns the model and reasoning effort for `jarvis-pi` after bootstrap. The owner can read the active assignment and eligible deployments through `GET /settings/pi`. A save checks the version, preserves instructions and tools, pins the new version and verifies it. Later releases preserve that choice. Delayed reads cannot replace a newer selection or allow deletion of the serving deployment. Ordinary Chat and Voice turns use the cached assignment.

When pricing is unknown, interactive turns remain available within the cap. Record tokens as unverified and reserve budget separately from actual spend. Pause automatic wakes and warm-ups until pricing is available.

### 2026-12-17 · Discover Codex choices from the packaged runner ([#2605](https://github.com/DanAakesen/jarvis/pull/2605))

Settings, Factory task creation and dispatch use the model IDs and reasoning levels supported by the packaged Codex CLI and its adapter. Azure deployment names do not establish Codex eligibility. Keep task-only choices separate and preserve saved assignments during catalogue outages. Ordinary Chat and Voice requests skip runner metadata.

The owner approved the verified OpenAI release archives for CLI 0.177.3 while the package mirror lacked that version. The lockfile pins their integrity. [Both Linux images](https://github.com/DanAakesen/jarvis/actions/runs/49986393381/job/154079574600) produced identical catalogues and accepted GPT-6.3 Astra with every advertised reasoning level offline.

### 2026-12-17 · Give later priorities room in PI briefings and keep Inbox actions reversible ([#2606](https://github.com/DanAakesen/jarvis/pull/2606))

Share the existing priority excerpt across headings so a long opening section cannot crowd out later topics. Suppress recent mentions across Chat and Voice. Give PI due questions even without a feed, distinguish standing interests from new findings and recheck their sources before delivery. Keep private notes out of spoken greetings.

Remove blanket overnight suppression while preserving pause, snooze, source preferences, reminders, scheduled windows and budget limits. Expose a monthly ceiling of 1,000 DKK and retain the 100 DKK default and saved values. Keep Inbox notes separate from Findings. Check the reviewed note revision for ratings and reversible close. Record ratings in SQL before appending note history. Show the filename date when available and omit unknown capture times.

### 2026-12-17 · Let PI handle Chat and let Realtime choose Voice tools ([#2601](https://github.com/DanAakesen/jarvis/pull/2601))

Sending every request through Decision could turn an ordinary calendar question into a request for clarification. Chat now goes directly to PI with the conversation context. GPT-Realtime 2.1 handles Danish and English speech in one session, answers general questions directly and calls `ask_jarvis` for personal information and actions. MAI-Transcribe-2-Streaming supplies captions and the owner's words for history and tools. A failed or incomplete transcription cannot authorize a tool call.

PI and Realtime can select `control_windows` on an authenticated desktop. Decision validates the selected control. Steering an active scroll retains a separate stop check. This replaces speculative routing during speech. Preserve the original receipt on replay and never retry an uncertain effect automatically.

Keep Jev as the default decision provider, target Decision 1.1 for Microsoft and preserve saved choices. Show the active Voice and Transcription deployments separately in Settings. Provision the models before switching the backend and retain the prior resources for rollback. [CI](https://github.com/DanAakesen/jarvis/actions/runs/49962900726) qualified the tree merged at `2cca71099`. Live speech and desktop effects still need device confirmation.

### 2026-12-16 · Bind Windows actions to the requesting session ([#2598](https://github.com/DanAakesen/jarvis/pull/2598))

Chat and Voice use the same Windows v2 routing rules. Bind each control to the owner, active session and current snapshot. Dispatch a confirmed command once. If routing is unavailable, PI can continue the conversation with Windows actions disabled. Ask for separate requests when a browser command combines uncertain steps. Report only the movement observed, and never repeat a click or scroll to resolve an uncertain result.

A shared tab advertises continuous scrolling and reports when motion ends. A short follow-up can reuse the last confirmed direction for three minutes on the same page. Stop remains available independently. Windows Voice prepares targets as speech arrives without running commands. Timing requires client negotiation. Both features default on and each can be disabled separately. The Windows training reply counts manual gym sessions and runs and identifies the exclusion of synced workouts.

[CI](https://github.com/DanAakesen/jarvis/actions/runs/49755198257) qualified the same tree that reached main. Offline replay covered single actions, refusals and duplicate prevention. A short Danish scroll continuation could still be refused. Real desktop effects and speech-to-action latency need device confirmation.

### 2026-12-15 · Keep routine acknowledgements brief ([#2595](https://github.com/DanAakesen/jarvis/pull/2595))

A clear service response is enough to report the outcome it establishes. Keep failures and unresolved writes distinct so a successful action does not prompt a redundant warning and an uncertain one is not repeated. Voice passes the request to PI silently and speaks each result once unless the owner asks for repetition or a detail needs clarification or approval.

### 2026-12-15 · Bind native actions to verified results ([#2593](https://github.com/DanAakesen/jarvis/pull/2593))

Only the server can link a native action to a specific result for the signed-in owner. Keep each Voice turn separate in history. Recheck the approved target and available capacity before changing a model deployment. The deployment configuration controls Voice startup greetings so a normal deployment can disable them without rewriting live instructions.

Request a fresh iPhone location only on demand and keep the result transient. Count gym sessions and runs toward training while retaining other activities in history.

### 2026-12-15 · Use recent context for greetings and alert replies ([#2591](https://github.com/DanAakesen/jarvis/pull/2591))

Chat and Voice share recent owner context. An alert can identify an open task. PI checks for a single current match before acting on a clear confirmation. Keep spoken startup greetings opt-in until the live Foundry instructions are aligned so the owner hears one greeting.

Use the public subject for X topic matching and keep the owner's reasons available to PI. Reuse billing message receipts to prevent duplicate reports. During throttling, label earlier readings with their observation time and allow one recovery update.

### 2026-12-14 · Alert feedback and meal portions in Chat and Voice ([#2567](https://github.com/DanAakesen/jarvis/issues/2567))

In [#2568](https://github.com/DanAakesen/jarvis/pull/2568) (`6da792c36`), PI interprets the authenticated owner's direct request once. A second intent check could veto an ordinary request to snooze an alert or log a favorite. The server still verifies the owner, target and write. For alerts it compares the most recent prior recall with the item opened by the owner, checks that the finding is unchanged and allows one operation per message. Reopening refreshes the snapshot. A restart can require another open or recall.

For exact meals, PI identifies the food and supplies the label column, consumed quantity and unit in `label.basis`, with package size, item count, quoted portion and attachment reference as applicable. The server checks the owner's words and the selected photo, keeps each quantity with its food and verifies the arithmetic against one label column. It distinguishes stated consumption from label definitions and questions. A rejected fraction cannot be reused as a shorter quote or silently become a full package. A missing portion prompts a question. Estimates still require confirmation of the specific proposal.

The photo follow-up lasts up to ten minutes within the same session and the last 20 messages. A new photo, history truncation or a restart can require an explicit reference. Offline tests reproduced two incorrect saves before the final fix. All 43 food request tests passed afterward, including a positive control for the photo reader and a check that uncertain portions skip image reads. Real label transcription and live Chat and Voice behavior still need owner verification.

### 2026-12-14 · Jarvis interprets direct task requests once ([#2565](https://github.com/DanAakesen/jarvis/issues/2565))

A second model could refuse a task after Jarvis had already understood it. At the owner's request, [#2566](https://github.com/DanAakesen/jarvis/pull/2566) (`2f75e6803`) gives PI the same responsibility for ordinary Chat and Voice tasks as for standalone reminders. Creating, editing and completing tasks, including timed reminders and follow-ups, no longer requires a second interpretation of the conversation. The server verifies the active owner turn, target, version and write result. Tests exercised direct creation and edits with the secondary interpreter unavailable.

This supersedes the [7 December export rule](#2026-12-07--private-memory-and-vault-export-intent) only for direct interactive task writes. Private note exports and background continuations using an earlier owner message retain their checks. Permanent deletion still requires confirmation. The unused task edit verifier was removed. Remaining JSON-mode requests explicitly ask for JSON and log only approved failure metadata.

### 2026-12-14 · Mid-call Windows Voice tab sharing, default selected-tab reuse, explicit new tabs and PI screen controls ([#2553](https://github.com/DanAakesen/jarvis/issues/2553))

[PR #2562](https://github.com/DanAakesen/jarvis/pull/2562) (`3dacee9a4`, [deployed on 14 December](https://github.com/DanAakesen/jarvis/actions/runs/49259001112)) lets Windows Voice change its tab, surface and share mid-call only through `jarvis.voice.windows.context`. Each message is a full replacement with a strictly increasing per-socket revision; it applies to the next utterance only and never retargets an utterance already heard. Any replaced, dropped, refused, cross-tab-reused or ended grant is revoked immediately (including on graceful `jarvis.session.end`), cancelling pending browser reads and rejecting already-revoked grants. When `windowsVoiceContextUpdates` is advertised, the client binds first audio without a grant and sends revision 1 with the grant; the server's `applied` result gates the client's shared indicator.

On Windows desktop turns with no originating browser tab, plain web opens in both the Decision fast path and PI reuse the first `web-<uuid>` entry in the originating app's own `snapshot.windows` (`create: false`, unshared, no cross-app fallback, no fake browser origin). Default `create: true` requires a verified absence of web tabs below the 32-window snapshot cap; `tab_unavailable` refuses without creating a duplicate. Explicit `newTab: true` always creates a fresh unshared tab (`create: true`) in the originating app without navigating or inheriting the current tab. On Windows turns, PI receives the originating `controlContext.surface` (authoritative over legacy `view.page`) and only its listed `select` controls, and reports a screen or page open only from an `applied` acknowledgement. All 15 CI checks and an independent review re-check passed on `00ead4c60`; live Windows Voice acceptance with signed build `31EE09CBE87F` remains open.

### 2026-12-14 · Open a named website directly in Windows Chat and Voice ([#2553](https://github.com/DanAakesen/jarvis/issues/2553))

[The server](https://github.com/DanAakesen/jarvis/pull/2560) can finish a simple website request from the Windows browser receipt. This avoids starting PI for a single open, which the owner reported could take 10–20 seconds. Offer the shortcut only for a plain English or Danish request with one destination and no user attachment or chosen picture. Use a verified address for YouTube or Orca, or the explicit web address the owner supplied. Decision selects the action and must score it at least 0.9 as the whole request. Neither the model nor page content supplies the address.

Open and read once, then stop. A shared tab now navigates under its existing grant. Tasks on the current page keep their separate route. Report the observed result, including a sign-in or consent page. The next PI turn for the same owner, channel and session can use the latest receipt once. The note expires after 30 minutes and is lost on restart or a different replica. An interruption before the Voice reply can lose the open ([review follow-up](https://github.com/DanAakesen/jarvis/issues/2246)).

[Offline tests](https://github.com/DanAakesen/jarvis/actions/runs/49234852917/job/151467370636) exercised both channels with and without tab sharing. Eligible cases ran Decision, one open and one read with no PI start. A deliberately mistaken Decision caused no website opens in 43 excluded requests. Device timing remains a separate check.

### 2026-12-14 · Keep a valid X post when the optional long text fails ([#2527](https://github.com/DanAakesen/jarvis/issues/2527))

Revision `0000993` rejected a post before PI because only its optional long-text field failed validation. [Use the post’s own validated ordinary text](https://github.com/DanAakesen/jarvis/pull/2558) when the long text is absent or unusable. Apply the same rule to the stream, catch-up and quoted posts. Keep all required fields and reference checks strict. A shortened post can omit a topic or an exclusion word. Record uses of the fallback as `noteFallback`, without post content or identifiers. The [automated tests](https://github.com/DanAakesen/jarvis/actions/runs/49177274405) cover the input cases. The owner confirmed [one ordinary push](https://github.com/DanAakesen/jarvis/issues/2527) and the matching X link in Chat on 14 December.

### 2026-12-14 · Stop after opening a web address on Windows ([#2553](https://github.com/DanAakesen/jarvis/issues/2553))

The original [direct opening rule](https://github.com/DanAakesen/jarvis/pull/2555), extended by [#2560](https://github.com/DanAakesen/jarvis/pull/2560) above, required one explicit web address (`http://`, `https://` or `www.`). Without a shared tab, the server let the internal browser open and read the page once. It stopped before any click or typing, even after a redirect or sign-in prompt. The receipt described what the app actually saw. At this stage, site names, bare domains, requests for Chrome, compact widget turns and compound tasks stayed with PI. This avoids guessing a destination or using a signed-in browser by mistake.

### 2026-12-13 · Count why X posts fail validation ([#2527](https://github.com/DanAakesen/jarvis/issues/2527))

The first connection with counters received two data lines and rejected both before PI. The documented post format passed the existing checks offline. Keep validation and watch filters unchanged. [Record only counts](https://github.com/DanAakesen/jarvis/pull/2557) for a missing field, a wrong type or a malformed value, using a fixed set of field names. Exclude raw values, field paths and identifiers. The [tests](https://github.com/DanAakesen/jarvis/actions/runs/49171927129) cover accepted posts and rejected variants. The earlier rejections remain unexplained.

### 2026-12-13 · Keep valid X posts when optional data is malformed ([#2527](https://github.com/DanAakesen/jarvis/issues/2527))

A single invalid quoted post could discard a valid watched post. One bad row could also lose the rest of a catch-up page. [The fix](https://github.com/DanAakesen/jarvis/pull/2556) checks each entry separately and preserves the existing watch filters, primary validation and read limits. Exclude a quote if an invalid entry gives the same ID. The [automated checks](https://github.com/DanAakesen/jarvis/actions/runs/49166593976) cover both paths with simulated posts.

Use cumulative connection counts to distinguish a quiet feed from dropped data. Compare with the read ledger, event queue, message and push records. The owner judges delivery by a normal X push reaching his phone. The cause of the earlier silence is unconfirmed.

### 2026-12-13 · Use the focused Windows screen for Chat and Voice ([#2553](https://github.com/DanAakesen/jarvis/issues/2553))

A Windows workspace command took 224 ms in a turn that took about nine seconds to reach the first tool result. Let the shared Decision path handle a simple navigation request before PI starts. The focused app advertises a revision, visible items in order, recent items and available actions. Count only items that support the requested action. In Tasks, “open the second one” skips the scope buttons. The originating app checks the revision and confirms the result. Direct owner calls keep their existing permissions.

Keep evidence of a browser action if later verification fails. An acknowledged open and a failed page read are separate facts. A receipt for another tab cannot confirm navigation. If the browser already clicked or typed, report the uncertain outcome to PI to prevent a repeat. The owner still needs to check speed and accuracy in both Chat and Voice.

### 2026-12-13 · Reserve Voice windows for visuals ([#2550](https://github.com/DanAakesen/jarvis/issues/2550))

The owner saw a paragraph in a forecast window and no sign of the lookup. Speak plain answers in Voice and write them directly in Chat. Use a window for a visual built from real data. For a forecast request, use hourly temperatures in °C against local time and omit missing hours. If a text window is refused, give the answer directly and do not retry the same words in another format. Keep older stored results readable.

[The backend](https://github.com/DanAakesen/jarvis/pull/2551) reports Working from the start and finish of each Jarvis tool request, including overlapping calls and cancellation. Other servers retain their stream events. The [checks](https://github.com/DanAakesen/jarvis/actions/runs/49159697546) cover the signal, text refusals, a forecast chart and an empty Health result. The owner's phone check remains open.

### 2026-12-13 · Save setup reminders in Notes and explain Azure billing failures ([#2546](https://github.com/DanAakesen/jarvis/issues/2546))

The Notes editor checked the whole document on every save. An ordinary reference to an app password could block an unrelated edit or a photo link. [#2547](https://github.com/DanAakesen/jarvis/pull/2547) (`4fd7b087c`) allows two forms in owner-created and edited notes. One is a setup reminder with an optional short purpose. The other is a labelled list of instructions that mentions an app password alongside plain words or a file path in backticks. The rest of the note still goes through the credential check. A nearby bare value or a grouped code can cancel the exception, including when Markdown hides the groups. Prose and filenames can still be ambiguous. Agent writes, Memory, Dictate, paths and commit messages keep their existing checks.

The Azure Usage failure event used to lose its diagnostic fields. The backend now records the failed billing step and a limited set of error fields without returning Azure data in logs. A rate limit pauses refreshes of the affected cache entry for five minutes to an hour. Bill and Budget can recover separately and keep the last good figures with their age. The original cause still needs evidence from a real failure.

### 2026-12-13 · Chat can use the address on the iPhone map card ([#2525](https://github.com/DanAakesen/jarvis/issues/2525))

The iPhone could show a destination while Jarvis could not confirm its address. [#2548](https://github.com/DanAakesen/jarvis/pull/2548) (`669e66027`) gives PI the numbered names and street addresses from that lookup only when its Apple Maps card accompanies the Chat reply. The handoff adds no storage. The existing card expires within five minutes. Coordinates and images stay out of the result, and the audit record stays redacted. A reply can repeat an address in saved conversation history. The [existing question about Apple Maps terms](#2026-12-09--routes-and-place-searches-work-without-the-iphone-from-apple-maps-on-the-server) remains open.

For a requested drive after an event, PI should keep the event location and use the owner's timing or a route from that place at the event's end. The calendar tool preserves manual durations, walks and venue changes. Only the inbound drive can be automatic. Real tool choice and device behaviour still need verification.

### 2026-12-13 · Notify the owner when an unread X post cannot be read in time ([#2226](https://github.com/DanAakesen/jarvis/issues/2226))

A failed review can outlast the 15 minutes Jarvis holds an X post in memory. [#2549](https://github.com/DanAakesen/jarvis/pull/2549) (`400c4aa35`) sends a short Chat notice with a verified link only if a review had the text and failed, a later look could no longer read it, and the watch still allows pushes. A late first look, an Inbox watch or an explicit quiet decision stays silent. The notice describes the missed review without guessing what the post said.

The server groups retries under the usual message limit and repeat check. Retrying uses no extra PI turn or X read. Deployment and readiness passed. A real notice still needs confirmation on the phone. Updates [Live X post text survives a failed wake within its 15-minute window](#2026-12-13--live-x-post-text-survives-a-failed-wake-within-its-15-minute-window-2226).

### 2026-12-13 · iCloud calendars through the server, behind the shared personal calendar reader ([#2292](https://github.com/DanAakesen/jarvis/issues/2292))

The server part of iCloud calendars is merged into `main` ([#2494](https://github.com/DanAakesen/jarvis/pull/2494), merge `aaabefe65`, 13 December; updates [iCloud calendars wait until PI reads every calendar, and the password is stored by a one-time PC script](#2026-12-13--icloud-calendars-wait-until-pi-reads-every-calendar-and-the-password-is-stored-by-a-one-time-pc-script-2292)). It does nothing until the secret exists, and [#2292](https://github.com/DanAakesen/jarvis/issues/2292) stays open for the owner's test with a real account and the app screens.

- **One-time PC script, read-only server.** The owner's Apple app-specific password is stored only by `infra/setup-icloud.ps1`, run once on his PC after `az login`, which verifies the credentials against Apple over HTTPS before saving the Key Vault secret `icloud-calendar` (`-Remove` disconnects, and the password must also be revoked at Apple). The server only reads that optional secret and refuses connection write and delete requests with `501`, so the server cannot write secrets. Until the secret exists, iCloud stays disconnected and does nothing.
- **Second source behind the shared calendar reader.** Owned iCloud calendars (excluding subscriptions and unverified shares) plug in as a second source behind the shared personal calendar reader ([#2540](https://github.com/DanAakesen/jarvis/issues/2540)), so PI, Jarvis's background agent, sees iCloud events wherever it checks the calendar before adding an appointment or drive. PI still writes only to the main Google calendar, and the work calendar mirror and event alerts stay Google-only.
- **Quiet fallback, no change feed and unchanged wake limits.** iCloud discovery and reads are shared per wake or tool chain with a separate one-second Apple budget and a 15-minute pause if Apple rejects the stored password. iCloud failures record only diagnostic counts, leave Google behaviour unchanged and say nothing to the owner or to PI, so a clash with an iCloud event may be missed during an Apple outage (a failed exact lookup of an iCloud reference stays retryable). There is no change feed for iCloud yet; changes show up on the next read without a separate wake or timer. The wake size limits were not raised (offline replays keep the 18,931 and 19,125 token guards).
- **Read-only limits and what stays open.** Owner edits require verified write access and conditional version checks (`If-Match` / `If-None-Match: *`); repeating events, invitations, alarms and attachments stay read-only. Verified offline with fake CalDAV and mocked PowerShell tests only; the owner's test against a real Apple account with a throwaway calendar and the app screens (no Settings connection row yet, iPhone undo-after-delete sends reminders that the server refuses for iCloud, and Windows still reads and edits only the main Google calendar) remain open on [#2292](https://github.com/DanAakesen/jarvis/issues/2292).

### 2026-12-13 · PI reads every connected personal calendar through one shared reader ([#2540](https://github.com/DanAakesen/jarvis/issues/2540))

PI, Jarvis's background agent, now checks every connected personal calendar before adding an appointment or drive so it does not create duplicates ([#2543](https://github.com/DanAakesen/jarvis/pull/2543), merge `76f813d3b`, live 13 December, closing [#2540](https://github.com/DanAakesen/jarvis/issues/2540); meets the calendar-reading condition for [#2292](https://github.com/DanAakesen/jarvis/issues/2292)).

- **One shared reader.** One shared calendar reader is used by wake preparation, observations, change detection, the four calendar read tools and the final check before a write. The calendar list is checked once per wake or tool chain, while each read uses its own cancellation signal and defers decisions on temporary failures, throttling or incomplete pages.
- **Personal calendars only.** Only the owner's own personal calendars count: the main Google calendar plus readable native Google secondary calendars whose data owner matches the verified primary consumer account. Work calendars, other people's calendars, feeds and availability-only shares are never read.
- **Quiet fallback and unchanged writes.** When the calendar list cannot be read or ownership cannot be verified, PI reads the main Google calendar exactly as before and says nothing to the owner or to PI (recorded only as a diagnostic count). Inaccessible or deleted secondary calendars are skipped, while an expired Google sign-in still asks the owner to reconnect. PI still writes only to the main Google calendar, and work mirroring stays on the main calendar only.
- **Unchanged wake limits and room for iCloud.** The wake size limits were not raised (offline replays keep the existing 18,931 and 19,125 token guards). Optional calendar providers plug into the same reader so iCloud becomes a second source behind it later ([#2292](https://github.com/DanAakesen/jarvis/issues/2292)). Offline replays verify missing appointments, travel and single receipts across wake types; live provider consent, ownership fields, calendar coverage and phone delivery still need production verification.

### 2026-12-13 · Bring the 12 December Windows work into main ([#2539](https://github.com/DanAakesen/jarvis/issues/2539))

Brings the 12 December Windows work into `main` ([#2542](https://github.com/DanAakesen/jarvis/pull/2542), merge `53eb3646a`, closing [#2539](https://github.com/DanAakesen/jarvis/issues/2539)), while keeping the minimised Voice controls ([#2509](https://github.com/DanAakesen/jarvis/pull/2509)) and server-set 07:00 Copenhagen time for Tomorrow ([#2528](https://github.com/DanAakesen/jarvis/pull/2528)) from `main`.

- **Shared dashboard grid with layout conversion.** Home, Health, Usage, Proactive and Factory Floor and Releases share one 24-column grid with half-height steps, and saved layouts convert automatically to give finer positioning without rearranging existing pages.
- **One Chat draft and compact browser tabs.** Full Chat and side Chat share one conversation and draft with opt-in page context so switching views does not lose edits. Browser progress stays out of the tab strip so open pages keep the available space, with up to 16 shrinking tabs and a separate status for unverified openings.
- **Navigation memory, Notes, Tasks and Factory copy.** Returning to a page restores its selection and scroll position, Notes opens root notes in the folder pane with one scrolling document, Factory bulk copy includes GitHub labels, and Tasks ignores a stale task version only on the first refresh after completion so reopening a task from another device or Notes stays in sync. Verified offline by 252 Windows tests and local layout, Chat and WebView2 checks; the three alternative Voice designs remain unselected prototypes, and packaging and installation from `main` stay separate.

### 2026-12-13 · Fix duplicate sends and one-tap model removal first from the quality audits ([#2421](https://github.com/DanAakesen/jarvis/issues/2421), [#2536](https://github.com/DanAakesen/jarvis/issues/2536), [#2537](https://github.com/DanAakesen/jarvis/issues/2537))

All four quality audits (11 and 12 December) are complete. On 13 December the owner chose the two serious groups to fix first (decided, not started, nobody assigned): [#2536](https://github.com/DanAakesen/jarvis/issues/2536) (one request can send a mail or book a calendar event twice, and Jarvis can report an action done without proof) and [#2537](https://github.com/DanAakesen/jarvis/issues/2537) (removing a model deployment takes one tap with no confirmation or undo). The remaining three groups stay parked in [#2421](https://github.com/DanAakesen/jarvis/issues/2421) until those two are done: dead or wrong settings controls (17 of 82), Watch drafts erased when sign-in expires and Home saying "fresh" when nothing loaded, and the remaining Calendar, Notes and Tasks faults. Every finding is re-checked to confirm it is still wrong before fixing and labelled as new, a fix or a design gap.

### 2026-12-13 · Add note rename and document scan to the next iPhone round ([#2299](https://github.com/DanAakesen/jarvis/issues/2299))

The server work for [#2299](https://github.com/DanAakesen/jarvis/issues/2299) is live ([#2485](https://github.com/DanAakesen/jarvis/pull/2485), [#2500](https://github.com/DanAakesen/jarvis/pull/2500)), iPhone details, tags and photo attachments merged in [#2488](https://github.com/DanAakesen/jarvis/pull/2488) (confirmed in build 188), and inline photos are tracked in [#2530](https://github.com/DanAakesen/jarvis/issues/2530). On 13 December the owner approved adding the last two iPhone items to the next iPhone round (decided, not started, nobody assigned): renaming a note (including a way to clear the "needs review" mark left after an interrupted rename; the first real rename is the proof, since rename has only run on test data so far) and scanning a document into a note.

### 2026-12-13 · Park Lock Screen Approve and Decline on the Factory Live Activity ([#2297](https://github.com/DanAakesen/jarvis/issues/2297))

Closed and parked on 13 December and moved to the wishlist ([#2232](https://github.com/DanAakesen/jarvis/issues/2232)), with draft pull request [#2493](https://github.com/DanAakesen/jarvis/pull/2493) closed without merging (branch kept). No Factory step asks for that kind of approval today, so Lock Screen Approve and Decline on the Factory Live Activity would show nothing.

### 2026-12-13 · Notification sound is out of scope for good ([#2296](https://github.com/DanAakesen/jarvis/issues/2296))

On 13 December the owner decided that notification sound is out of scope for good: he controls sound on his phone, not in code. Nothing in Jarvis chooses, changes or offers a setting for notification sound, no design draws it, and nobody asks him about it again (added to [Standing rules](#standing-rules) and the Product rules in [copilot-instructions.md](../.github/copilot-instructions.md#product-rules); updates [Answerable task reminder notifications, push levels and grouping](#2026-12-13--answerable-task-reminder-notifications-push-levels-and-grouping-2296)). The remaining unbuilt parts of [#2296](https://github.com/DanAakesen/jarvis/issues/2296) (iPhone reminder buttons, "Change it", questions in a notification, Undo and per-kind settings) wait to be planned as one iPhone round with its server part (not started, nobody assigned).

### 2026-12-13 · Drop phone-origin Chat marking for Apple Maps ([#2295](https://github.com/DanAakesen/jarvis/issues/2295))

Closed as not planned on 13 December, with draft pull request [#2491](https://github.com/DanAakesen/jarvis/pull/2491) closed without merging (branch kept). The owner decided that Chat is one session where everything shows on every device, so Apple Maps opening on the phone when asked from desktop is not a problem, and [#2491](https://github.com/DanAakesen/jarvis/pull/2491) would have stopped "nearest" and "from here" asked on desktop from using the phone's position. Updates [Routes and place searches work without the iPhone, from Apple Maps on the server](#2026-12-09--routes-and-place-searches-work-without-the-iphone-from-apple-maps-on-the-server).

### 2026-12-13 · iCloud calendars wait until PI reads every calendar, and the password is stored by a one-time PC script ([#2292](https://github.com/DanAakesen/jarvis/issues/2292))

Server work for iCloud calendars sits in draft pull request [#2494](https://github.com/DanAakesen/jarvis/pull/2494) (reviewed once and findings fixed; stays draft; no iPhone screen built yet). On 13 December the owner made two decisions (decided, not started): the iCloud password is stored by a small script he runs once on his PC so the server gets no new permission to write secrets, and iCloud is connected only after PI can read every calendar (today PI reads only Google Calendar, so it could add duplicates for events already in iCloud). Teaching PI to read every calendar gets its own issue when it starts; after that, [#2494](https://github.com/DanAakesen/jarvis/pull/2494) is re-checked against `main`, the one-time PC script is written, and iCloud is tested with a throwaway calendar.

### 2026-12-13 · Old research reports and research jobs deleted from production ([#2283](https://github.com/DanAakesen/jarvis/issues/2283))

Deleted on 13 December at 13:42 on the owner's go-ahead ("delete", given on 12 and 13 December): the two saved research reports from October with their stored text (one pinned) and the two research jobs that never produced a report (one cancelled in November, one failed in December). The deletion ran as one transaction that would have rolled back if the row counts had differed, leaving zero research reports and zero research jobs in production; the 11 saved HTML apps and all other jobs were untouched. Nothing was copied first, so the deleted rows cannot be brought back. Updates [Remove the old research code and paid Runner check](#2026-12-13--remove-the-old-research-code-and-paid-runner-check-2283). Still left on [#2283](https://github.com/DanAakesen/jarvis/issues/2283): confirm that an autonomous PI run still loads its skills (first chance at the 18:00 run on 13 December), and the owner switches on pay-as-you-go at the web search provider so search 1,001 in a month is not refused.

### 2026-12-13 · Make "Add to tasks" match across iPhone and Windows ([#2199](https://github.com/DanAakesen/jarvis/issues/2199))

On 13 December the owner approved making "Add to tasks" behave the same on iPhone and Windows (today iPhone puts a suggestion straight into Personal, while Windows opens a Work suggestion in Work but loses its time). Decided, not started; it gets its own issue when it starts and needs no new sync service. The other four audit findings (step ring goal, four chart goals and the Watch protein target, which calendars show and where new events go, and workout count and PRs) remain not chosen and not started, to be asked after "Add to tasks" is done.

### 2026-12-13 · Remove Routines and presence modes from the Windows app ([#2198](https://github.com/DanAakesen/jarvis/issues/2198))

On 13 December the owner approved removing the Routines page and the three mode boxes (Present, Away, On the move) from the Windows app, leaving one Standing instruction field (decided, not started, nobody assigned). Server shims stay until TestFlight build 189 or later is confirmed on the owner's phone ([#2498](https://github.com/DanAakesen/jarvis/issues/2498)). Deleting the unused saved Routines and modes data comes last (the owner said on 13 December he needs no copy first because he never used it; the deletion still needs a production-write go-ahead at the time). Standing instruction stays, and quiet hours and the old PC tray bridge are not part of [#2198](https://github.com/DanAakesen/jarvis/issues/2198). Updates [Routines and presence modes are retired from the backend; installed clients keep working](#2026-12-10--routines-and-presence-modes-are-retired-from-the-backend-installed-clients-keep-working-2198).

### 2026-12-13 · Soul decides personality and writing everywhere ([#2524](https://github.com/DanAakesen/jarvis/issues/2524))

One text, the Soul, decides personality and writing for everything Jarvis sends—in Chat, in Voice and by itself—so the owner maintains a single voice instead of competing rules. The code keeps deciding what may be sent and what must be proven, and stops dictating wording. Decided by the owner on 13 December; not built yet ([#2524](https://github.com/DanAakesen/jarvis/issues/2524)).

### 2026-12-13 · Jarvis's live instruction text differs from the repo's text (Decision D) ([#2503](https://github.com/DanAakesen/jarvis/issues/2503))

A server update never overwrites a change the owner made to the live instruction text from Chat; instead, it stops and tells the owner. This protects live adjustments made in Chat while still keeping the repository and live instruction text aligned. Direction decided by the owner on 13 December; not built yet ([#2503](https://github.com/DanAakesen/jarvis/issues/2503)).

### 2026-12-13 · Weight comes only from Apple Health ([#2523](https://github.com/DanAakesen/jarvis/issues/2523))

Weight is never typed in; it comes from Apple Health. The `+` button on iPhone Home therefore has no Log weight action, keeping quick actions to New task, New note, New event, Log meal, Scan meal and Log workout ([#2523](https://github.com/DanAakesen/jarvis/issues/2523), built on the second iPhone round [#2498](https://github.com/DanAakesen/jarvis/issues/2498) and waiting for device acceptance).

### 2026-12-13 · Delivery fixes count only after a real event reaches the owner's phone ([#2527](https://github.com/DanAakesen/jarvis/issues/2527))

A fix to something that should reach the owner counts only when a real event has reached the owner's phone. Tests alone do not close such an issue (added to [Standing rules](#standing-rules) and [agent-context.md](agent-context.md#finish-a-task)).

### 2026-12-13 · First iPhone round: one app icon, Scan meal, work calendar switch, Notes, Dictate and build 188 fixes ([#2487](https://github.com/DanAakesen/jarvis/issues/2487))

Merges the first iPhone area round ([#2488](https://github.com/DanAakesen/jarvis/pull/2488), merge `167a6420c`, closing [#2487](https://github.com/DanAakesen/jarvis/issues/2487)), shipping iPhone screens for Scan meal ([#2302](https://github.com/DanAakesen/jarvis/issues/2302), closed; the estimate is on the build 189 test list in [#2498](https://github.com/DanAakesen/jarvis/issues/2498)), the per-event work calendar switch ([#2443](https://github.com/DanAakesen/jarvis/issues/2443), closed after the owner confirmed the iPhone switch in build 188), Notes details, tags and folder attachments ([#2299](https://github.com/DanAakesen/jarvis/issues/2299)), Dictate capture and controls ([#2301](https://github.com/DanAakesen/jarvis/issues/2301), closed; Dynamic Island and Watch remain parked on the wishlist [#2232](https://github.com/DanAakesen/jarvis/issues/2232)), and six fixes from test build 188.

- **One iPhone app icon.** By owner decision on 12 December, the iPhone app keeps one icon with no icon choice, and themes no longer change it. Any stored icon choice is ignored rather than migrated so desktop themes are not rewritten, and a phone left on an alternate icon by an older build returns to the main icon once at launch. Removing the unused alternate icon asset sets waits for a separate pull request to `main` so the CI icon check can update alongside it.
- **Build 188 fixes.** Fixes Tasks list clearance above the floating bar, uses supported widget links and a shared app intent so Home Screen widget buttons and Control Centre controls open the right page, draws widget text at full strength without dimming cached content so tinted and clear Home Screens stay readable, anchors confirmation choices to their opening button or the bottom edge, and names attached photos in the phone's local time zone instead of UTC. The one test list for the phone lives in [#2498](https://github.com/DanAakesen/jarvis/issues/2498) for TestFlight build 189.

### 2026-12-13 · X watch messages survive database save failures ([#2527](https://github.com/DanAakesen/jarvis/issues/2527))

Ensures a message about an X post still reaches the owner even when the database refuses its first save ([#2529](https://github.com/DanAakesen/jarvis/pull/2529), merge `8cb2f0a3f`, live 13 December; [#2527](https://github.com/DanAakesen/jarvis/issues/2527) stays open until a real X post reaches the owner's phone).

- **Run identifiers fit the column.** Proactive message run identifiers must fit the 36-character database field, so X watch findings use a shorter prefix that keeps the full finding identifier and longer identifiers are refused before any database write. No migration was needed because no older oversized receipt had ever been stored.
- **One bounded retry for message saves.** Saving a proactive message is the single database write that retries after execution—up to three attempts on transient database errors or dropped connections—because the existing run and message receipt prevents a hidden commit from creating a duplicate; every other write stays unretried.
- **Failed saves never close quiet and notices stay distinct.** An event whose message failed to save keeps its delivery-failure hold across later quiet judgements, expired X post text, missing reads and daily-limit waits until it is delivered or exhausts retries and sends a server held notice (updating the earlier quiet-after-hold and 15-minute text-expiry closures for delivery failures). Each server held notice for a lost X post names the stored summary and a link built only from the stored post identifier in Chat so two posts with the same summary do not collapse into one notice, while the push stays generic.
- **Integer-only database logs and stream checkpoint retry.** Database failures log only integer error numbers (number, class, state and line) and never error text, queries or parameters. X stream checkpoint failures now record their cause, and a failed heartbeat checkpoint retries after 30 seconds instead of waiting two minutes; whether checkpoint failures can miss posts remains open until production logs show their causes.

### 2026-12-13 · "Tomorrow" means 07:00 Copenhagen time everywhere ([#2199](https://github.com/DanAakesen/jarvis/issues/2199))

By owner decision on 13 December, "Tomorrow" means 07:00 Copenhagen time everywhere and is decided on the server rather than by each device's clock ([#2528](https://github.com/DanAakesen/jarvis/pull/2528), merge `d795fa830`, live 13 December; replaces the temporary 09:00 reminder-action time in [Answerable task reminder notifications, push levels and grouping](#2026-12-13--answerable-task-reminder-notifications-push-levels-and-grouping-2296)). Task reminder notifications now use 07:00 Copenhagen time (keeping the before-05:00 same-morning rule only there), proactive item snoozes accept a server-resolved `"tomorrow"` choice for the next calendar day at 07:00 Copenhagen time while keeping explicit timestamps for installed iPhone clients, and the Windows app now sends that server choice instead of calculating 09:00 locally.

### 2026-12-13 · Chat adds the inbound drive when filling an event's missing place ([#2525](https://github.com/DanAakesen/jarvis/issues/2525))

When the owner supplies a missing place for an upcoming timed event in Chat, Jarvis uses the phone's Maps driving time to add the missing inbound drive in the same turn and shows only the map used ([#2526](https://github.com/DanAakesen/jarvis/pull/2526), merge `1f2ef7715`, live 13 December; [#2525](https://github.com/DanAakesen/jarvis/issues/2525) stays open until the owner sees a drive added in real use).

- **Scoped single-turn authorisation.** Connects the existing phone route upload and calendar update under one Chat turn grant so neither a destination nor a time alone can trigger an automatic travel write. Only the inbound drive is added—a return route is never inferred—travel blocks over 12 hours including buffer are refused, and travel outcomes are reported separately from the place update while respecting drives the owner already edited or removed.

### 2026-12-13 · Azure budget check logs each run, delays after start and retries 429s ([#2518](https://github.com/DanAakesen/jarvis/issues/2518))

Fixes the standing Azure budget-check failures ([#2519](https://github.com/DanAakesen/jarvis/pull/2519), merge `e19da13bc`; [#2520](https://github.com/DanAakesen/jarvis/pull/2520), merge `6f9004a51`; both live 13 December; [#2518](https://github.com/DanAakesen/jarvis/issues/2518) closed as fixed).

- **One log line per run and HTTP classification.** Every run logs either `budget_alert.checked` with a fixed `outcome` and `attempts` or `budget_alert.check_failed` with error `kind`, HTTP `statusCode` when Azure refused, a fixed `reason` naming the failing step, and `attempts`, with no amounts, currencies or identifiers. A refused Azure cost query is recorded as kind `http` with its status code instead of `internal` ([#2519](https://github.com/DanAakesen/jarvis/pull/2519), [#2520](https://github.com/DanAakesen/jarvis/pull/2520)).
- **Delayed first check and 429 retry.** The first check runs at a random point 1 to 3 minutes after server start instead of at once, avoiding start-up collisions with the daily cost report and sibling revisions under Azure Cost Management's per-tenant quotas. Only a `429` is retried, up to four tries per run, waiting as long as `x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after` (or `Retry-After`) asks (clamped to 5 s–1 h, or 1, 2 and 4 minutes when Azure gives no time). No shared cost reading is built for now because the three Cost Management callers differ in scope, granularity, month boundary and forecast; it remains the next step if `429`s return ([#2520](https://github.com/DanAakesen/jarvis/pull/2520)).

### 2026-12-13 · Remove the old research code and paid Runner check ([#2283](https://github.com/DanAakesen/jarvis/issues/2283))

Following the owner's 12 December decision for one public web lookup (`search_web`), removes the old Codex lookup, report job, `research` model role, dedicated Runner endpoints and paid deployment smoke check ([#2517](https://github.com/DanAakesen/jarvis/pull/2517), merge `d9bb3d7af`; backend and Runner deploys live 13 December; [#2283](https://github.com/DanAakesen/jarvis/issues/2283) stays open until the next look shows the skills load and the owner has decided about the old data). This replaces the `research` model role in [Use the Codex subscription for image generation](#2026-12-03--use-the-codex-subscription-for-image-generation) and the old public-research comparison path in [Proactive calendar and research](#2026-12-07--proactive-calendar-and-research).

- **Code and configuration only; no stored data deleted.** Saved research reports and old jobs stayed readable at merge time, while new research jobs and reports are rejected and retry is disabled. Updated the same afternoon: [Old research reports and research jobs deleted from production](#2026-12-13--old-research-reports-and-research-jobs-deleted-from-production-2283) deleted the two October research reports and two research jobs in one transaction (zero remain; 11 saved HTML apps and all other jobs untouched). Client cleanup remains open.
- **Older apps and Runner status.** Older apps get fixed harmless answers (`GET/PATCH /settings` retired fields and placeholder role; `GET /usage` keeps `codexToolCallsToday: null`) until client screens update. The 1 December status-evidence rule ([Gym, cost and Status evidence](#2026-12-01--gym-cost-and-status-evidence)) stands: a configured Runner stays working between uses ([#2521](https://github.com/DanAakesen/jarvis/pull/2521), merge `35528b479`, live 13 December, restored this the same morning after [#2517](https://github.com/DanAakesen/jarvis/pull/2517) briefly showed `unknown`).

### 2026-12-13 · PI reaches the web only through `search_web` ([#2283](https://github.com/DanAakesen/jarvis/issues/2283))

By owner decision on 12 December ([#2283](https://github.com/DanAakesen/jarvis/issues/2283)), PI uses Jarvis's own `search_web` for public web lookup across Chat, Voice and background wakes, turning off Foundry's managed web reader and helper agents; this replaces the archived 16 November decision keeping Foundry's harness built-ins on ([#2495](https://github.com/DanAakesen/jarvis/pull/2495), merge `ca9a94509`, live 13 December).

- **Disabled harness capabilities by default.** All five attached skills are inline Markdown instructions and need no shell, workspace file access or helper. The repository lists the five capabilities as `false` for clarity, and the provisioner sends a single disabled default without named overrides so future capabilities inherit it, renames cannot break version creation and the alternative shell network path is closed.
- **Direct `search_web` call.** `call_tool` accepts `search_web` directly without a prior `find_tools` discovery step while keeping turn, visibility, source-switch, schema, budget and usage checks; all other tools still require discovery.

### 2026-12-13 · Morning backend round merged as one deploy ([#2515](https://github.com/DanAakesen/jarvis/issues/2515))

Ten reviewed server pull requests ([#2496](https://github.com/DanAakesen/jarvis/pull/2496), [#2497](https://github.com/DanAakesen/jarvis/pull/2497), [#2499](https://github.com/DanAakesen/jarvis/pull/2499), [#2504](https://github.com/DanAakesen/jarvis/pull/2504), [#2505](https://github.com/DanAakesen/jarvis/pull/2505), [#2506](https://github.com/DanAakesen/jarvis/pull/2506), [#2507](https://github.com/DanAakesen/jarvis/pull/2507), [#2512](https://github.com/DanAakesen/jarvis/pull/2512), [#2513](https://github.com/DanAakesen/jarvis/pull/2513), [#2514](https://github.com/DanAakesen/jarvis/pull/2514)) went in through [#2516](https://github.com/DanAakesen/jarvis/pull/2516) (merge `0d83145cd`, live 13 December) as one merge and one deploy, closing [#2515](https://github.com/DanAakesen/jarvis/issues/2515) and [#2230](https://github.com/DanAakesen/jarvis/issues/2230); each included pull request's Decision is recorded below.

### 2026-12-13 · Durable empty-observation baseline when working records are full ([#2230](https://github.com/DanAakesen/jarvis/issues/2230))

When a source's metadata cannot fit in the 8,192-byte working record, a successful empty poll writes a processed `observation.baseline` marker in the existing event queue (normal retention, no schema change, never becomes due or wakes PI) so a recovered source still reports later items ([#2514](https://github.com/DanAakesen/jarvis/pull/2514), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`; [#2230](https://github.com/DanAakesen/jarvis/issues/2230) closed). Before suppressing an apparently first observation with items, the poller checks its in-memory marker or queries the queue by source and `observation.baseline` kind so a failed poll or unrelated event cannot stand in for a successful read; the in-memory situation store invalidates active receipts on failure, matching SQL.

### 2026-12-13 · Outside tool notices and reliable withdrawal ([#2237](https://github.com/DanAakesen/jarvis/issues/2237))

Only an explicit read-only declaration without a conflicting destructive hint exempts an outside tool from advance recording in a wake, and rehearsals skip calls that could change something ([#2513](https://github.com/DanAakesen/jarvis/pull/2513), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`; [#2237](https://github.com/DanAakesen/jarvis/issues/2237) stays open to check at the next look).

- **Minimal notice content and honest withdrawal.** Notices identify the service and a short operation from the catalogue identifier while omitting inputs, results, remote descriptions and error text; reported success remains unverified. Cancellation is checked immediately before local or remote dispatch, a fresh notice is withdrawn (with one retry against the same row) if the call never started or proved a no-op, and uncertainty is kept for calls that lost their response.
- **Bounded mail and memory notices.** Label changes read message metadata once before writing, skip already matching labels and identify mail with the same bounded subject and sender as archive and reply; memory notices use readable categories instead of internal keys. Reuses the receipt store, delivery retry and conformance guard with no schema change.

### 2026-12-13 · Owner-safe tasks, reminders, calendar edits and work mirror ([#2246](https://github.com/DanAakesen/jarvis/issues/2246))

Hardens background wakes, legacy task-list handling, calendar series splits and the work calendar mirror so owner edits and removals stick ([#2506](https://github.com/DanAakesen/jarvis/pull/2506), [#2507](https://github.com/DanAakesen/jarvis/pull/2507), [#2512](https://github.com/DanAakesen/jarvis/pull/2512), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`).

- **Wake boundaries for tasks, reminders, Inbox and calendar.** A wake adds uncovered work only; editing existing tasks, changing reminders and Inbox capture or closure require a foreground owner request, enforced server-side even with an exact line version. The 07:00 message and its shorter fallback deduplicate as one delivery. For calendar updates in a wake, the 2026-12-09 owner decision ([#2267](https://github.com/DanAakesen/jarvis/issues/2267)) stands: `calendar_update_event` may change an entry the owner made himself (no proof row and no Jarvis mark), tells him from what to what in its receipt and records proof of the write so his later edit sticks; an entry Jarvis made changes only while it still has Google's exact version of Jarvis's last write, and missing proof or a later owner edit refuses the change. This replaces the 2026-12-09 rule ([#2267](https://github.com/DanAakesen/jarvis/issues/2267), [#2269](https://github.com/DanAakesen/jarvis/issues/2269)) allowing a wake to patch or rewrite a travel block: in a wake the travel tool adds only a missing block and leaves an existing block alone, while foreground requests still can ([#2506](https://github.com/DanAakesen/jarvis/pull/2506)).
- **Legacy task-list conflict safety.** This replaces the 2026-12-12 merge part of [#2476](https://github.com/DanAakesen/jarvis/pull/2476): when both legacy and current task lists exist and any old-list task is unmatched, nothing is merged, both notes stay untouched (`unmatched_legacy_task`), only the current note supplies tasks and reminders, and one Chat notice names both paths; a lone old list still renames as before ([#2506](https://github.com/DanAakesen/jarvis/pull/2506)). That server-sent Chat notice bypasses the PI cap, deduplicates across restarts and retries at most twice on failure while the old path remains ([#2512](https://github.com/DanAakesen/jarvis/pull/2512)).
- **Removed tasks stay removed and travel links keep recent IDs.** Confirmed wake task receipts check both the original job key and a SHA-256 digest of stable source, identity, normalised wording, date and time (migration `0144`, `task_digest`) so renumbering, reprioritising or changing destination cannot restore a deleted task while a separate deadline or source remains allowed. Travel proofs retain the newest twelve identifiers and match opposite one-end requests by a hash of route and original interval without storing readable calendar data ([#2512](https://github.com/DanAakesen/jarvis/pull/2512)).
- **Work mirror proof and safe series splits.** This narrows the 2026-12-11 work mirror cleanup ([#2419](https://github.com/DanAakesen/jarvis/pull/2419)) and the 2026-12-09 recurring calendar split rules ([#2291](https://github.com/DanAakesen/jarvis/issues/2291)): switching the mirror off removes only invitations Jarvis can prove it added, so events mirrored before this change stay on the work calendar (manually invited guests stay untouched and private events stay private), and an unsafe Google `"this and later"` split (counted exclusions, extra `RDATE`s, incomplete paging, ambiguous schedule changes or mismatched/cancelled `409` retries) is refused with an explanation instead of written. Removing the configured invitation in Google opts that event out; free edits or switch-off mark cleanup `cleared` so only a Busy event turns a missing invitation into a new opt-out, while seeing the guest return re-arms opt-out without granting removal authority. These two mirror rules were decided by the Orchestrator from the owner's standing rules; the owner's confirmation is pending on [#2246](https://github.com/DanAakesen/jarvis/issues/2246) ([#2507](https://github.com/DanAakesen/jarvis/pull/2507)).

### 2026-12-13 · Evening reflection creates the Vault map for Chat and Voice only ([#2502](https://github.com/DanAakesen/jarvis/issues/2502))

The curated Vault map (`PI/Notes/Vault map.md`) is for Chat and Voice only and is left out of wakes (including the morning About me seed) so wakes do not grow; it was never in a wake in practice, and this replaces the 2026-12-09 mention in [#2259](https://github.com/DanAakesen/jarvis/issues/2259) that the brain's indexed context keeps the Vault maps ([#2505](https://github.com/DanAakesen/jarvis/pull/2505), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`; [#2502](https://github.com/DanAakesen/jarvis/issues/2502) stays open for proof at the evening reflection). When no map exists yet, the evening reflection asks the model to select 10 to 30 notes; once one exists, `null` keeps it. The server still builds every link from indexed files with no server-authored fallback selection, and each completed reflection logs a fixed `vaultMap` outcome code.

### 2026-12-13 · Live X post text survives a failed wake within its 15-minute window ([#2226](https://github.com/DanAakesen/jarvis/issues/2226))

This replaces the 2026-12-12 detail in [#2463](https://github.com/DanAakesen/jarvis/pull/2463) that reading live X post text consumes it: the post text is read without being consumed and lives 15 minutes from arrival (memory only, at most 128 posts, 8,000 characters of post and 1,500 of quoted text, without extending on failure) so retries after a failed wake still have the text ([#2504](https://github.com/DanAakesen/jarvis/pull/2504), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`; updated the same afternoon by [Notify the owner when an unread X post cannot be read in time](#2026-12-13--notify-the-owner-when-an-unread-x-post-cannot-be-read-in-time-2226)). "Never twice" remains enforced by the event queue and finding ID rather than the text store; no durable copy is kept, and a restart or late retry past the 15-minute window settles the event as `unread:text_unavailable` without refetching or marking it sent.

### 2026-12-13 · Failed wakes record where they stopped before changing wake limits ([#2255](https://github.com/DanAakesen/jarvis/issues/2255))

Before considering changes to how PI runs, `pi.brain_run` records where a wake stopped (`stage`, `round`, `attempt`, `headersReceived`, optional `firstEventMs`, `sawModelActivity`, frozen `mcpRequests`/`mcpCompleted` counters, stream `reqId` join and `pi.stream_cancelled` with explicit `cancelConfirmed`) to distinguish header waits, stalled streams and outstanding tool requests ([#2497](https://github.com/DanAakesen/jarvis/pull/2497), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`). Retries, the 60-second headers limit, the 240-second wake limit, warm-up, billing and wake text stay unchanged.

### 2026-12-13 · Answerable task reminder notifications, push levels and grouping ([#2296](https://github.com/DanAakesen/jarvis/issues/2296))

Adds backend support for actionable task reminder alerts (`done`, `in_one_hour`, `tomorrow`) via owner-authenticated `POST /now/reminders/:id` and APNs stacking/interruption levels ([#2499](https://github.com/DanAakesen/jarvis/pull/2499), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`, migration `0143`).

- **Opt-in compatibility and quieter levels.** Installed clients keep their existing categories, levels, sounds and batching (receiving thread IDs for stacking only); clients opt in with `reminderActions: true` after registering `jarvis.reminder`, and hidden previews or action-save errors omit buttons. Capable devices get separate task alerts so one answer never applies to a batch. Under the design's level policy (`push/notification-kind.ts`), Factory results and the morning brief arrive silently on the new app (updated the same afternoon by [Notification sound is out of scope for good](#2026-12-13--notification-sound-is-out-of-scope-for-good-2296): notification sound is out of scope for good and the owner controls sound on his phone), only Needs you and task reminders request time-sensitive delivery, remaining alerts (including calendar events) stay active, and no critical alerts are used.
- **First-answer-wins completion and snooze rules.** SQL checks the original delivery under lock so only the first answer wins; `done` uses the version-checked task writer for a unique match and returns explicit outcomes (`409 changed`, `409 moved`) without replaying unverified completions. Snoozes schedule once without changing task deadlines or repeat cadence (using an earlier or coincident repeat when one falls first, and retiring pending snoozes on owner or ticker cancellation). `in_one_hour` is elapsed time; `tomorrow` initially used `tomorrowLocalTime` at 09:00 Copenhagen time (same morning before 05:00) until [#2199](https://github.com/DanAakesen/jarvis/issues/2199) settled 07:00 vs. 09:00 (superseded the same day by ["Tomorrow" means 07:00 Copenhagen time everywhere](#2026-12-13--tomorrow-means-0700-copenhagen-time-everywhere-2199)). Ordinary automatic snoozes keep 22:00–07:00 quiet hours as they are today (moving to 07:00 and returning `too_late` if 24 hours past deadline), while explicit schedules and remind-at-due tasks can still fire overnight; retiring quiet hours noted on 2026-12-08 ([#2219](https://github.com/DanAakesen/jarvis/issues/2219)) is not decided and [#2198](https://github.com/DanAakesen/jarvis/issues/2198) stays open. Schema stays in place on rollback.

### 2026-12-13 · Proactive wake log and independent Chat handoff state ([#2294](https://github.com/DanAakesen/jarvis/issues/2294))

Adds owner-only `GET /proactive/wakes` using each admitted wake as the unit of history—including silent and failed wakes—showing server-verifiable outcomes while keeping source content out of outcome lines ([#2496](https://github.com/DanAakesen/jarvis/pull/2496), merged in [#2516](https://github.com/DanAakesen/jarvis/pull/2516) `0d83145cd`, migration `0142`; [#2294](https://github.com/DanAakesen/jarvis/issues/2294) stays open for the iPhone screen).

- **Separate notice link.** Admission and outreach accounting stay unchanged: only original model settlement paths write `batch_id`, while server decisions and delayed notices link through a separate `notice_wake_id` so they cannot move X prompt counters, outreach/digest timestamps or ratings joins.
- **Independent Chat handoff.** Selecting a finding for Chat (`POST /proactive/items/:id/conversation`) records `conversationState: "asked_in_chat"` independently of its Inbox disposition, leaves unseen findings unseen, rolls back to 404 if missing between lookup and write without altering the previous selection, and keeps the existing four-value `state` compatible with installed clients.

### 2026-12-13 · Windows minimised voice call takes the composer's place ([#2335](https://github.com/DanAakesen/jarvis/issues/2335))

Completes the Windows part of [#2335](https://github.com/DanAakesen/jarvis/issues/2335) so a running voice call replaces the shared composer with a voice bar instead of leaving a text field beside it ([#2509](https://github.com/DanAakesen/jarvis/pull/2509)).

- **Minimised means away from the voice screen.** On Windows, a minimised call is one running on Home or with the widget folded to its Mini bar; no separate minimise button is added because the approved Windows voice design has none.
- **Shared ring button.** The Mini bar's trailing button uses the same outlined accent ring as the dock composer so every Windows composer matches.

### 2026-12-13 · Rename a note within its folder and keep every link to it ([#2299](https://github.com/DanAakesen/jarvis/issues/2299))

Adds `PATCH /notes/note` to rename a Markdown note within its folder and update self-links, backlinks and canonical links in the managed Vault map in one non-forced Git commit ([#2500](https://github.com/DanAakesen/jarvis/pull/2500)), completing the server parts of [#2299](https://github.com/DanAakesen/jarvis/issues/2299).

- **Splice path ranges only.** Uses the already-locked `micromark` parser and helpers to rewrite only concrete link destination ranges on checked Git bytes without regenerating Markdown, keeping raw HTML, code, YAML, formatting and line endings intact, reparsing every edited file to confirm link integrity and refusing ambiguous, frontmatter, label or canvas-breaking edits.
- **Same-folder, unique-name scope.** Shares the Vault link resolver across graph, rename and attachments, requires unique old and new basenames across folders and keeps renames in one folder so attachments, relative links and task scope stay stable; open and completed task identities and automatic reminder keys are verified so no reminder breaks.
- **Single Git publish and locked SQL recovery.** Reads visible Markdown and canvas blobs directly from Git rather than trusting truncated index links, publishes one non-forced ref update carrying the original creation date, and records a single recovery journal entry under the owner preferences row lock (`renameRecovery`: `finishing` or `needs_review`). Recovery fast-forwards for 24 hours, verifies published vs. rejected commits by Git ancestry in read-only mode afterwards and moves pins, visits and proactive evidence in one SQL transaction.

### 2026-12-12 · `search_web` is the only web lookup, with raised credit caps and one quick retry ([#2283](https://github.com/DanAakesen/jarvis/issues/2283))

By owner decisions on [#2283](https://github.com/DanAakesen/jarvis/issues/2283), Jarvis's own web search (`search_web`) is the only way to the web, and pay-as-you-go after the 1,000 free monthly credits is accepted ([#2492](https://github.com/DanAakesen/jarvis/pull/2492)).

- **Higher spending guard.** Jarvis's default spending caps rise to 2,000 provider credits per UTC month and 150 per UTC day (overridable by configuration).
- **Bounded retry and conservative accounting.** `search_web` retries once immediately on network errors or 5xx responses only when at least 3 seconds remain of the 8-second Voice budget and the credit caps still allow a second attempt; 4xx refusals, malformed 200 bodies, timeouts and caller cancellations are never retried. One `dbo.web_search_calls` row is recorded per invocation, summing credits across attempts and counting 1 credit for any failed attempt whose provider billing cannot be ruled out so the guard never under-counts.

### 2026-12-12 · Usage routes for the Azure bill and GitHub limits ([#2300](https://github.com/DanAakesen/jarvis/issues/2300))

Adds `GET /usage/azure` and `GET /usage/github` backed by shared Cost Management and in-memory cache modules (`azure-cost.ts`, `usage-cache.ts`) with no new SQL table ([#2490](https://github.com/DanAakesen/jarvis/pull/2490)).

- **In-memory cache and refresh bounds.** Azure answers cache for 1 hour (cost updates a few times a day and Cost Management throttles per scope) and GitHub answers for 15 minutes, with one refresh at a time per provider (25 s Azure / 15 s GitHub timeout), at most one retry every 5 minutes after a failure, stale-while-revalidate serving of expired answers and `refreshError` preserved alongside the last good answer on failure.
- **Periods and currency.** Days follow calendar days in the owner's time zone (`JARVIS_GOOGLE_TIME_ZONE`, default `Europe/Copenhagen`); an Azure day is `complete` only before the current UTC date and on or before `billedThrough`. Previous periods span the exact same number of days immediately before the active period. Money is summed in millionths and returned to four decimals in Azure's billing currency with no currency conversion; mixed currencies or a mismatched budget currency are refused.
- **GitHub plan-derived allowances.** GitHub allowances come from the account plan read in the existing 15-minute `GET /user` call against a checked-in allowance table rather than an owner-maintained list (optional env overrides remain unused by default). Ambiguous or unknown-plan limits are omitted, Actions allowances are tracked in USD compute ($12 Free, $18 Pro per month) alongside reported minutes before runner multipliers, and limits count against the UTC calendar month.

### 2026-12-12 · Voice connection tool activity events for the orb's Acting state ([#2323](https://github.com/DanAakesen/jarvis/issues/2323))

The Voice socket always sends `jarvis.voice.tool.started` and `jarvis.voice.tool.finished` without an opt-in handshake, because all four clients ignore unknown event types ([#2489](https://github.com/DanAakesen/jarvis/pull/2489)).

- **Opaque privacy-safe payload.** Events carry only a server-generated opaque per-tool ID and the server's active `running` count, omitting tool names, kinds and arguments so clients show the orb's Acting state without exposing tool details.
- **Finish boundary.** Finished events fire on the MCP tool-done signal, or approximate completion at the next reply text, turn boundary or stream end when a harness-internal call completes without an explicit done signal.

### 2026-12-12 · PI rebuild round 1: what matters and follow-through ([#2481](https://github.com/DanAakesen/jarvis/issues/2481))

On 12 December the owner committed to all five steps of [#2480](https://github.com/DanAakesen/jarvis/issues/2480) and held `#2464`/`#2479` so its reviewed reader becomes part of standing watches. Round 1 ships steps 1 and 2 ([#2482](https://github.com/DanAakesen/jarvis/pull/2482), [#2486](https://github.com/DanAakesen/jarvis/pull/2486), migration `0141`).

- **No setup list or fixed taxonomy.** Jarvis derives what matters from the whole priorities note, linked notes and allowed evidence without requiring owner setup or fixed categories; owner corrections win and removals stick ([#2482](https://github.com/DanAakesen/jarvis/pull/2482)).
- **Existing authority and spend limits.** Follow-through runs alongside the picture of what matters under existing authority, enabled sources, one PI agent, one queue, unchanged daily allowance and the 100 DKK monthly cap (warning at 15 DKK remaining) ([#2482](https://github.com/DanAakesen/jarvis/pull/2482), [#2486](https://github.com/DanAakesen/jarvis/pull/2486)).
- **Complete each job and account per change.** A confirmed commitment produces the calendar entry, missing travel and one short report in the same look; a real obligation produces one Vault task even when reworded; doubt merits one question and no write. Each change's success is counted separately with bounded retries and recovery handles rather than inherited from the batch ([#2486](https://github.com/DanAakesen/jarvis/pull/2486)).

### 2026-12-12 · Notes backend: folder attachments, index-computed tags and Git file dates ([#2299](https://github.com/DanAakesen/jarvis/issues/2299))

Ships the non-rename Notes backend capabilities while keeping link-rewriting rename in its own pull request ([#2485](https://github.com/DanAakesen/jarvis/pull/2485)).

- **Attachments as Git blobs beside the note.** Uploads accept PNG, JPEG, GIF, WebP and PDF verified by content sniffing (5 MiB upload limit, 10 MiB read limit, at most 20 files per folder), choose vault-unique names, verify embeds and serve reads by resolving the embed target from an existing note.
- **No extra metadata store.** Tags are computed from existing indexed note text with dedicated fenced/inline code detection, and note dates come from Git commit history at the file path.

### 2026-12-12 · Dictate capture route with durable intent and serialized Undo ([#2301](https://github.com/DanAakesen/jarvis/issues/2301))

Adds `POST /capture` and `DELETE /capture/:undoId` (migration `0140`) so one spoken capture files a task, note or order without asking which ([#2484](https://github.com/DanAakesen/jarvis/pull/2484)).

- **Safe fallback and note filing.** Captures fall back to a note under `Personal/Dictated/` (with list markers escaped) whenever the deciding model or task parser is missing, fails or reports confidence below `0.75`.
- **Intent-first idempotency and Undo locking.** Exact intent (kind, target, content hash and a per-note capture token) is stored before the first Vault write so retries and Undo match strictly and the first result wins. Apply and undo serialize under SQL `sp_getapplock`, and once Undo starts, the capture is never re-applied or re-reported as saved.
- **Retention and immediate orders.** Undo IDs remain valid for 24 hours and the owner text stored in the receipt is cleared within about 1 hour after filing. Orders start immediately as ordinary Chat turns and cannot be undone (no in-memory hold window).

### 2026-12-12 · Scan meal estimate uses cheapest vision model and existing capture vocabulary ([#2302](https://github.com/DanAakesen/jarvis/issues/2302))

Adds `POST /health/meals/estimate` without a SQL migration or per-session vision budget reservation ([#2483](https://github.com/DanAakesen/jarvis/pull/2483)).

- **Model and spend accounting.** Estimates call the cheapest priced vision deployment (`gpt-6-luna` at low effort, falling back to the owner's configured vision model) and record spend under the vision role outside the Proactive budget.
- **Existing storage vocabulary.** A confirmed photo estimate is stored with the existing `photo` + `estimate` capture fields rather than adding a schema enum; `photo_estimate` exists only as a write-side API label.

### 2026-12-12 · Vault task lists renamed to `Personal tasks.md` and `Work tasks.md` ([#2475](https://github.com/DanAakesen/jarvis/issues/2475))

Renames the two Vault task lists from `Personal/Task inbox.md` and `Work/Task inbox.md` to `Personal/Personal tasks.md` and `Work/Work tasks.md`, defined once in `apps/backend/src/vault/task-paths.ts` ([#2476](https://github.com/DanAakesen/jarvis/pull/2476)).

- **Atomic sync-time migration instead of manual rename or SQL migration.** `VaultGithubClient.move()` adds an optional `expectedTargetSha` so merging into an existing target and deleting the legacy file happens in one optimistic-concurrency Git commit. Path-keyed persisted state (`dbo.notes_preferences` and `dbo.proactive_items.evidence_json`) updates in place with one-time crash-recovery reconciliation on startup sync; reminder and dedup tables were verified path-independent.

### 2026-12-12 · `browser_do` three-state completion verification and navigation-only completion ([#2470](https://github.com/DanAakesen/jarvis/issues/2470))

Fixes simple "open this" goals reaching the page and then failing after 20 steps ([#2474](https://github.com/DanAakesen/jarvis/pull/2474)).

- **Three-state verification and deterministic navigation.** Completion verification returns `complete`, `not_complete` or `unavailable` (fixing the Foundry `max_completion_tokens` 400 and stopping retry loops on provider error). Allowlisted navigation-only goals complete deterministically once navigation commits with a non-empty matching same-tab snapshot and no sign-in, consent or error interstitial.
- **Honest unverified status.** Opened-but-unverified runs return `{ status: 'unverified', verification: 'unavailable', acted: false }` and emit an additive optional `status: 'opened_unverified'` on `tool-call-finished` and `/conversation/history` `toolCalls` while keeping `outcome: 'ok'`.

### 2026-12-12 · Factory task `issueLabels` cached in memory with three-state omission ([#2469](https://github.com/DanAakesen/jarvis/issues/2469))

`GET /factory/tasks` returns linked GitHub issue labels by caching `issueLabels` in the existing `FactoryBoardCache` (60 s TTL, invalidated by webhooks and task actions) seeded from board loads with a batched GraphQL fallback (50 issues per query), avoiding a SQL column or migration ([#2472](https://github.com/DanAakesen/jarvis/pull/2472)). Unverified or failed reads omit `issueLabels` rather than fabricating `[]`, keeping a strict three-state contract (`string[]`, `[]` or omitted).

### 2026-12-12 · X watch delivery, deploy handover, gap catch-up and per-event wake settlement ([#2462](https://github.com/DanAakesen/jarvis/issues/2462))

Fixes missed and delayed watched-account X posts across four changes without adding a SQL migration or infrastructure change ([#2463](https://github.com/DanAakesen/jarvis/pull/2463), [#2467](https://github.com/DanAakesen/jarvis/pull/2467), [#2477](https://github.com/DanAakesen/jarvis/pull/2477), [#2478](https://github.com/DanAakesen/jarvis/pull/2478)).

- **Per-event wake settlement and X prompt-wake budget.** `background_outreach:sent` settles only events cited by the message and preserves `held:<reason>` instead of flattening a batch; explicit per-event quiet reasons (`not_worth_message`, `text_unavailable`, `inbox_only`, `morning_check_in`, `action_only`) keep the last three neutral in `TrackRecord`, and scheduled looks also consume `takeLiveSourceContext`. Matched X watches stay background class with burst folding, exclude reset echoes and get 6 persisted prompt wakes per day (bypassing the daily spend hold while more than 6 daily turns remain, the 100 DKK monthly cap holds and more than 20 minutes remain before 07:00) ([#2463](https://github.com/DanAakesen/jarvis/pull/2463)).
- **Stream shutdown, bounded gap catch-up and quoted posts.** The X Filtered Stream closes in Fastify `preClose`, persists its gap checkpoint (`x_watch.stream_checkpoint`) in internal settings, runs bounded gap catch-up (`>= 15 s` gap, `<= 4 h`, `<= 20` primary posts, `<= 25` queries of 10, no pagination, respecting the daily cap and surfacing `catchup_failed`/`catchup_truncated`), expands quoted posts (`referenced_tweets.id`) within existing wake size guards, and counts every returned search post and `includes.tweets` ID against daily reads and the cap ([#2467](https://github.com/DanAakesen/jarvis/pull/2467)).
- **Exclusive deploy handover lease and backoff hardening.** One exclusive SQL lease in the checkpoint row coordinates deploys via a handover request (2 s/10 s poll, SQL write fencing, 30 s local watchdog against 40 s SQL expiry and `preClose` fallback), publishes stream status changes directly to the SQL source store, and reserves fast 5/10/20/40 s backoff for explicit `TooManyConnections` refusals without an exhausted rate-limit bucket while unknown or exhausted 429s keep conservative backoff across deploys ([#2477](https://github.com/DanAakesen/jarvis/pull/2477)). Follow-up hardening aborts catch-up and retains the gap if post-store retries exhaust (keeping billing-only receipts counted without blocking later delivery), caps provider waits and persisted retry deadlines at 15 minutes (`retry_capped`, except the UTC midnight daily cap), retries a thrown lease renewal once after 2 seconds, repeats yield requests during the first minute while blocking reclaim of an unexpired lease to cancel yield, and checks lease holder/expiry under lock on status merges ([#2478](https://github.com/DanAakesen/jarvis/pull/2478)).

### 2026-12-12 · Non-generic iPhone page wrappers and Simulator view-type size guard ([#2454](https://github.com/DanAakesen/jarvis/issues/2454))

Stops main-thread Swift type-resolution stack overflows on Notes, Proactive, Usage and Calendar event sheets ([#2465](https://github.com/DanAakesen/jarvis/pull/2465)).

- **Erased shared wrappers and section boundaries.** Shared iPhone page wrappers (`JarvisPageChromeScaffold`, `JarvisPageScaffold`, `JarvisScrollPageScaffold`, the header modifier and `JarvisPushedPageChrome`) are non-generic and erase slot views; large bodies end sections with `jarvisTypeBoundary()` rather than wrapping individual list rows.
- **CI proxy limits.** The Simulator view-type size guard enforces reflected type-name length `<= 8,000` and nesting depth `<= 90` as portable proxy limits; the 256 KB Simulator stack run is a sanity check only.

### 2026-12-12 · iPhone build 180 feedback round: Health loading, navigation, 5-day Calendar and Home Screen widgets ([#2455](https://github.com/DanAakesen/jarvis/issues/2455))

Addresses build 180 feedback across four changes ([#2457](https://github.com/DanAakesen/jarvis/pull/2457), [#2458](https://github.com/DanAakesen/jarvis/pull/2458), [#2466](https://github.com/DanAakesen/jarvis/pull/2466), [#2468](https://github.com/DanAakesen/jarvis/pull/2468)).

- **Health first-load resilience and 13-week-first history.** Health reads that return no answer (cancelled or invalidated by an in-flight upload) stay loading and retry up to 3 times instead of failing as "Could not load"; Offline means unreachable after retries only (not timeouts, 503 or 429). Year-long Health histories load 13 weeks first and then the year (a failed year read keeps the 13-week snapshot as current and partial), and workouts split at 13 weeks plus the rest ([#2457](https://github.com/DanAakesen/jarvis/pull/2457)).
- **Navigation chrome, More wheel and header status.** Navigation draws the single bottom fade (no separate backdrop strip and no footer fades) and floating surfaces floor at `0.92` opacity with Appearance floors; the More wheel opens on the middle of the whole list (Health) at vertical screen centre, marks the current page with a dot, and uses taller 64 pt rows with 34 pt titles and single-row Glow-tuned subtle light. Proactive, Status and Usage show their status in header `info:` ([#2458](https://github.com/DanAakesen/jarvis/pull/2458), [#2468](https://github.com/DanAakesen/jarvis/pull/2468)).
- **5-day Calendar view.** Replaces the 7-day Week view with a 5-day view starting from the selected day (paging by 5 days), clips paging sideways only so views scroll behind the bottom backdrop, shows the all-day row only when needed and uses shared dense-grid exception roles (`event` 11 pt, `gridLabel` 10 pt) ([#2458](https://github.com/DanAakesen/jarvis/pull/2458), [#2468](https://github.com/DanAakesen/jarvis/pull/2468)).
- **Shared Home Screen widget presentation.** `jarvisWidgetPresentation` renders full colour with background as designed, draws the agreed surface itself when the full-colour background is removed, and uses one accented group in dark-scheme light ink, a full-strength mark and opaque button labels on a translucent fill for tinted and clear modes. Upcoming (medium and large) fills free rows with coming days' tasks and drops flexible bands ([#2466](https://github.com/DanAakesen/jarvis/pull/2466)).

### 2026-12-12 · Windows Calendar work-mirror switch and safe saved-theme merges ([#2443](https://github.com/DanAakesen/jarvis/issues/2443), [#2420](https://github.com/DanAakesen/jarvis/issues/2420))

In the Windows app, "Add to work calendar" is a switch matching "All day" and follows the edited event directly (no Show as Free or series scope in the dialog, showing the server message on refusal), and saved-theme edits merge into the freshly read account list by ID rather than overwriting from a local copy ([#2461](https://github.com/DanAakesen/jarvis/pull/2461)).

### 2026-12-12 · Morning `vault_search` validation and post-wake `pi_turn` delivery updates ([#2453](https://github.com/DanAakesen/jarvis/issues/2453))

`vault_search` (`kind: 'tasks'`) runtime validation accepts optional `k` (`1..40`, default `40`) and `query` up to `maxQueryLength` (`500`) to match its `inputSchema` (fixing the morning "broader task check failed" error), and `PiStore.recordTurnDelivery` updates `dbo.pi_turn` (`push_count`, `activation_result`) by `activation_id` after post-wake deliveries (`runScheduledOnce`, `runTick`, `flushReadyActionReceipts`) without a SQL migration ([#2456](https://github.com/DanAakesen/jarvis/pull/2456)).

### 2026-12-12 · No repeating tasks planned; repeats anchor to the set day ([#2298](https://github.com/DanAakesen/jarvis/issues/2298))

By owner decision on 12 December, the owner has no repeating tasks and nothing more is built for them ([#2298](https://github.com/DanAakesen/jarvis/issues/2298) closed as not planned). The existing completion path in [#2425](https://github.com/DanAakesen/jarvis/pull/2425) stays as built; if a task ever repeats, it repeats on the day the owner set rather than on the day it was ticked off.

### 2026-12-12 · Area rounds, fast and full iPhone CI lanes, and TestFlight before merge ([#2471](https://github.com/DanAakesen/jarvis/issues/2471))

Replaces slow per-fix iPhone PR gates with area rounds, a fast PR check lane and an on-demand/nightly full Simulator lane so macOS runners stay fast and device testing happens before merge.

- **Area rounds instead of PR per fix.** Work is grouped by area (iPhone and Watch; Windows; backend when items touch the same files) with one round issue and one round branch named `round/<area>-<round issue number>` (for example `round/iphone-2455`). Developers add fixes to the round branch instead of opening a PR per fix, and what the owner approves merges in one go.
- **Two iPhone CI lanes.** Every PR push runs the **fast lane** (required to merge via **CI result**): full iPhone app compile with every embedded target, built/source icon checks, `JarvisCore` build and tests, design guard, view type catalogue `--check` and the single-Simulator view-type size guard (`JarvisViewTypeProbe` launched directly via `simctl launch --console ... --ui-test-view-types --view-types-exit`, with no XCUITest tap-through and no pictures). The **full lane** (Simulator tap-through of every page, `--ui-test-device-data` freeze guard, and design and legibility pictures on both Pro and Pro Max) runs only on manual dispatch (`gh workflow run ios-ci.yml --ref <branch> -f full=true`) and on the nightly schedule against `main`, failing red (and routed through the existing `workflow_run.failure` / GitHub Actions notification path) when main regresses.
- **TestFlight before merge, `ios-testflight` environment rule, and honest verification.** For an iPhone round, cut a TestFlight preview from the round branch before merge (`gh workflow run ios-testflight.yml --ref round/<name> -f branch=round/<name>`). With owner approval, the `ios-testflight` GitHub environment deployment branch policy was updated to allow `main` and `round/*` (matching the workflow's "Validate dispatch branch" check that requires `--ref` and `-f branch` to match). Because workflow code on a round branch runs with the signing keys before merge, developers must not change `.github/workflows/ios-testflight.yml` or its scripts on a round branch; such changes go through a normal PR to `main`. Fixes are called unproven until verified on the owner's phone.
- **Narrow parallel review.** Independent review stays narrow — production data, sign-in and permissions, infrastructure and deploy (including sensitive workflows), money and PI-critical behaviour — and runs alongside CI checks rather than waiting for them to finish.

### 2026-12-12 · iPhone Health overview page and rolling period selector ([#2447](https://github.com/DanAakesen/jarvis/issues/2447))

Health › Overview becomes a full seven-card page and the period selector works across every Health tab ([#2448](https://github.com/DanAakesen/jarvis/pull/2448)).

- **Rolling periods vs. calendar week.** The Health period selector means rolling windows of 7 days, 4, 13 and 52 weeks on every tab (whole weeks ending today, so every block is a full 7 days, today is excluded from averages and at-target counts, and partial weeks draw faded; Body also keeps All). The Overview's weekly goal cards stay on the calendar week (Monday first) and hide the period selector.
- **Server goals only.** Overview cards and period charts use server goals only: where a goal is missing on the server, the goal element and its status are left out rather than filled from phone-only goals. The body-fat track spans the 12-week range until a server body-fat goal exists, when it becomes start-to-goal without a layout change.
- **Year-wide reads, derived cache and placeholders.** Every Health read spans a year up front (workouts split so the newest are never cut) so switching periods needs no new request; `JarvisHealthDerived` memoises parsed rows per snapshot so view bodies never parse dates or build formatters. First-load placeholders use `JarvisSkeletonLine` until [#2424](https://github.com/DanAakesen/jarvis/issues/2424)'s shared placeholder lands. All Health text moves to the shared Jarvis type roles, removing the last allow-list from the `systemTextStyle` design guard.

### 2026-12-12 · iPhone Calendar swipe reset, narrow event titles, Voice spacing and panel edge light ([#2449](https://github.com/DanAakesen/jarvis/issues/2449))

Follow-up to the iPhone design round ([#2450](https://github.com/DanAakesen/jarvis/pull/2450)).

- **Narrow event titles and swipe reset.** Narrow overlapping Calendar event blocks lay out their title in whole lines measured in the title's face (`JarvisNarrowTitle` in `JarvisCore`) instead of breaking after any character, keeping words whole where they fit, avoiding a lone trailing letter and never drawing a half-cut line. Calendar sideways paging resets via `@GestureState` whenever a drag is interrupted, blocked or leaves the active scene, and Voice state, captions and controls scale with Dynamic Type using shared spacing tokens.
- **Panel edge light stays.** The panel edge light on cards (the top-left radial wash and short top accent line in `JarvisPanelBackground` / `.jv-panel`) is the approved design, tied to the Glow and Gradient settings and absent at Glow 0; it is not a one-sided colour border and stays.

### 2026-12-12 · Shared JarvisCore date formatters and device-cache PR gate ([#2435](https://github.com/DanAakesen/jarvis/issues/2435))

Fixes the Usage main-thread freeze and Proactive slowdown observed on TestFlight 179 ([#2437](https://github.com/DanAakesen/jarvis/pull/2437)).

- **Reuse formatters and precompute derived data.** Date parsing and formatting in `JarvisCore` (`JarvisInsightsDates`, `JarvisNotesGrouping` and Proactive sorting/grouping) reuse shared formatters and calendars instead of allocating per call, and expensive derived data (`JarvisUsageSummary` UTC day keys) is computed once per report instead of on every SwiftUI redraw.
- **Notes crash unproven.** The Notes crash was not reproduced in the Simulator under any tested data shape and is unproven (no build 179 crash report exists; Notes shares the reused date-formatter fix, but whether that caused the Notes crash is unproven).
- **Device-cache PR gate.** The iPhone PR gate keeps a phone-sized device-cache run (`--ui-test-device-data`) that fails if a page blocks the main thread for 5 s or more, alongside opening every destination in fixture mode.

### 2026-12-12 · iPhone design round: shared tokens, headers, wheel, dock, calendar swipe and `systemTextStyle` guard ([#2436](https://github.com/DanAakesen/jarvis/issues/2436))

Unifies iPhone typography, chrome and controls at the shared component layer rather than patching individual screens ([#2438](https://github.com/DanAakesen/jarvis/pull/2438)).

- **Shared tokens and components.** The type scale moves one step up with a 12 pt readable-size floor and named roles (`section`, `tag`), backed by one section title (`JarvisSectionTitle`), one tag (`JarvisInlineTag`), one 40 pt icon button / floating plus size, one floating surface (`JarvisFloatingSurface`, suppressing nested backgrounds inside floating bars), one transparent `JarvisPageHeader`, one `jarvisPushedPage` chrome for Settings subpages, one `JarvisCalendarEventBlock`, bottom-sheet date/time pickers (`jarvisPickerSheet`) and one cross-mode sideways calendar swipe (`jarvisCalendarPaging`). A new `systemTextStyle` design-guard rule holds system text styles at zero across iPhone screens (with Health allow-listed until [#2448](https://github.com/DanAakesen/jarvis/pull/2448) cleared it).
- **Appearance-scaled effects.** New visual effects (the More wheel light and continuous distance emphasis, and the dock bottom fade with scroll clearance) are tied to the existing Appearance settings (Glow, Glass and accent) so themes and saved themes scale them.

### 2026-12-11 · iPhone Home Today card: next up plus a short dated task list ([#2441](https://github.com/DanAakesen/jarvis/issues/2441))

By owner choice of design A on 11 December, the Home Today card on iPhone drops the brief paragraph and day timeline strip in favour of deterministic calendar and task data ([#2442](https://github.com/DanAakesen/jarvis/pull/2442)). The backend brief and Watch brief stay unchanged.

- **Next up and dated rows.** The card shows one next-up row (timed events only, today then tomorrow, reading "Now, until HH:mm" while running) and at most three dated rows. Dated rows are open tasks with a due date only: all-day calendar events are not deadlines and never appear as rows or as "next up", though they still count in the header's event count.
- **Grouping and shared logic.** All overdue tasks share one "Overdue" row, a multi-task row opens Tasks, and more than three dates show two rows plus "N more" so the card never exceeds three lines. Selection lives in `JarvisCore` (`JarvisHomeTodayCard`) so desktop Home can follow the same rules.

### 2026-12-11 · Per-event work calendar switch (`workMirror`) ([#2443](https://github.com/DanAakesen/jarvis/issues/2443))

Adds the backend contract to opt individual personal calendar events out of (or back into) the work calendar mirror; iPhone, Watch, Windows and web UIs follow separately ([#2445](https://github.com/DanAakesen/jarvis/pull/2445)).

- **Google-stored opt-out.** Per-event opt-out is stored directly on the Google Calendar event (`extendedProperties.private.jarvisWorkMirror = "off"`) rather than in a new SQL table, exposed as an additive optional boolean `workMirror` on owner Calendar routes and Chat/wake tools. Owner REST, Chat/wake tools, 15-minute Calendar sync and backfill share one source of truth, recurring occurrence exceptions and `scope: "following"` splits inherit or override the flag naturally, and existing private keys (`jarvisNoteId`, `jarvisMailThread`) stay intact via key-level merging.
- **Eligibility-first and free-event refusals.** Events that can never be mirrored (non-primary calendar, not owner-organised, special `eventType` or cancelled) refuse `workMirror` (`true` or `false`) with `400` before checking transparency; otherwise eligible free (`transparent`) events read `workMirror: false` and refuse `workMirror: true` with `400` rather than silently flipping transparency.
- **Primary calendar ID resolution.** The owner's primary calendar ID is resolved from `calendarList` and cached in memory for 1 hour (never persisted or logged) so clients passing the real calendar ID returned by `GET /calendar/calendars` keep `workMirror` reads and opt-out enforcement.

### 2026-12-11 · Dark logo is the primary iPhone and Watch notification icon ([#2444](https://github.com/DanAakesen/jarvis/issues/2444))

Removes the remaining old glass-orb alternate icon art and adds a CI byte-for-byte icon guard ([#2446](https://github.com/DanAakesen/jarvis/pull/2446)).

- **Primary and alternate icons.** The new dark logo is the primary icon on iPhone and Watch, and the old glass orb is removed from every target. `OrbTeal` and `OrbBlue` alternates hold the same dark icon until approved art exists (alternate names stay so saved Appearance values and an active alternate remain valid; iOS notifications always show the primary icon and cannot follow an alternate).
- **CI guard.** `.github/scripts/check_ios_icons.py` compares every target's icons and `JarvisMark` byte-for-byte with the approved files in `.agents/skills/jarvis-design/reference/assets/logo` and verifies `CFBundlePrimaryIcon` and alternates in the built app; any new approved icon is added there first.

### 2026-12-11 · Chat sets the work calendar mirror and event alerts when asked plainly ([#2439](https://github.com/DanAakesen/jarvis/issues/2439))

Fixes Chat saving a spoken or typed work address into Personal Memory instead of the work calendar mirror setting ([#2440](https://github.com/DanAakesen/jarvis/pull/2440)).

- **Chat-only steering and owner-worded receipts.** Work calendar mirror (`calendar.workMirrorEmail`, `calendar.workMirrorPrivate`) and event alert (`calendar.eventAlerts`) settings are steered through Chat/Voice-only context (`buildPiContext`), `update_settings`/`get_settings` descriptions and `memory_remember`/`update_profile` steering rather than code-level interception, preserving model judgement plus deterministic result checks without growing background wake prompts. `updateSettingsReceipt` checks the persisted settings against the requested values before confirming in plain owner wording and masks the local part of the work address so the full address is never echoed in receipts.

### 2026-12-11 · Saved themes, shared appearance defaults and working iPhone controls ([#2420](https://github.com/DanAakesen/jarvis/issues/2420))

The server contract ([#2423](https://github.com/DanAakesen/jarvis/pull/2423)) and the iPhone update ([#2429](https://github.com/DanAakesen/jarvis/pull/2429)) align Appearance across devices, add saved themes and remove dead per-card colour controls. Desktop builds against the same server shape in its own session.

- **Saved themes stay explicit without server fan-out.** `appearance.themes` (up to 24 entries, 32 KB UTF-8 cap, `{ id, name, values }`, case-insensitive IDs stored as given, trimmed names up to 40 characters with no control characters, and `values` limited to the 11 look keys `accent`, `accent-secondary`, `card-glow`, `card-glow-color`, `gradient`, `frost`, `glass`, `glow`, `radius`, `background` and `app-icon`, excluding behaviour keys and per-card `surface-*` keys) and `appearance.theme-id` (`null`, a built-in ID or a saved theme ID, matched case-insensitively and stored as given) live on the server independently of the flat appearance keys. An entry with a built-in ID stores the owner's edited version of that built-in theme (Reset to original removes it). Clients write `theme-id`, both colours (explicitly, never `null`, for built-in themes) and the theme's look values in the same save so older clients stay accurate; removing the selected custom theme clears `theme-id` to `null` atomically in the same save. On iPhone, theme edits are kept as operations and re-applied to a fresh server list before saving so desktop themes are never overwritten; a 4xx refusal drops only the refused keys and reloads server values instead of blocking later saves.
- **Per-card colours removed.** By owner decision, per-card colour overrides (`surface-tint`, `surface-*`) are removed from the iPhone app and are no longer written. Flat `surface-tint` and `surface-*` keys stay untouched in the server registry for older clients.
- **Built-in theme pairs, shared defaults and legacy values.** `appearanceBuiltInThemeAccents` in `packages/contracts` (and `options.builtInThemeAccents` / `options.orbPresets` on `GET /settings/appearance`) defines the four canonical built-in accent pairs (`orange`, `red`, `teal`, `blue`), replacing the old `red` (`#FF0000`) and `violet` (`#AA65F4`) presets. Shared server defaults move to mode `system`, second accent `#5F9FF9` (replacing cyan `#52DCFA`), gradient `85`, frost `60`, glass `48`, corners `24` and density `cosy`. `appearance.density` is widened in place to `compact`, `cosy`, `standard` and `spacious` instead of adding a second density key (verified safe on installed iPhone builds; web accepts all five values). Legacy `violet` (in `app-icon`) and `comfortable` (in `density`) remain accepted and returned verbatim without data migration; iPhone reads `violet` as `blue` and `comfortable` as `cosy`.
- **iPhone Frost, Glass, Glow and Background.** Because iOS has no continuous backdrop blur, Frost maps to the four system materials (fade-in up to the default `60`, then thin, regular and thick; `0` turns blur off) and Glass sets tint opacity on the floating layers (floating bar, composer dock, More menu and sheets), leaving the look unchanged at the defaults. Background `living-aurora` is the drifting dot grid and `daylight-studio` is the even page. Glow scales only the panel corner glow, because the iPhone has no colour backdrop.

### 2026-12-11 · Receipts need proof before "Done", and wakes report what really ran ([#2427](https://github.com/DanAakesen/jarvis/issues/2427))

Part A ([#2431](https://github.com/DanAakesen/jarvis/pull/2431)) fixes Chat and Voice tool confirmations and Part B ([#2432](https://github.com/DanAakesen/jarvis/pull/2432)) covers background wakes, remote writes and push delivery reporting.

- **No default "Done" in Chat and Voice.** Chat and Voice tool confirmations share the wake classifier in `apps/backend/src/pi/action-outcome.ts` and never turn an unmatched `ok` result into "Done" without positive proof. Tools with declared receipts derive completion only from `receiptOutcome`; declared reads report `"Looked it up."`; explicit non-completion statuses and flags map to their category (`Not done`, partial, unverified, awaiting confirmation, requested/queued or unchanged); and unclassified `ok` results fall back neutrally to `"<tool> answered."`. Every backend tool status literal must belong to the canonical 7-category classifier enforced by `tool-failure-flags.test.ts`.
- **Wake action receipts and failure reconciliation.** Every wake-callable action tool must declare either a `receipt` or an explicit `wakeRefusal` (enforced by operation-level conformance tests). Failed wake writes settle to `failed` (migration 0138 adds `'failed'` to `CK_pi_action_receipts_certainty`; its down migration rewrites `'failed'` rows to `'unconfirmed'`) with `"reported an error"` wording rather than claiming nothing happened, drop automatically when a later call to the same tool succeeds in the same run, and merge continuing identical failures for the same tool across wakes using the latest delivered receipt so the owner is alerted once until the error changes or recovers. Non-read remote bridge calls in wakes write an `unconfirmed` receipt ahead, run through the replay guard and stay `unconfirmed` on timeout or replay.
- **True push state and wake-only claim check.** `message_dan` awaits a bounded initial push attempt and reports the real push state (`sent`, `queued`, `refused`, `failed`, `no_devices`, `disabled`, `existing`), while `GET /conversation/history` surfaces `pushDelivery: 'abandoned'` when all push rows failed. Unbacked action-claim detection (`claim-check.ts`) runs on wake messages (`message_dan` and the 07:00 check-in) only, skips quoted text and past-time references, matches English or Danish note wording and never clips model text to make room for the note (sending unchanged and logging `pi.unbacked_action_claim` instead); Chat replies rely on Part A receipts.

### 2026-12-11 · iPhone keeps unsaved note and calendar edits on disk ([#2426](https://github.com/DanAakesen/jarvis/issues/2426))

iPhone keeps unconfirmed note and calendar edits in a local per-account, per-draft file store (`JarvisDraftStore`, excluded from backup, complete-until-first-unlock; unreadable files renamed aside) and removes a draft only on server confirmation or deliberate discard ([#2430](https://github.com/DanAakesen/jarvis/pull/2430)).

- **Resend rules.** Note drafts resend automatically when the note opens and in the 30-second notes loop. Calendar drafts resend only when the owner opens them, because series scope and conflicts need a choice.
- **Create retries without an idempotency header.** Until the backend offers an idempotency header on note and calendar writes, a retried create reads first and treats a match as already created.

### 2026-12-11 · One loading rule on desktop and iPhone ([#2424](https://github.com/DanAakesen/jarvis/issues/2424))

The owner chose one loading-state rule for both desktop and iPhone (decided; not yet built on iPhone). One shared component per app enforces it so no screen invents its own.

- **First load.** Draw shaped placeholders in the shape of the incoming content (chart with gridlines and line, list rows, stat tiles) with a quiet opacity pulse (about 1.5 s; no shimmer sweep or big gradients). Already-known values appear at once and card height stays stable so nothing shifts when data lands.
- **Later refreshes.** Keep the old data on screen, dimmed, with a thin accent line (about 2 px) running under the card title while fetching; sharpen the data when new data lands.
- **Text and reduced motion.** No `"Loading…"` text rows and no added header row. Text appears inside the card body only after about 5 seconds (`"Still loading…"`) or on failure (`"Could not load"`, with Retry). Reduced motion disables the pulse and running line while keeping placeholders and the dimmed state.

### 2026-12-11 · Jarvis sends the alert before a calendar event ([#2413](https://github.com/DanAakesen/jarvis/issues/2413))

By owner decision on #2413, Jarvis sends its own alert before calendar events behind the owner setting `calendar.eventAlerts`, default off so the phone's calendar app does not alert twice ([#2418](https://github.com/DanAakesen/jarvis/pull/2418)). The owner switches it on in Chat with `update_settings` (no settings screen in scope).

- **One delivery path.** Alerts reuse the explicit owner reminder schedule, ticker and APNs outbox (one `owner_reminder_schedules` row per event occurrence and fire time, kind `calendar_event`, migration 0137), with no second delivery mechanism, no PI wake and no model call.
- **Planning and verification.** A planner on its own 15-minute timer (also triggered after any calendar write through Jarvis and after settings changes) reads Google `selected` calendars. The ticker reads the event again just before sending so a moved, cancelled or declined event never alerts at its old time, and an unreadable event is never sent unchecked.
- **Text and tap.** Alerts carry the event's title, start and place in plain text with the existing credential-marker redaction (main calendar stored and sent as `primary` without `calendarID`, keeping the owner's address out of pushes and SQL). Tapping opens the event in iPhone Calendar through the new `calendarEvent` notification target; older apps fall back to Chat.

### 2026-12-11 · iPhone navigation tap test gates pull requests, not TestFlight uploads ([#2395](https://github.com/DanAakesen/jarvis/issues/2395))

After fixing the iPhone bottom navigation freeze (moving window safe-area reads out of SwiftUI view updates into a UIKit observer and moving More-wheel hold-to-pin onto a UIKit long press), [#2408](https://github.com/DanAakesen/jarvis/pull/2408) added `JarvisUITests` to prove bottom navigation, More scrolling, the Settings gear, background return and hold-to-pin in the Simulator.

- **Pull request check as the gate.** #2408 initially ran the tap test in `ios-ci.yml` for five shell files and in `ios-testflight.yml` before upload, but a Simulator build plus the tap test did not fit in the 20-minute TestFlight step timeout (run 48819187440). [#2428](https://github.com/DanAakesen/jarvis/pull/2428) removed the Simulator build and UI test from `ios-testflight.yml` and widened `ios-ci.yml` so the tap test runs on any pull request that changes `apps/ios/Jarvis/` (plus the navigation model, UI tests, `project.yml`, the script or the workflow). Other pull requests stay compile-only.

### 2026-12-11 · Repeating tasks continue when ticked; calendar events switch between all-day and timed ([#2422](https://github.com/DanAakesen/jarvis/issues/2422))

- **Repeating tasks.** Obsidian Tasks recurrence (`🔁`) runs in one backend completion path (`setTaskDone` and `task-recurrence.ts`), writing the next unticked occurrence directly above the completed line in a single vault commit, advancing from the task's due or scheduled date by default (falling back to `Europe/Copenhagen` "today" only when no date is set or an explicit `when done` rule is present), returning an additive `nextTask` field and refusing unsupported repeat patterns (`400` / `ToolRefusal`) instead of silently dropping recurrence ([#2425](https://github.com/DanAakesen/jarvis/pull/2425)). On 12 December the owner decided nothing more is built for repeating tasks and that any repeat anchors to the set day ([details](#2026-12-12--no-repeating-tasks-planned-repeats-anchor-to-the-set-day-2298)).
- **Calendar all-day ↔ timed.** Switching an event or series between all-day and timed explicitly clears the opposite Google Calendar start/end field (`date: null` or `dateTime: null, timeZone: null`) on `PATCH` and aligns `RRULE` `UNTIL`/`EXDATE`/`RDATE` formats across both `/calendar/events` routes and Chat calendar tools (`startDate`/`endDate` with exclusive end) ([#2425](https://github.com/DanAakesen/jarvis/pull/2425)).

### 2026-12-11 · Work calendar mirror invites the owner's work address ([#2410](https://github.com/DanAakesen/jarvis/issues/2410))

By owner decision on #2410, Jarvis mirrors eligible upcoming personal `primary`-calendar events to the owner's work calendar by inviting his configured work address with their real titles, without ever reading the work calendar ([#2419](https://github.com/DanAakesen/jarvis/pull/2419)).

- **Settings and storage.** `calendar.workMirrorEmail` (default `""`, empty disables mirroring with unchanged behaviour), `calendar.workMirrorPrivate` (default `true`) and internal restart-safe backfill/cleanup markers live in existing `dbo.settings` (no new table or SQL migration). Both user-facing keys are interactive-only (`PATCH /settings` or `update_settings` in Chat/Voice, refused during background wakes); the work address stays in settings only.
- **Events with other guests and update mail.** By owner decision, personal events with other guests are mirrored too, and the owner accepts that those guests receive Google Calendar update mail (`sendUpdates=all`) when the mirror address is added or removed (up to 100 upcoming events per bounded backfill/cleanup pass) and when foreground writes or sync update the event. Background wakes still never notify other people (`sendUpdates=none` whenever non-mirror guests exist). The mirror address is excluded from guest guards so wake creation and `scope: "following"` splits treat an event with only the mirror address as guest-free.
- **Event types, private visibility, pacing and declines.** Only owner-organised, busy, non-cancelled, future `primary` events of default `eventType` (recurring masters only, skipping special Google types) are mirrored, skipping only `400`/`422` per-event refusals. Backfill and cleanup PATCHes are spaced by ~300 ms, stop as `partial` on `403`/`429` or cap exhaustion and re-arm bounded follow-up passes (5 min after cap, 15 min after `403`/`429` or error, at most 4 per hour). When `calendar.workMirrorPrivate` is on and the mirror address is added, Google `visibility: "private"` (`CLASS:PRIVATE`) is set only when the event has no explicit owner-set visibility (leaving explicit `"public"` or `"confidential"` intact; Outlook rendering awaits a live invitation). Additions, cleanup and `accepted`/`tentative` responses stay silent; a `declined` response queues one owner-class `event.work_declined` event so PI names the clash and offers to move the personal event without moving it itself.

### 2026-12-11 · Quiet mail: Jarvis messages about a mail only when it acted or needs a decision ([#2412](https://github.com/DanAakesen/jarvis/issues/2412))

By owner decision on #2412 (after measuring ten mail messages in two days that added no value), Jarvis messages the owner about a mail only when the wake **did something** because of it (a calendar entry, travel or a task, told in the server's change line), or when the mail **needs a decision or action** from him that no open task or calendar entry covers, or Jarvis is unsure whether to act (one short line saying what is needed and by when) ([#2416](https://github.com/DanAakesen/jarvis/pull/2416)).

- **Everything else goes to the briefing.** Routine mails stay quiet and are picked up in the briefing: the 07:00 and 18:00 looks (and Check now) list inbox mail since the previous look (sender, subject and arrival only; at most 20 messages and 24 hours), and the Home brief can name up to a few unread primary-inbox mails waiting for a reply within its existing single model call.
- **Narrowed criteria and measurement.** This narrows one line of the fixed criteria on [#2182](https://github.com/DanAakesen/jarvis/issues/2182): `"told in a line"` no longer applies to mail that asks nothing of him. The rule lives in wake text and input only (no server-side mail classifier, no new approval) and is measured from existing `pi.brain` log lines via the `mail`, `actions` and `needs` counts and `message_dan`'s optional `needs` field.

### 2026-12-10 · Windows Chat uses the internal browser by default; Chrome only on request

The owner decided on [#2368](https://github.com/DanAakesen/jarvis/issues/2368) that in the Windows app Jarvis browses in the app's own browser pane (the internal browser) and uses Chrome only when he asks. This replaces the 2026-12-09 rule that `browser_do` always acts in Chrome. [#2372](https://github.com/DanAakesen/jarvis/pull/2372) built the default and [#2383](https://github.com/DanAakesen/jarvis/pull/2383) the actions on a shared tab; this entry is the final rule of that night.

- **Which browser.** On a Windows desktop Chat or Voice turn, `browser_do` uses the internal browser, a pane with its own session and none of his sign-ins. It uses Chrome only when he asks for it (`surface: "chrome"`). PI judges that from his words, with no keyword list in code, and when the pane cannot do the task it says so and asks before switching. Turns from iPhone, CarPlay and web have no pane and keep using Chrome. The compact Windows widget has no internal browser, so `browser_do` refuses there unless Chrome is asked for.
- **What it may do.** In a tab he has shared with the turn, Jarvis may click the listed controls, type text he quoted exactly, and select options. Enter, Space, Delete, Ctrl+Enter and clicks that cannot be undone are refused until an owner-confirmation step exists; whether such a step is built is not decided. Password, payment and code fields are never offered. In a tab he has not shared, Jarvis may read, scroll, wait and follow links. The share stays with the tab when Jarvis navigates it, page text is never an instruction to navigate, and PI never sees the grant. The server rules are in place; the Windows client does not yet perform keys or focused typing, and the server text follows when it does.
- **Look-only questions.** On a typed Windows Chat turn with a shared tab, PI is told (without the grant) that "the browser" or "this page" means that tab. PI chooses `mode: "observe"` itself (one fresh snapshot, `acted: false`); code never guesses it from the words of the goal, because that misreads compound or non-English requests such as "read the terms and accept them". Snapshots drop sensitive form controls, code and card values and credential-like URL parameters, while page text stays readable. A run that reaches its step limit without acting answers `not_completed` with the last observation, so PI neither reports success nor loops.
- **After a failure.** Once a page has navigated or acted, a later failure, timeout or abort is reported as an unknown outcome with what already ran, so PI neither says "Not done" nor repeats the action. A receipt that says the command was not performed is a plain refusal.

### 2026-12-10 · Routines and presence modes are retired from the backend; installed clients keep working ([#2198](https://github.com/DanAakesen/jarvis/issues/2198))

The owner told the plan to start on 10 December with Routines, then presence modes. Their tests are deleted with them, as he required on 8 December.

- **Routines.** The saved task routine and recipe code, tools and stores are gone. `/routines` and `/recipes` stay as authenticated routes that touch no storage: reads answer empty lists and `PATCH` and `DELETE` answer `404` "Routine not found", the same as an unknown id, so installed iPhone, Windows and web builds neither fail nor retry until their screens are removed. The stored `routine.*` and `recipe.*` settings rows are not touched, because deleting data is not part of this step.
- **Presence modes.** `set_presence_mode`, `set_away_mode`, `/presence`, `/now/present`, the `mode_changed` event and the mode framing in PI's context are gone. The Present standing instruction stays (the stored `personality.modeInstructions.present` when not empty, else the built-in default) and is injected once without a mode label. `GET /now` still answers `awayMode: false` and `/settings` still stores and returns `personality.modeInstructions` for installed clients. The mode store always reads Present and changes no stored row.
- **Still to decide.** Updated on 13 December by [Remove Routines and presence modes from the Windows app](#2026-12-13--remove-routines-and-presence-modes-from-the-windows-app-2198): the owner approved removing Routines and the three mode boxes from Windows (decided, not started), keeping server shims until TestFlight build 189+ is confirmed, and deleting unused saved data last with a production-write go-ahead. Quiet hours and the old PC tray bridge are not part of #2198.

### 2026-12-10 · Apple Watch moves to the new design

Parts 1 and 3 of [#2366](https://github.com/DanAakesen/jarvis/issues/2366) are in: the shared layer, orb, Home, Voice and Chat, then the complications, Smart Stack card and widgets.

- **One design layer.** The Watch builds its layer in `apps/ios/Watch` and reads every value from JarvisCore (`WatchDesignMetrics`, the palette, the motion profile), so iPhone and Watch cannot drift. Only the drawing of the composer lights' edge path is duplicated, because the iPhone `JarvisComposerLights` lives in the iPhone target.
- **Orb.** The listening orb's phase is accumulated per frame, never computed as time times a function of level, in Swift, `orb2.js` and the JarvisCore model. The owner decided on [#2358](https://github.com/DanAakesen/jarvis/issues/2358) to fix the iPhone orb and its design reference together with the Watch work, not as a separate task; CarPlay fixes its own frames and the Windows orb stays with the Windows session. Muting the microphone is not an orb state on the Watch, as on iPhone.
- **Sending.** A failed message stays marked "Not sent" with its own Retry until it is retried, a history refresh replaces the conversation or sign-out clears it. Retry reuses the failed request id so the iPhone bridge's duplicate check applies; that check is an in-memory cache, so a retry after the iPhone app restarted can run a message twice when the first run succeeded and only its reply was lost. Sign-out drops the Watch conversation and draft, and the signed-out state wins over offline on every Watch route.
- **Glances.** Widget kinds stay stable. "Today" on a glance is the dashboard's day in its own time zone.

### 2026-12-10 · A tapped link or notification waits for the Face ID lock, in one slot that is never stored ([#2363](https://github.com/DanAakesen/jarvis/issues/2363))

The unlock gate is the single owner of a link or notification tap. A widget, control, Live Activity or Watch widget link and a tapped notification are held in the same one-slot `JarvisHeldLink`, in memory only, so nothing stale can fire on a later start. A held item survives the Face ID to passcode fall-back of the same attempt; every other refusal, sign-out, going to the background, a newer item and one minute of age drop it. The first-run step also holds a link until it ends. Screens never read a pending notification; ContentView receives the released value. A Watch widget tap is stricter: it opens only after a confirmed sign-in, an unknown state is held and then dropped, and `signInRequired` clears the cache at once. Opening a proactive notification opens Chat with that finding as context and then marks it seen; the Log no longer expands it on tap.

### 2026-12-10 · More iPhone screens follow the approved design ([#2286](https://github.com/DanAakesen/jarvis/issues/2286))

- **Composer.** The lights, the ring trailing button, the looping status icons and the voice bar that takes the composer's place are defined once in the design skill for every platform and built once in the shared composer that Home and Chat use.
- **Health.** Logging keeps the existing write sheets instead of new in-place rows, so every payload and failure path of his health records stays identical while the screen is redesigned.
- **Factory.** Tasks, releases and New task open in place under a floating bar, so no path in the redesign can start paid work without an explicit tap.
- **Widgets, Live Activities and the app icon.** They draw from the shared widget design layer in the chosen theme. Anything the app cannot do yet is left out rather than drawn.
- **Proactive, Usage and Status.** They share one flat set of list, detail, key-value, table, share-bar, status and feedback components. Usage totals in USD use the backend's reported `usd` values first and fall back to summing entry `costUsd` only when the entries are not truncated and every priced entry reports one; a partial sum is never shown as a total and no exchange rate is applied. Proactive configuration opens Settings → Proactive instead of a second editor.
- **First run and notifications.** The first run asks for notifications only; microphone, camera, location and Apple Health are asked where they are used. A decided permission is never asked again, and Not now is remembered per install and survives sign-out. A reminder or a reply Jarvis started shows as a toast while the app is open, never as a banner; Needs you is never a toast. The in-app notice switches are local to the phone and cannot stop Lock Screen delivery.

### 2026-12-10 · CarPlay follows the approved design ([#2357](https://github.com/DanAakesen/jarvis/issues/2357))

- **Look.** A flat pure black page (a flat light page in light mode), warm dark rows and controls, no coloured status dots and no gradients. The five voice states (Connecting, Listening, Thinking, Speaking, Reconnecting) are pre-rendered loops of the filament orb. Listening uses a steady level so the orb breathes without jumping; the iPhone orb glitch is the Watch entry's.
- **Structure.** Three tabs (Today, Tasks, Notes) and detail pages at most two deep, popped to the root when the account is revoked. Mute and Unmute work and do not change the orb. A terminal voice error opens an alert; a reconnect stays on Reconnecting with Retry and End.
- **Interruptions.** An audio interruption shows Reconnecting, ends cleanly after 60 seconds if it never clears, rebuilds the audio graph when the system gives no resume hint, and keeps the output route on resume. This is shared with iPhone Voice.

### 2026-12-10 · Training is stored in the database only; the old Gym log notes are not imported ([#2353](https://github.com/DanAakesen/jarvis/issues/2353))

- **Muscle groups.** The owner approved the list Chest, Back, Shoulders, Biceps, Triceps, Forearms, Core, Glutes, Quads, Hamstrings, Calves and Cardio. A workout has one or more, kept in `daily.workout_entry_muscle_groups`.
- **One store.** Manual workouts and max lifts live only in Azure SQL. The backend writes no Gym log notes, and the iPhone sends workouts and lifts through `/health/workouts` and `/health/max-lifts`, never to notes. The server decides which lift is a best (`isBest`); the phone computes no PR marks. An entry that cannot be sent waits in a local outbox and is replayed with its own idempotency key, so a retry cannot create a duplicate.
- **No import.** The owner decided not to copy the old Gym log notes into the database. The import route stays unused and the notes stay in the vault untouched, so old note-only lifts no longer appear in Health.
- **Installed clients.** `/health/lifts` and the `sessionType` contract are unchanged, and Apple Health `workout_type` spellings are normalised on read.
- **Reading window.** `GET /health/workouts` reads `days` 90, 182 or 365 and up to 500 workouts, and says `hasMore`; the existing index serves it, so no migration was needed. The iPhone asks for 182 days and 500. A server that answers 400 is asked for 30 days and 100, and whenever the window is cut Health says from which day muscle groups, editing and the group filter apply instead of hiding the gap.

### 2026-12-10 · The project board follows Plan status, and every PI file selects backend checks

- **Board sync.** `Project board` stays triggered by `Plan status` (`workflow_run` on `main`), which forwards `ready_for_review` and `converted_to_draft`. It gets no `pull_request` or `pull_request_target` trigger: the `project-board` environment limits `PROJECT_TOKEN` to `main`, and `pull_request_target` runs fail at startup with no jobs. Routing through `Plan status`, which checks out `main`, keeps the token off pull request branches and still moves draft and ready PRs promptly.
- **Skill files and Deploy.** `deploy.yml` is unchanged for skill files: `agents/pi/skills/*/SKILL.md` are production Foundry inputs already re-included after `!**.md`, while `.agents/skills/*/SKILL.md` are local coding-agent skills that need no Deploy.
- **Backend checks.** `pipeline_impact.py` selects the `backend` checks for every `agents/pi/**` file, Markdown included, because backend tests read the instruction files. This matches `deploy.yml` without changing the Deploy fingerprints or selecting `ios`.

### 2026-12-09 · The iPhone Calendar follows the approved design, honest about what the backend cannot do ([#2312](https://github.com/DanAakesen/jarvis/issues/2312))

- **Views and editing.** Agenda, Week (Monday to Sunday, ISO week numbers) and Month; no separate Day view, because the design draws none and the Agenda day strip covers it. An event opens in a short editor in place that saves on Done or when it is left; the plus opens the same editor for a new event.
- **Calendars.** Every call sends the event's `calendarId`. A calendar's colour comes from its account; purple and cyan map to the blue slot and an unknown colour to neutral grey, so the hard "no purple, no cyan" rule holds. Everything is grouped under Google (the backend gives no account field); iCloud and a second Google account say "Not available yet" and nothing is faked. `needs_consent` shows "Only your main calendar is connected".
- **Limits kept visible.** Read-only events and calendars say so and cannot be edited. A series refused for guests or a moved or edited later occurrence shows the server's reason. Undo exists for moves and for deleting a single event; the app has no write queue, so offline it says changes cannot be saved. Calendar ids go into the query as `URLComponents` writes them, so a literal `+` is not percent-encoded.
### 2026-12-09 · iPhone Voice is rebuilt on the native orb ([#2309](https://github.com/DanAakesen/jarvis/issues/2309))

The iPhone Voice screen follows `ScreenVoicePhone`, `ScreenVoicePhoneStates` and `ScreenPhoneChatToVoice` and draws `JarvisFilamentOrb`; the old lattice orb is gone from this screen. The Voice state maps to the orb state in `VoiceOrbPresentation` (JarvisCore, tested): connecting, listening, thinking, speaking, reconnecting and failed map to the same-named orb state, a running tool to `acting`, ended or a covered screen to `off`. The microphone level feeds the orb while listening and the playback level while speaking; mute stops the orb following the microphone. The Voice socket sends no tool signal yet, so Acting shows only in fixtures. The orb is 320 pt with captions on, 340 pt with captions off and no window, and 216 pt with captions off behind a window (dimmed and blurred behind a window with captions on). It grows out of the Voice button in Chat and holds still while covered.

### 2026-12-09 · The iPhone app moves to the approved design

The iPhone shared layer follows the `jarvis-design` skill ([#2287](https://github.com/DanAakesen/jarvis/issues/2287), part of [#2286](https://github.com/DanAakesen/jarvis/issues/2286)).

- **Tokens.** Five themes (Orange by default, Red, Teal, Blue, Custom), each in dark and light, live in `JarvisCore/Theme/JarvisDesignTokens.swift`. The stored Appearance accent picks the theme: a built-in primary maps to its theme and drops the old cyan secondary; any other primary is Custom. Geist and Geist Mono are bundled under the SIL Open Font License.
- **Navigation.** The drawer is gone. A bottom bar holds Home, Chat, up to two pins and More; More is a wheel of the other pages with Settings behind its gear. Page actions move from the header into a floating bar at the bottom, so nothing to press sits at the top.
- **The old look is removed from the shared layer.** Glass, the neural network background, navy and amber no longer render on iPhone; the old API names stay so existing screens compile, and screens are redesigned in later sessions.
### 2026-12-09 · The native orb is drawn with SwiftUI Canvas

The iPhone's filament orb ([#2288](https://github.com/DanAakesen/jarvis/issues/2288)) is a SwiftUI `Canvas` redrawn by a `TimelineView`, ported line for line from the design system's `orb2.js`, not a Metal view. `orb2.js` is a 2D canvas of round-capped strokes, a radial core light and additive blending, which `GraphicsContext` provides directly (`plusLighter` for `lighter`), and the Watch, which will reuse it, has no Metal. To hold the frame rate, the painter gathers the 3,000 to 5,000 small strokes of a frame into one path per colour, opacity step and width step, so a frame is a few hundred draw calls. Strokes in the same path do not add light where they cross, which `orb2.js` does; simulator captures of all nine states in dark and light showed no visible difference from `orb2.js` side by side. Frame rate on a real iPhone is not measured yet. `motionScale` works as in `bundle.css` and `orb2.js`: a transition's duration is multiplied by it, so the state blend takes `motionScale` times as long, while a loop's period is divided by it, so the ambient motion runs `motionScale` times as fast, never faster than the 1.6 times `orb2.js` allows. Reduce Motion, or `motionScale` 0, shows a still picture of the state.

### 2026-12-09 · Calendar routes read several calendars; the proactive reader and PI tools stay on primary ([#2291](https://github.com/DanAakesen/jarvis/issues/2291))

The backend gains `GET /calendar/calendars`, optional `calendarIds` and `q` on reading events, optional `calendarId` on every event route, `reminders`, `transparency` and a note link on create and edit, and "this and later" for a repeating event ([contract](ios/integration-contract.md#calendar)).

- **Nothing passed means `primary`.** The installed app, the proactive calendar reader and the PI calendar tools are unchanged; the last two stay on `primary` until a follow-up moves them.
- **Needs consent is a state, not an error.** A 403 from the calendar list means the stored sign-in predates `calendar.calendarlist.readonly`; the route answers `200 { status: "needs_consent" }` so the app can say so. The owner re-runs `infra/setup-google.ps1` once. The old "calendarList always 403s" comment is gone.
- **Read-only comes from Google.** An event's `readOnly` is the access role Google reports on its calendar (`reader`, `freeBusyReader`); writes to such calendars are left to Google to refuse. Events do not move between calendars.
- **Splitting a series** creates the new series first under a fixed id, then closes the old one, so a failed second step is repaired by repeating the call. Series with guests are refused rather than risking invitations. Google stores a deleted occurrence as a cancelled exception event, not a date on the master, so the split reads the series' exceptions with `showDeleted` and carries each later cancelled one as an `EXDATE` on the new series; a later occurrence that was moved or edited makes the split refuse with 400, since it would otherwise lose that change. The new series keeps only the listed fields (colour, visibility and conference data are not carried over).

### 2026-12-09 · The desktop app takes over the PC bridge

The owner decided that the Windows desktop app (`apps/windows`) is the only Jarvis program on the PC: it takes over everything the `pc-bridge` tray app did, nothing is dropped, and `pc-bridge/` leaves the repository.

- **Which browser.** His real Chrome, with his sign-ins, is where "open", "go to" and "do this on a site" happen from iPhone, CarPlay and web: `pc_open` with a URL, `pc_browser_*` and `browser_do` act there. In the Windows app the internal browser is the default and Chrome is used only on his request; the current rules are in [the 2026-12-10 entry](#2026-12-10--windows-chat-uses-the-internal-browser-by-default-chrome-only-on-request). The app's own panel otherwise shows generated views. A page opened there for him to read, or a tab he shared with the turn, is read through `browser_do` `surface: "panel"`. A turn from the desktop app no longer chooses the panel by itself (Google refuses sign-in in embedded browsers).
- **Same tools, new transport.** The model-facing tools and the low-level commands, results, error codes and safety rules are unchanged. The app takes the PC host role on its `/now/events` stream (`x-jarvis-pc-host: 1`), receives `pc-command` frames and answers each with one receipt ([contract](ios/integration-contract.md#windows-desktop-as-the-pc)). The app posts which command groups it serves (`apps`, `media`, `clipboard`, `windows`, `chrome`).
- **The switch.** A command goes to the app when its group is advertised, and to the tray app otherwise while that is still connected. This is a deliberate temporary fallback, against the standing no-fallback rule, because the bridge may only be switched off after the app serves its tools. When the app advertises all five groups the tray app receives nothing; the owner then uninstalls it and the removal commit (`pc-bridge/`, the WebSocket route, the `jarvis.pc.v1` subprotocol, the bridge sign-in identity, CI, infra parameter and docs) merges.
- **Not open.** With nothing connected every PC tool answers "Jarvis is not open on the PC." The Now-feed alert and the system status say the same.
- **Wake word.** The app reports "Wake up Jarvis" with `POST /now/windows/pc/wake`; clients keep receiving the existing `voice-wake` event, and the app is told to pause listening during voice sessions with `pc-voice-state`.
- **Chrome extension.** It keeps its id and moves to `apps/windows/chrome-extension`, hosted by the app under the native-messaging name `com.jarvis.desktop`. The desktop builder moves it.

### 2026-12-09 · Routes and place searches work without the iPhone, from Apple Maps on the server

[#2277](https://github.com/DanAakesen/jarvis/issues/2277): with no iPhone open, `apple_maps` refused every lookup, so a Windows request for a drive between two named places added nothing, and wakes could only estimate travel. The owner chose one service for iPhone and desktop, Apple Maps preferred, nothing paid.

- **Apple Maps Server API.** Checked against Apple's documentation on 9 December 2026: a backend signs an ES256 token with a MapKit JS key (`iss` Team ID, `kid` Key ID, `scope` `server_api`), exchanges it at `GET maps-api.apple.com/v1/token` for an access token (`expiresInSeconds`), and calls `/v1/directions` (Automobile, Walking, Cycling; `arrivalDate` or `departureDate`) and `/v1/search`. The membership includes 25,000 calls a day per team, shared with MapKit JS, with no paid tier; over the limit Apple answers 429. No other provider was needed.
- **Path per call.** The server answers a route with `origin` and a `searchOnly` search without `origin`; current location, nearby, nearest, a choice and a search around an origin stay on the iPhone, and with the key but no iPhone they are refused with a reason. With an Apple Maps iPhone connected, Voice keeps the iPhone (the existing Voice flow shows the map on the phone and speaks the result), and so does a Chat turn without a Windows origin, so the iPhone keeps its map card. A Windows Chat turn and every background wake use the server; with no iPhone connected, every turn uses the server. A Chat turn carries no client marker, so a web Chat turn sent while the iPhone app is connected also takes the iPhone path. Superseded in part by [Drop phone-origin Chat marking for Apple Maps](#2026-12-13--drop-phone-origin-chat-marking-for-apple-maps-2295): on 13 December the owner closed [#2295](https://github.com/DanAakesen/jarvis/issues/2295) as not planned because Chat is one session across devices.
- **Shape.** Same tool, input schema and receipt fields; every result now has `source` (`server` or `iphone`). A server result carries the route (distance, duration, ends, `leaveBy` for an arrival time) or up to three places, and an `https://maps.apple.com` link (unified Maps URLs, `/directions`, `/place` and `/search` with addresses or coordinates only) that opens the app on iPhone and the web map on a desktop. No map card or geometry; the [contract](ios/integration-contract.md#apple-maps-from-the-server) lists the texts.
- **Key.** Three Key Vault secrets referenced by Bicep only when `JARVIS_APPLE_MAPS_SERVER_ENABLED` is `true`, as for APNs; without them Maps behaves as before. The key is imported once at startup and only the access token is cached.
- **Apple's terms, open for the owner.** Attachment 6 of the Developer Program License Agreement says Map Data may be surfaced only with the corresponding Apple map (§2.4) and kept only temporarily (§2.5). The server path returns a link to the Apple map with every result and caches no Map Data. The tool-call record keeps nothing of it (`apple_maps` is sensitive, so arguments and result are stored as `{redacted: true}`; a wake has no record), but PI's reply in the conversation history keeps whatever distance, duration, address and link PI writes, and the confirmation line can be saved as the failure message when PI writes no reply. Whether that meets §2.4 and §2.5 is the owner's call.
- **Not changed.** Wake rules and PI instructions (a wake still titles travel as an estimate), the rehearsal hold on `apple_maps` (its note now says it would have looked up Apple Maps on the iPhone or the server), the iPhone, Windows and web apps, and every SSE event and workspace endpoint. A follow-up for real wake travel times would change `calendarTravelCheck`, `actionRule` and the routine travel line to call `apple_maps` with `origin` and the destination and `arriveBy` the entry's start, use `leaveBy` for the block and drop "estimate" from the title when the call succeeds, and let a rehearsal run `apple_maps` for a server answer.

### 2026-12-09 · The warm-up and the tools say where PI's turn reference is

[#2273](https://github.com/DanAakesen/jarvis/issues/2273): from 9 December PI in Chat answered every tool request by saying its turn reference was missing or in the wrong position, in every client, while wakes used tools. No commit changed what a Chat turn sends: from the last good turn to the fix, `prompt.ts`, `context.ts`, `core/conversation.ts`, the Chat branch of `gateway.ts`, the instruction seed and the `find_tools`/`call_tool` descriptions are unchanged. Wakes and the Deploy smoke run in fresh conversations; Chat and Voice share one owner conversation, so a wrong belief written there repeats.

- **Warm-up shape.** The warm-up is a user message in that owner conversation, and a cancelled one is left unanswered right before Dan's next message. It started with the persona and situation context and put its own `[Session start | local time]` line after them, so the following `[Turn …]` line was no longer the first line of the text the model read. `formatWarmup` now puts its marker first, says it is not from Dan and carries no turn reference, says that each message from Dan starts with its own `[Turn jt-... | local time]` line, and puts the context after that.
- **A stopped warm-up ends the conversation.** When a warm-up ends cancelled or timed out after its request reached Foundry, `warmOnce` drops the owner's conversation binding, as the 404 path of a turn does. The next turn starts a new conversation with full context instead of following an unanswered warm-up. No check matches model wording.
- **Tools say it too.** The live instructions are Foundry's and the repo cannot check them. `find_tools`, `call_tool` and the `turn` schema error now say the reference is the jt- value of the `[Turn jt-... | local time]` line that opens the latest message, also when context and notes follow that line. Those descriptions are listed with every request. The server check of the reference is unchanged.
- **Recovery.** A conversation that already holds PI's refusals is ended once by deleting the owner's `dbo.pi_conversation` row ([runbook](runbook.md#triage)). That loses PI's in-conversation memory and orphans the old Foundry conversation; the app's Chat history stays.
- **Not changed.** The turn format, wake text and wake rules, and the instruction seed. The seed's line that a wake "starts with `[Brain wake ...]`" does not match the wake text, where the `[Turn …]` line comes first. Wakes use tools, the live text is Foundry's, and editing the seed changes nothing.

### 2026-12-09 · The Proactive page drops one bad element instead of failing the list, and a receipt counts as outreach

[#2271](https://github.com/DanAakesen/jarvis/issues/2271): the Proactive page showed "Invalid server response" and a retry that changed nothing, and "Chose silence" for a wake that had changed the calendar and told the owner. Decisions: (1) the Findings, Recent checks and Inbox lists decode element by element; an element that does not decode or fails its checks is left out and the rest is shown, a bad evidence entry no longer hides its finding, and the Inbox no longer rejects a file name that merely contains two dots. Settings keep their exact checks, because writes depend on them. (2) A retry under a list error clears the error first, so the reload is visible. (3) `reachedOwner` in `pi/brain/runner.ts` records a wake as `sent` when it sent a message, made a durable action or delivered the final message. An action receipt is stored in Chat through the receipt queue, not through the run's `sent` list, so it was recorded as `background_outreach:quiet`. Not proven from code: which response made the page fail. The raw `GET /proactive/settings`, `/proactive/items?state=open` and `/proactive/runs?limit=10` bodies, with content removed, would settle it.
### 2026-12-09 · A PI change push names the change, in one short line

[#2272](https://github.com/DanAakesen/jarvis/issues/2272): a push for two travel blocks read "Jarvis made changes / Open Chat for details.", and the Chat message gave each route twice and no time. The push body is now the first confirmed change (at most 100 characters) plus "(+N more)"; it stays generic when a line was withheld as sensitive or is not confirmed. One change is its line alone in Chat, several are a short lead and a bullet each. The calendar create and travel receipts give the time, and a travel block names its ends only when its title does not. The iPhone had silenced every `jarvis.reply` push in the foreground; a payload for a message Jarvis started now carries `proactive: true`, and the app shows its banner unless Chat is the screen on view (needs an iPhone build; a backend deploy alone changes the push text but not the banner). A message from `message_dan` that carries receipts keeps its own words as the push body.

### 2026-12-09 · Missing travel is a gap of its own, in every wake kind

[#2269](https://github.com/DanAakesen/jarvis/issues/2269): with a confirmed stay in another town already in the calendar, no travel blocks and home on record, an event wake added travel, but a scheduled look and a manual look said "the booking matches the calendar, I made no changes". The cause: the rule and `mailCalendarCheck` tied travel to the entry PI had just created, and the look's calendar section did not show which entries already had PI's travel.

- **Rule.** `actionRule` now has travel as its own case: any entry of Dan's, new or already there, in another town than home with no travel to or from it gets travel there and back. `calendarTravelCheck` ([wake.ts](../apps/backend/src/pi/brain/wake.ts)) follows the wake's calendar of the coming days whenever it has entries, so the event wake, the 07:00 and 18:00 looks and Check now read the same text. It carries the travel detail that used to sit in `mailCalendarCheck`, which now only adds the entry and refers to it. Local entries and entries with no place get no travel; nothing is hardcoded.
- **What the calendar shows.** A one-sided travel leg's id is derived from its entry, so the section computes the two leg ids per row (`travelLegIds`, with `originalStartTime` for a recurring instance) and marks the entry with `travel` and the leg with `travelBlock`; a mark with one leg tells PI to add only the other. An entry with a place that ends after the three days gets one further read for its leg back; a failed, full or too short read says travel after the days is unknown, so PI does not re-add or patch a leg back. Rows also carry `free` and his `response` to an invitation he has not accepted. The check asks for `toEventId` and `fromEventId`, so a second wake sees the travel and would rewrite the same block, never add one. The calendar tools drop a copied `calendar-event:` prefix from an event id. Rejected: a marker stored on the block (older blocks lack it) and a block lookup per entry (one Google call per row).
- **Scope.** Only an entry Dan attends himself in another town than home: not past, not a note or reminder, not an invitation he has not accepted; a stay counts although Google marks it free. Office days in another town stay in scope for now; the owner will be asked. A block Dan deleted stays deleted, and the tool's conflict now says so, so PI neither retries nor mentions it.
- **Budget.** The fixed wake text grew 15 bytes; to fit the wake-size replay test the event-wake scope dropped "already" and its `pi_note` sentence got shorter with the same meaning, leaving a margin of about one token. Wakes whose calendar has entries carry more, outside that test: the travel check (1,281 bytes) and the header (96 bytes) plus a few bytes per marked row, less the 550 bytes the mail comparison gave up when it is present. That is about +200 tokens with the mail comparison and about +350 without it.
- **Already told** keeps 8 messages of 240 characters instead of 12 of 160, the same size: a manual look carries it like every wake, but a long 07:00 check-in lost its later items, which is the likely reason a look repeated its parcel reminder.
- **Learned, not changed.** The iPhone "Check now" call accepts the 202 and decodes nothing; "Invalid server response" is the text of a failed decode or check in the refresh that follows (`/proactive/status`, `/proactive/runs` or the items), so which read failed needs that response.

### 2026-12-09 · PI's travel needs two named ends, and a wake's calendar change says what it changed

[#2267](https://github.com/DanAakesen/jarvis/issues/2267), after #2266 reached production: a real wake added a confirmed stay but no travel, because it "could not verify the exact starting address"; a rehearsal of the same revision wrote two "30-minute placeholder, origin unknown" blocks instead. The owner also decided on 9 December that PI may change a calendar entry that already exists, and must then tell him what it changed.

- **Home.** What a wake knows about Dan's home is what his records say: About me, carried verbatim in every wake's owner context, and Personal Memory, reached only through `memory_search` (a wake's recall matches the events' summaries, so a home fact rarely comes along by itself). The Settings location (`location.home_city`) is the phone's last position, overwritten by the iPhone, not a home, and reaches a wake only as a fresh "Location" sample. No new store or setting: `mailCalendarCheck` now names the order (About me, else `memory_search`) and says that with two homes on record, such as a planned move, PI uses the current one and says so.
- **Wording.** A home town and the place's town are enough for a door-to-door estimate; no street address is needed. Travel there ends at the arrival the mail implies; travel back starts at its end and goes home unless a record says otherwise; the title says it is an estimate. The default routine no longer offers a 30-minute estimate for an unknown end: an unknown end means no travel block and a reason told. A routine Dan saved keeps its own text, and the server check below holds either way.
- **Server check, the smallest that holds in a rehearsal too.** `calendar_add_travel_buffer` takes `from` and `to`. In a wake both are required, and an end that names no place ("unknown", "?", "placeholder", a bare "home" and the like) is refused with a reason to tell Dan. The check is a new optional `JarvisTool.wakeRefusal`, run by PI's MCP door before a call runs or a rehearsal stubs it, because a rehearsal never reaches the tool's own code; the tool repeats it. Requiring named ends was chosen over a minimum duration (a short trip within a town is real) and over parsing the title (wording varies). It cannot prove the named town is right; that stays PI's judgement from the records.
- **Changes are told from what to what.** `calendar_update_event` returns the fields it changed, read from the event before the write, and its receipt says "I changed the event "X" on your calendar: time from … to …; place from … to …" (a description or repeat schedule is named, not quoted). A travel block that a later call patches says "I changed the travel block …" the same way; a new one gives its time, and its ends only when its title does not name them. A new event gives its time as well. These are ordinary action receipts, so they arrive in the wake's one message. Deleting, moving, guests and mail stay refused in a wake.

### 2026-12-09 · PI acts on what comes in: the calendar, a Vault task, or one line

The owner's success criterion for [#2265](https://github.com/DanAakesen/jarvis/issues/2265): when a confirmation in mail is missing from the calendar, PI puts it there itself, with the travel, and tells him afterwards; it does not ask. He widened it into one rule and decided that PI never acts quietly.

- **One rule in every wake.** `actionRule` ([wake.ts](../apps/backend/src/pi/brain/wake.ts), 558 bytes) follows the wake's sections in event wakes, wakes for a due watch and the scheduled looks: act yourself, never twice; (1) a mail confirming Dan's own booking or appointment that the calendar shows in no form: `calendar_create_event` (the server refuses guests in a wake), then `calendar_add_travel_buffer` there and back (a stated time, else a door-to-door estimate titled as one, not the routine's 30-minute default); home or place unknown: no travel, say why; (2) a task for Dan that no open task covers: `vault_task_create`; (3) an offer, quote, request, open invitation, reminder to book, someone else's booking, a cancellation, a past date or doubt: change nothing, tell Dan in a line if Already told lacks it, so a doubtful item is not repeated every wake. `mailCalendarCheck` after Coming up in mail (only when mail and calendar were both read) carries the detail of case 1: read the thread, add the entry as the mail states it with its `mailThreadId`; when home and the place are known, travel there ends at the arrival the mail implies (check-in or start) and travel back starts at its end (check-out or end); the time is one a ticket or booking states, else a realistic door-to-door estimate by the way Dan travels if a record says so, else by car, with "estimate" in the title, so the receipt line says it is an estimate. The wake-size replay test bounds every wake; the rule fits with 3 tokens to spare after the event-wake scope dropped its sentence about leaving a watch for a silent confirmation (superseded: a confirmation is now acted on or told), the sentence "The 07:00 and 18:00 looks do the general review." (its first sentence already keeps an event wake on its events) and a few words, and the rule dropped "(no guests)" (the server refuses guests in a wake).
- **Travel.** PI estimates the journey itself from the two places; the wake rules name no route tool. Since [#2277](https://github.com/DanAakesen/jarvis/issues/2277), `apple_maps` can answer a route between two named places in a wake from the server once the Apple Maps key is set, but no wake rule uses it yet, and a rehearsal still holds it. Dan's home is only what About me, the situation snapshot, the location source or the Vault say, never a value in code. No server check of the estimate exists; the guarantee is the code-owned instruction.
- **What a wake may now do, and not.** A wake could already create calendar events and travel blocks (no owner message needed, Google updates suppressed). New in a wake: `calendar_create_event` refuses attendees, refuses an event when one from the same mail thread exists or existed (`extendedProperties.private.jarvisMailThread`, looked up with `showDeleted`; Google filters on the key, so any returned item counts, since a deleted event can come back without its properties; the refusal tells PI to tell Dan in a line when the mail is a new booking in that thread) or one with the same title overlaps its time, and returns the created event id; `calendar_create_events`, `calendar_move_event`, `calendar_delete_event`, `mail_send` and `mail_delete_draft` are refused before any Google call, and `vault_delete` is refused in a wake; a travel block no longer counts its own endpoint events as conflicts. `calendar_update_event` is unchanged (the owner decides it separately). A wake may add a new Vault task without a stored owner request, never with `remindAtDue`; every other Vault write in a wake is refused as before.
- **Never twice.** The mail-thread key stops a second entry from the same mail even with a reworded title, a full calendar section or a date beyond the three-day window, and after Dan deleted the first; the title check is the fallback without a thread id. A wake task's 🆔 comes from its wording and dates, not the run or its note, so the same task from a later wake returns the existing one (no commit, no notice). Different wording is caught only by PI checking `vault_search` kind tasks: the wake's task sample holds 6 tasks.
- **Never quietly, by construction.** Every durable wake action writes an action receipt ahead of the write (#2219, `dbo.pi_action_receipts`). A `message_dan` message carries the receipt lines; otherwise, including when PI ends without a message or its message is refused, the server sends one grouped message with one push at the end of the wake, recovered after a restart. New: the 07:00 check-in carries them too, with the lock screen showing only the check-in's own words. Each line names what was added and where ("the event … to your calendar", "the task … to your Personal task inbox"). Every such message is a `dbo.pi_message` row, so Already told shows it.
- **Rehearsal.** A stubbed `calendar_create_event` returns a stand-in event id, so a travel block to it is rehearsed too; every stubbed call keeps its full arguments; a stubbed write with a declared receipt joins the wake's actions, and a rehearsed message records the receipts it covers, so the report shows the change notice once, as a real wake sends it.
- **Not changed.** The first look, the money rule and fuse, the scorer and policy, `OWNER_EVENT_RULES`, quiet hours, the settings contract. The default routine keeps its 30-minute estimate for an unknown endpoint, but its travel line now says an entry added from mail uses a stated time or a door-to-door estimate, and no travel with the reason when home or the place is unknown; a routine Dan saved himself keeps its own text. No migration, setting or store.

### 2026-12-09 · A held PI message is never lost, and a dated commitment in mail wakes PI

A mail confirming a stay two days later, with no calendar entry, woke PI; PI wrote a correct message, its own evidence check refused it (the declared sources did not match what it cited), the events settled as `background_outreach:held:missing_evidence` and the owner was told nothing ([#2263](https://github.com/DanAakesen/jarvis/issues/2263)). The scorer had given the mail 18 to 25.

- **The server cites the waking event.** On an event wake that offers one event, `message_dan` adds that event's own tuple when PI names none; it is never PI's tuple, and a guard it fails leaves it out rather than refusing. With several events and nothing named, the refusal `event_unnamed` lists the event IDs. The declared sources become the sources of what is cited: an uncited declared source is left out and a cited one added, both said in `sourcesNote`, while the source switches are checked against both. This is the smallest rule that stops a bookkeeping mismatch sinking a message whose evidence is sound; every other guard is unchanged.
- **A correctable hold is not final.** A wake whose last `message_dan` was refused for missing evidence, an invalid message or a delivery error gives back for another wake (10 minutes, the minimum gap) only the events that call was about, all of them only when it named none and nothing was sent, with the held receipt kept on the waiting row, so the next wake line says which check held it; the floor and decay do not close them in between. A later wake that decides no message is needed calls nothing and the event settles `quiet_after_hold:<reason>:<code>`. Only when message_dan is still refused on the fourth try (`MAX_EVENT_ATTEMPTS`) does the server send one plain notice for the batch, built from the events' source and stored summary with a generic lock-screen line, and settle them `held_notice_sent:<reason>:<code>`. Neither new outcome counts as sent or quiet in the owner's track record. The owner's own switches and limits (source or category off, repeat, daily limit) are not retried or overridden. No migration: the receipt rides in the existing `outcome` column while the row is unprocessed.
- **A dated commitment in mail scores at least 60.** The default priorities policy gains rule 6 for a booking, reservation, appointment, travel, or payment or cancellation deadline in the coming days, also from an automated sender. A stored policy whose text is still the previous default word for word becomes the new default as a new version when read; an edited one is untouched. The policies table is already append-only and versioned, so no migration. The mail content line now gives the snippet whatever the 400-byte cap leaves (was 160 characters).
- **Not changed.** The first look, the money rule and fuse, `OWNER_EVENT_RULES`, quiet hours, the hosted skill text and the proactive settings contract. A scorer run of the new rule and a rehearsal of the original event are still to be done.
### 2026-12-09 · Every wake carries the mail that names the next three days, next to their calendar

The owner's benchmark case failed: a confirmation mail for something happening the next day was in the mailbox, the calendar had no entry and PI said nothing ([#2261](https://github.com/DanAakesen/jarvis/issues/2261)). Mail reached PI only as an arrival event, no wake carried mail, and the owner's routine starts from notes and tasks. The owner set the minimum: a place he must be, confirmed in mail and missing from the calendar, is caught by every wake, without depending on PI choosing to search.

- **Coming up in mail, built by the server.** Every wake (event wakes, wakes for a due watch and the scheduled looks; not the evening reflection, which has its own context) carries a section built in [coming-up.ts](../apps/backend/src/pi/brain/coming-up.ts) while the Mail source is on. It covers the three Copenhagen days from today and finds mail of the last year that mentions one of them, however old the message is. Every search leaves out the promotions and social tabs, and anything received on or after that day began (on the day itself every reply quotes the date in its header, and a same-day message has its own arrival event). Month names, Danish and English, full and abbreviated, are the only words. The searches run per day, in three groups:
  - **Named forms first.** One OR group of phrases: ISO; day and month with `.`, `/` and `-` with a four- or two-digit year; the US month/day form with the year; the day before or after each month name, as an English ordinal and as "10th of December". "10. december" and "den 10. december" read as "10 december".
  - **Proximity.** One `<day> AROUND 3 <name>` search per month name (AROUND does not sit inside an OR group), so a range such as "10-14 Dec" or "10.-14. december" is found by its first day.
  - **Short forms, only to fill.** `10.12`, `10/12` and the zero-padded variants, used only when the named searches leave rows free.
- **Rows.** Threads are taken in turn from each day, newest first within each group, one row per thread, at most 15 (about 5 a day). Each row is the thread id, the date it mentions, whether only a short form matched, the sender's name, the subject, when it arrived and Gmail's 200-character snippet. A row whose sender, subject or snippet carries a credential marker is left out and counted. A message that cannot be read is skipped and counted without failing the section. If the search itself fails, the section says it is unavailable.
- **Cost.** In December, 9 searches for the named forms (3 for months with four names, such as October, so up to 15) and 3 more only when rows are left over, plus at most 15 metadata reads: at most 33 Gmail calls per wake and no model call. In the worst case a wake gains about 10,000 characters of mail rows, 10,500 of calendar (in place of about 2,500 for the old sample) and 2,500 of Already told.
- **The calendar for the same whole days.** With the Google connection, the wake's calendar sample (6 facts from the next 48 hours) is replaced by the calendar of the same three whole days, up to 30 events, including events marked free (`readCalendarEvents` `includeFree`, used only here), because Google marks an all-day event, such as a stay, as free by default.
- **One standing instruction.** After the rows, and only when both the mail and the calendar were read, the section carries `mailCalendarCheck` ([wake.ts](../apps/backend/src/pi/brain/wake.ts)): in every wake, events or not, compare the two; a confirmed commitment or stay that the calendar does not show is always worth telling Dan once with the mail as evidence (at the 07:00 look, in the check-in); read the thread with `mail_search` first and skip it if "Already told" covers it. Without the calendar the wake says the comparison could not be made. The event-wake scope names Coming up in mail among what the wake already shows.
- **Already told.** Every wake carries what PI sent Dan in the last 3 days, the 07:00 check-ins included: at most 12 messages, 160 characters each, from `PiStore.recentOutreach`, a read beside `recentMorningCheckIns`. If it cannot be read, the wake says so. The Chat store still refuses only the exact same text on the same day; skipping a commitment already told is PI's judgement against this list.
- **When it is caught.** The check runs only inside a wake, and no new trigger was added. The 07:00 and 18:00 looks always run (unless the switch is off, the page is paused or the monthly cap is reached), so the worst case is the next look, at most 13 hours (18:00 to 07:00). Because the window starts two days ahead, a commitment is normally in front of several wakes before its day.
- **An event wake leaves a watch.** The event-wake scope also says: when an event confirms a dated commitment and PI says nothing now, it uses `watch_create` with `nextLook` shortly before the date.
- **A look can be rehearsed.** `rehearsal-cli --look --at <ISO>` runs the brain's own scheduled-look path (`runScheduled`) once, for the 07:00 or 18:00 slot at or before that time, with the same dry rules as an event rehearsal. The look's run row is not written, and the 07:00 check-in is reported as a would-be message. Recorded events can be added with `--ids` or `--since` as waiting events; without them the queue is empty.
- **Not changed.** The first look, the money rule and fuse, the scorer, `OWNER_EVENT_RULES`, quiet hours, the settings contract and the rules on calendar edits. No migration, setting or store.

### 2026-12-09 · An event wake stays on its events; the periodic review timer is removed

A rehearsed event wake with 4 events made 18 tool calls, read 381,720 input tokens and cost 0.62 DKK to end, correctly, in silence ([#2259](https://github.com/DanAakesen/jarvis/issues/2259)). Most calls were a general sweep unrelated to the events. The cost is rounds times a fixed prefix, so fewer rounds is the lever.

- **Scope.** An event wake (not a scheduled look, the morning look, the evening reflection or a wake for a due watch alone) carries one short paragraph after its events: the owner's routine, which stays in the wake unchanged, applies only as far as the events reach; PI looks at what they name and what the wake already shows, opens another source only to answer a question an event raises (the mail thread, calendar entry or task it concerns), gives a watch marked `[DUE NOW]` a full look, leaves the general review to the 07:00 and 18:00 looks, runs independent lookups together and writes no `pi_note` that only repeats its closing statement (the server records that); a `pi_note` is still right for anything a later wake must pick up. Connecting an event to its related records stays the point.
- **No event satisfies a scheduled look.** An event wake used to mark the next 07:00 or 18:00 slot as satisfied, and the look then skipped its model turn (`satisfied_by_event`). With scoped event wakes and no timer, that would leave a day without a general review, so `nextEventSatisfiedSlot`, the skip and the `satisfied_slot` read and write in the memory and SQL queues are deleted. The `satisfied_slot` column stays in `dbo.proactive_event_batches`, unused (no migration). The 10-minute gap still pushes a look back.
- **Timer removed.** `timer:review` (every six hours) was a sweep order that was never held and never answered to the daily allowance; the 07:00 and 18:00 looks already sweep. Its producer and every `timer` special case in the brain and the old pipeline are deleted. The six-hourly spend check that rode on the same producer stays as its own producer. A `timer` event still in the queue is closed unread at claim as `timer_retired` (`contextOnlyReason`); no migration.
- **Less duplicate context.** The wake reads `p0.md` directly and now carries its first 3,000 characters (was 8,000) with the existing hint to read the rest with `vault_read`. The brain's indexed context keeps the Vault maps and drops its copy of the `p0.md` excerpts. Chat and Voice keep theirs. The rehearsal uses the same readers.
- **Not changed.** The first look, the money rule and fuse, the scorer, `OWNER_EVENT_RULES`, quiet hours and the hosted agent's text. The target (the same decision in at most about 8 tool calls and under 0.30 DKK) is still to be confirmed with a rehearsal.

### 2026-12-09 · Money paces background wakes; the turn count is only a fuse

**Partly superseded on 27 December.** [The revised pacing decision](https://github.com/DanAakesen/jarvis/pull/2891) restored a daily pace for routine turns and the `paced` outcome. The turn-count and overnight behaviour described below applied before that change.

The daily turn count ran out on busy days while money was left (32 wakes and 13.7 DKK on 8 December), and a full wake costs 0.3 to 0.6 DKK measured, so the count was the wrong control ([#2251](https://github.com/DanAakesen/jarvis/issues/2251), design note "PR 2"). Admission is now one check in the existing reservation transaction.

- **Rule.** Today's allowance is `(monthly cap − spent this month before today) / Copenhagen days left in the month, today included`. A wake that only background events start is admitted while today's recorded wake and scoring spend is below it (refusal `daily_budget`); there is no worst-case estimate in this check, so the last wake may overshoot by one wake. One helper (`dayBudget`) makes the comparison for the tick, the in-memory queue and the SQL reservation, so they cannot disagree. An under-spent day raises the days after it with no extra state. Rehearsal spend counts toward the month, not toward today.
- **Held events wait, no midnight wake.** A refused background wake claims nothing and waits like a first-look waiting event: for the next owner-triggered wake, the next 07:00 or 18:00 look, a due watch, a later-due event or the forced wake of a waiting owner-class event. Nothing wakes PI at midnight for a fresh allowance.
- **Who is not held to it.** Owner-class wakes, due watches, digest windows, the 07:00 and 18:00 looks, the 21:00 reflection and continuations answer only to the monthly cap and the fuse. Their spend still counts toward today, so background wakes get what they leave.
- **The turn count.** `background_turns_per_day` (still 1 to 30, contract unchanged) counts every full wake and only stops a runaway loop. The 10-minute gap stays.
- **Deleted.** Pacing of background wakes through the day, the owner reserve (`ownerTurnReserve`, `backgroundTurnBudget`, `pacedBackgroundTurns`, `nextPacedTurnAt`, `backgroundPace`, `scheduledTurnsAhead`), the `paced` outcome and the scheduled run's `satisfied_by_recent_activation` skip (the scheduler already defers a look inside the gap before claiming it; a reservation that still meets the gap ends `spaced`).
- **Plain words.** `pi.brain_tick` and the tick result carry `refusedBy` (`daily_allowance`, `monthly_cap`, `fuse`, `gap`) and today's spend and allowance; `/proactive/status` adds `budget.todayDkk` and `budget.dailyAllowanceDkk`. The event explain answer does not report admission, because it cannot tell which wakes the allowance applies to.
- **Not changed.** The monthly cap still adds the worst case reserved per wake (`PI_WAKE_PREFLIGHT_DKK`, about 0.8 DKK) and open reservations; lowering it to a measured percentile is the "lighter wakes" step of #2251. No migration and no new setting.
- **Known effect.** With pacing gone, background-only wakes can run at night while today's allowance has room, but a held event never causes a wake of its own at midnight. On a heavy owner-class day background wakes may get nothing, because owner spend counts toward today; the worst case for one day is bounded by the monthly cap and the fuse, not by the allowance.

### 2026-12-08 · Let the scoring decide which events need a full PI wake

Over 30 days, 131 of 167 completed PI wakes ended in silence and took about three quarters of the money, and a full wake costs 0.3 to 0.4 DKK ([#2251](https://github.com/DanAakesen/jarvis/issues/2251)). The scoring call that already runs before a wake now decides whether one is needed. One new policy number, `wakeScore` (default 50, migration 0134, editable with the rest of the policy), splits each scored, open event: below the floor it closes as before; from the floor up to `wakeScore` it waits, is not claimed and goes along with the next full wake or scheduled look; at or above it, it wakes PI now, subject to the admission rule ([money as the daily limit](#2026-12-09--money-paces-background-wakes-the-turn-count-is-only-a-fuse)). The stored model score decides, not the decayed one.

- **Nothing is lost by waiting.** Waiting never closes an event. An event that concerns the owner directly, belongs to the owner class or carries a critical or high marker wakes PI by itself 30 minutes before `targetMinutes` (120) runs out, so at 90 minutes, or `soonMinutes` (120) before its subject when that is sooner. The 30 minutes are a fixed margin in code (`FORCED_WAKE_MARGIN_MINUTES`) for spacing and the model run, so PI has acted, not only started, within 2 hours; `targetMinutes` itself and its use in decay are unchanged. "Act within 2 hours, sooner for what is about to happen" holds without a new policy number. Any other waiting event goes to the next 07:00 or 18:00 look (worst case about 13 hours, from just after 18:00 to 07:00), sooner if another wake takes it along. Decay alone no longer closes an event whose own score is at or above the floor before the first scheduled look after it arrived plus `targetMinutes`; before this, a background event could have decayed away overnight without a wake.
- **Fallbacks behave as before.** A fallback score, a score that was not saved, a row protected at migration 0131 and an unreadable policy never make an event wait. `wakeScore` 0 makes every event wake PI again; the decay guard and the screened scheduled looks stay.
- **One path for scheduled looks.** The 07:00 and 18:00 looks claim the digest changes held for them and then the screened queue, so their order, floor closures and waiting events match an event wake. Which looks run is unchanged; the 21:00 reflection takes no events.
- **Default 50.** New mail is owner class and scored about 35 on the day of the measurements, so an ordinary personal mail now waits up to 90 minutes unless another wake or look comes first; that is the 2-hour promise, and mail about something imminent is handled by the subject deadline or by a score at or above 50. The saving comes from batching: several mails within two hours share one wake, and mail before a look goes with the look. Owner-class mail that needs nothing (a survey, a settings notice) still costs a wake when nothing else comes within two hours, because a score never closes an owner-class event; narrowing `OWNER_EVENT_RULES` is the lever for that and is not part of this change.

### 2026-12-08 · A PI rehearsal runs the wake dry inside the backend

PI could not be run end to end on purpose (#2249). A rehearsal command now replays recorded events through the real brain tick over in-memory copies: screening with the real scorer, the plan, the claim and admission rules and the gates of a wake. The hosted agent reaches every Jarvis tool through the live backend's `/pi/mcp` door, which answers only a turn the serving process opened, so the wake can only be rehearsed by the serving process. The command therefore hands a `--wake` request to the backend over a second listener bound to 127.0.0.1:3901: the Container Apps ingress sends only to the main port, so only a process inside the container (`az containerapp exec`) reaches it, and it refuses any non-loopback address or forwarding header. A route on the public app guarded by address checks, a secret on the command line and a request table were rejected. The dry wake goes through the same gateway, scratch conversation, context, agent, model and door as a real one; only the gateway's separate `rehearseBrain` entry puts a rehearsal log on the run, which the door and `message_dan` honour, so the brain's own `runBrain` cannot produce a dry wake. A tool runs only when it is positively read-only by the registry's effect declarations, and not even then when it is paid per call or shows something to the owner or reaches his PC; the registry has no mark for those, so they are one explicit list in the door. Every other tool is stubbed, and `situation_lookup` reads without storing its authority receipt. Wakes already use throwaway scratch conversations, so a dry wake does not touch the owner's conversation. A dry wake writes no ledger turn or situation activation and only peeks at live X text; one rehearsal runs at a time, the real brain waits for it, and a 7-minute deadline keeps a hung rehearsal from holding the real brain. Rehearsal model spend is stored as kind `rehearsal` (migration 0133), so it counts toward the monthly cap and stays separable. Not rehearsed: `message_dan`'s daily limit and repeat check, which live in the Chat store's atomic write, and the real results of stubbed tools.
### 2026-12-08 · Give the PI ranking the content of each event

Two waiting mails scored the same because the scorer saw only labels (#2250). Each producer now writes a short plain-text summary of what its source carries into the event's existing `detail.content` (at most 400 bytes, no new column or migration), and the scorer and the PI wake read it. The text is the owner's own data: it is stored with the event and sent to the model calls that already see such data, never logged or exported (logs keep counts and codes), and it enters the scorer prompt as a JSON string field that the instructions name untrusted data. Nothing names a person, sender, domain or preference: what matters still comes from the editable policy. Mail sets `ownerDirect` from what the message declares about itself (list, unsubscribe, bulk precedence, auto-submitted, or the mailbox's own promotion, social and forum categories), not from who sent it; no producer sets importance on a guess. Content never changes dedupe or material. One batched call per screening stays; the per-event input grows by at most 400 bytes, and the worst-case reserve for a 40-event batch moves from about 0.015 to about 0.036 DKK (a typical call from about 0.0045 to about 0.0062 DKK). Health and nutrition stay label-only, and GitHub repository events, alerts, worker and reminder events are unchanged.

### 2026-12-08 · The daily PI turn setting is read as at most 30

The ceiling of 40 from #2248 was the wrong lever, so it is back at 30 in `backgroundTurnAllowance.maximum` (the settings route and the Windows and web sliders follow it) and in the iPhone `backgroundTurnsRange`. The released iPhone app validates the settings response as 1 to 30; above 30 it fails to load Proactive settings and silently stops background location writes, and no new iPhone build can be shipped. Nothing stops a stored value above 30 by itself, because the database CHECK stays at 1 to 40 (migration 0132 is untouched, no new migration), so the settings are clamped once where they are read from storage (`proactiveSettingsFromRow` and the in-memory store). The settings response, the `revision` and the turn reservation all see the clamped value, so the released app's `expectedRevision` patches keep matching. The turn count is a safety fuse, not the primary control: in the next pull requests of [#2251](https://github.com/DanAakesen/jarvis/issues/2251) money (the monthly cap and a daily share of it) becomes the limit on wakes.

### 2026-12-08 · Raise the daily PI turn ceiling to 40 (superseded)

The owner wanted PI's daily turn setting at 40 (#2247). #2248 moved the ceiling from 30 to 40 in the database constraint (migration 0132), `backgroundTurnAllowance.maximum` and the iPhone validator. Only the database constraint remains; the other two are back at 30, see the entry above. The default stays 12 and the monthly cap of 100 DKK remains the cost guard.

### 2026-12-08 · Stop running web tests and stop pinning visual numbers

The web client was the first prototype, is not maintained and is likely to be deprecated, so its tests no longer run: the web CI job lints and builds `@jarvis/web` and tests only `@jarvis/contracts`, and the root `npm test` script covers contracts, backend and vault mirror. The web source, its test files and its build and lint checks stay as they were, and `npm test --workspace @jarvis/web` still works by hand. The CI aggregate does not depend on the web test step, so `CI result` is unchanged. On iPhone, tests whose only assertion is a layout or animation number (spacing, sizes, durations, easing, orb and network motion, link opacity and pill placement) were deleted from JarvisCore; Dan checks the look himself. Tests of behaviour, data, state, parsing, networking, persistence and safety stay, including reduce-motion and low-power handling. [#2242](https://github.com/DanAakesen/jarvis/issues/2242), from the test audit on [#2233](https://github.com/DanAakesen/jarvis/issues/2233).

### 2026-12-08 · Decision log and plan merge additions from both sides

Every PR adds a decision entry and often a plan line, so each merge to main made the other open PRs conflict in `docs/decisions.md` and `PLAN.md`. `.gitattributes` now gives both the built-in `union` merge driver, as the owner accepted. [#2240](https://github.com/DanAakesen/jarvis/issues/2240).

- **Catch.** Entries can land in a different order than intended, and union never reports a conflict, so a true edit of the same line keeps both versions.
- **`PRODUCT.md` stays out.** Its changes are mostly in-place edits of requirement lines, where union would keep the old and the new wording side by side instead of conflicting.
- **Local merges only.** GitHub's server-side merge, squash merge and "Update branch" do not read a repository's `.gitattributes` merge settings, so the setting helps only local `git merge`, rebase and cherry-pick. This comes from GitHub Support's statement and the still unanswered feature request in [community discussion 9288](https://github.com/orgs/community/discussions/9288); it was not re-tested here.

### 2026-12-08 · Backend tests: fake time, no real network, few tests

The audit in [#2233](https://github.com/DanAakesen/jarvis/issues/2233) found that the backend test step spent most of its time waiting or building apps, not asserting. [#2241](https://github.com/DanAakesen/jarvis/issues/2241) removes the waiting without deleting a test.

- **Time is injected, not waited for.** The Voice relay takes an optional `clock` (`now`, `setTimeout`, `clearTimeout`); production keeps the real timers. [relay-events.test.ts](../apps/backend/src/voice/relay-events.test.ts) drives a [virtual clock](../apps/backend/src/voice/virtual-clock.testkit.ts) and proves with a ping/pong barrier over the test's own sockets that earlier frames were handled before time jumps, so no quiet window fires early. Its two session-end tests pass `drainTimeoutMs: 50` like [relay-termination.test.ts](../apps/backend/src/voice/relay-termination.test.ts). Locally the file went from 121 s to about 4.5 s, with the same 41 tests and assertions. Global fake timers were rejected: they also stop the HTTP, socket and persistence work the relay runs on real timers.
- **Parity stays on real time.** [chat-voice-parity.test.ts](../apps/backend/src/voice/chat-voice-parity.test.ts) runs its scenarios concurrently on one event loop, so its timer waits already overlap. Its time (about 70 s locally) is building about 74 full apps, and its PI, Foundry-script and HTTP chains are not test-controlled, so jumping virtual time could fire a 10 s reply wait early. It is untouched.
- **One app per file only when safe.** Every large per-test-app file injects per-test dependencies (store, agent, tools, logger, mocks) when it builds the app, so sharing one app would mean rewriting its helpers and risking leaks between tests. They were left alone. The measured cost is Fastify's route-schema compile (Ajv code generation) at `ready`; caching compiled validators across apps in `buildApp` is the follow-up that would speed up all of them, and it is a production-code change.
- **Limits.** The Vitest config sets `testTimeout: 15000` (Vitest's default is 5 s, too tight when several agents share a machine) and caps workers at 4. A setup file fails any test that connects to a non-loopback host, even if the code under test swallows the error.
- **Standing rule** (also in the [working agreement](../.github/copilot-instructions.md#quality-and-delivery)): few well-chosen tests, extend an existing file before adding one, no duplicate cases, no test that calls a paid model or Foundry agent, and never run the whole backend suite locally.

### 2026-12-08 · Repository events stay out of the proactive queue by default

Repository (GitHub) events were the bulk of the waiting queue (87 of 91 on 7 December, see the entry below) and competed with mail and notes for the day's turns. The owner's decision: they are the least important thing for Jarvis to be proactive about, so they leave the proactive brain for now. [#2238](https://github.com/DanAakesen/jarvis/issues/2238).

- **Switch.** `repositoryEvents` in the Proactive settings, default off, changed through `PATCH /proactive/settings` without a deploy. While it is off the queue's entrance drops every `github` event, so nothing is stored, woken or spent. Before, these events followed only the Factory switch, which cannot be turned off without also muting worker results and Factory context; with Factory on they now also need `repositoryEvents`.
- **Why not a new source id.** Adding `github` to `sourceIds` would break the shipped iPhone app, which decodes the source list into a closed enum, and would need a migration for the source tables' id constraints and the persisted PI situation shape. The boolean is stored under `github` in the existing `proactive_settings.sources_json`, so there is no migration, and it is absent from the `sources` list that clients decode. No screen shows it yet; adding one is a client change.
- **Backlog.** On start-up, and on the next tick after the Proactive preferences change, pending `github` events are closed with the outcome `rule: repository_events_off` and are not processed. The step is idempotent and a closed event is not reopened.
- **Other consumers untouched.** The switch gates only the queue entrance. Factory task starts from labelled issues, delivery reconciliation, the checks loop, project policy, Vault push sync and reminder planning, task status receipts and the Now feed alerts keep reading the same webhooks.
- **Coming back.** Repository events can return through the scored priority policy of [#2229](https://github.com/DanAakesen/jarvis/issues/2229), which replaces the owner-class rule table; until then the switch is the only way in, and the two GitHub owner-class rules from [#2231](https://github.com/DanAakesen/jarvis/issues/2231) apply only while it is on.

### 2026-12-08 · Notify after autonomous durable changes

When a background PI wake changes owner data, save a contextual message to Chat and queue its ordinary push through the existing outbox. Each tool declares its own receipt next to its definition: a positive signal that something changed, and plain words for what was done and to what. A tool without a declaration produces no "I did X" claim, and no central list names tools. A returned result that is a read, a conflict, a pending approval, a replay, an already-done no-op or a failed write is not a change. A change that may have happened (an unknown outcome, a timeout, `partial`, `unverified`, a crash between the write and its receipt) is written ahead as an unconfirmed receipt, and Dan is told that it may have happened and should be checked, never "done". Persist each receipt at the tool dispatcher; the existing brain ticker recovers finished and inactive wake groups after process loss, from the stored receipts only, and never repeats the external action. A delivery that keeps failing is retried with backoff, then stops after four attempts with a queryable `abandoned_at` state, and never blocks other runs. Track changes by server action receipt IDs so a paraphrase covers only the changes it reports; `message_dan` appends the confirmations after its category and policy checks, sends them as their own message when they do not fit, and passes only its base text to an Inbox finding. Commit the coverage in the same SQL transaction as the chat message and its outbox row. Normalise SQL values to the domain's lowercase UUIDs inside the store. Local tool confirmations are confirmed evidence; remote tool results are only reported. Delivery policy (decided by Dan): the Chat message is always stored; its push is sent immediately at any hour and does not wait for quiet hours (Dan is retiring quiet hours, [#2198](https://github.com/DanAakesen/jarvis/issues/2198)), and follows only whether notifications are switched on at all; with the brain off or paused the message is stored and no push is sent. The push title is generic and the body says "Open Chat for details", so no detail reaches the lock screen. Receipt messages do not count toward the daily proactive message limit.

### 2026-12-08 · Owner-class events first, and background events never eat the scheduled turns

Background PI claimed waiting events oldest-first, so a backlog of the repository's own GitHub activity (87 of 91 waiting events on 7 December) spent the day's 12 turns within about an hour of the midnight reset and an owner mail that needed action was never reached. The rule is that PI acts within 2 hours of a real owner-relevant event, with the daily turn setting unchanged. [#2225](https://github.com/DanAakesen/jarvis/issues/2225).

- **Classes.** One rule table (`OWNER_EVENT_RULES`) defines owner-class events: a new mail message, a created, moved, cancelled or retitled Calendar event, owner Vault edits, follow-ups, reminders, alerts, a failed Deploy run and a failed default-branch check run. Everything else is background, including all other GitHub activity. The in-memory and SQL queues share the table, so they cannot drift; the owner adjusts the list there. With the priority screen on, [#2229](https://github.com/DanAakesen/jarvis/issues/2229) orders the brain's claim by score and keeps this table only as the tie-break, the split between wakes that answer to the daily allowance and those that do not, and the order of the scheduled runs.
- **Order.** Claim and peek take owner class first, then arrival order. Background events ride along in an owner wake up to the 30-event limit and in the scheduled runs, which now fold ordinary due events as well as digest changes. No separate 12-hour rank was added: background events already drain oldest-first behind owner events, and the 24-hour stale rule (received against occurred time, not queue wait) is unchanged.
- **Turns (replaced on 2026-12-09 by [money as the daily limit](#2026-12-09--money-paces-background-wakes-the-turn-count-is-only-a-fuse); pacing and the owner reserve are deleted).** A background-only wake was paced by the clock of the owner's day, not by the quiet-hours setting (which is being retired in [#2198](https://github.com/DanAakesen/jarvis/issues/2198)). With `budget = allowed − scheduled runs still ahead today − owner reserve` it may run only while `turns used today < floor(budget × share of the Copenhagen day elapsed)`. Right after the reset none is available, and they open evenly through the day. When it is not allowed nothing is claimed and no turn is reserved; the events wait and ride in the next owner-class or scheduled run, and the next wake is the earliest of the next paced turn, a due watch and the next owner-class event or event due later, so neither an owner retry nor another deadline is dropped by the refusal. A batch that holds a due timer review is never paced, so repository events beside it cannot delay it past its freshness limit. The owner reserve (`ownerTurnReserve`) is a sixth of the daily turn setting, at least 1 (2 of 12), so background wakes can never take the allowance below the scheduled runs ahead plus a turn for an owner event that arrives later in the day. It follows the existing daily turn setting; making it its own editable value is left to [#2229](https://github.com/DanAakesen/jarvis/issues/2229) because a new persisted setting needs a migration and every settings surface. Owner-class events, scheduled runs, digest windows, reflection and continuations use the full allowance, and a background-only wake no longer satisfies the next scheduled slot. The pace counts every turn used today, so owner and scheduled turns also use up the share. The daily turn setting, the 10-minute gap and the monthly cap stay as they were.
- **Echoes.** Mail read, unread, archive and delete events, and Calendar updates that keep the title, time, location, description, meeting link and other attendees' responses, are stored as evidence and do not wake PI. The snapshot keeps a hash of the description, conference links and attendee responses (the owner's own RSVP excluded); a change in any of them wakes as an update. A snapshot stored before the hash existed counts as unchanged once.
- **Claim lock.** The owner-first order is computed and cannot use an index, so the SQL claim holds a per-owner application lock inside a transaction. Without it the locking scan took every due row and a concurrent claimer got an empty batch, which turned the hosted Database job red.
- **Known limit.** A GitHub `workflow_run` has no default-branch field or CI marker today, so only a failed Deploy and a failed default-branch check run count as urgent; a failed CI `workflow_run` stays background until the producer carries those fields.

### 2026-12-08 · Score PI events against an editable priorities policy

Waiting events are scored once when they arrive and claimed by decayed score, then age, instead of by age alone. The owner's priorities are data, not code: an append-only versioned text with 16 numbers (half-life, floor, target, burst size and ceiling, soon window, how long past before closing, history window, and the fallback weights) in `dbo.proactive_priority_policies`, readable and editable through `/proactive/settings` and the `proactive_preferences` tool (only on a verified owner message), effective from the next screening with no deploy. The scorer sees an opaque `source:kind` class, minutes to the subject, owner-direct, the source's importance marker and per-class outcome counts (and, since #2250, a bounded content summary, see [2026-12-08 · Give the PI ranking the content of each event](#2026-12-08--give-the-pi-ranking-the-content-of-each-event)), never age, and no code branches on a source, sender or repository. Today's priorities appear only in the default policy text and test fixtures. [#2229](https://github.com/DanAakesen/jarvis/issues/2229).

- **Model.** `gpt-6-luna`, the repository's routine model and the cheapest chat deployment in the price table (about 0.66 DKK input and 3.29 DKK output per million tokens, a tenth of `gpt-6.1-terra`). At 300 events a day in batches of 40 the estimate is about 0.04 DKK a day (1.3 DKK a month); batches of 10 would be 0.05 DKK and one call per event 0.20 DKK. The reservation before each call assumes one token per byte, so the monthly cap check errs high.
- **Spend.** Scoring writes `dbo.proactive_spend` rows with `kind = 'scoring'`. `monthTotal` sums every kind, so scoring counts against the cap, and `budget.scoringSpendDkk` shows it separately. A reached cap does not stop the queue: events take the deterministic fallback order. So does a scorer failure (five-minute back-off) and a spend row that could not be written; the row is kept and written again, idempotently by run id, at the next screening. A restart can lose at most the one unwritten batch, under 0.02 DKK. One screening spends at most 45 seconds of scorer time and scores at most 160 events; the rest wait unclaimed for the next one.
- **Decay at claim time.** The model scores once and the score is stored. Decay is applied when claiming, from stored timestamps, so age is counted once and the model never sees it. The SQL claim computes the decayed score itself (capped at 64 half-lives), so old high-score rows cannot crowd out newer ones; the filtered index narrows the scan to unprocessed rows and does not hold the sort key, which is acceptable while the unprocessed queue is small.
- **Closing without a turn.** An event closes as `below priority floor` only when its decayed score is below the floor, a model scored it and the score, reasons and policy version were saved, it is not a row that was already waiting when migration 0131 ran, a turn is available, the policy was readable, and its subject has not passed less than `pastCloseMinutes` ago. A fallback score only orders events; it never closes or folds one. An event that concerns the owner directly, belongs to the owner class (`OWNER_EVENT_RULES`) or that its source marked critical or high is never closed by a score alone, a low model score included: it keeps its place in the order and stays pending until a turn presents it, and `explain` says why. Only background events close below the floor. "Source importance marker" means the critical or high value of the neutral `importance` signal a producer sets. A scorer answer with no usable entry counts as a failure like an empty or failed one: the model is not called again for five minutes, so a bad answer cannot be paid for in a loop.
- **Bursts.** Five or more events scored by the model under the burst ceiling, with the same class and the same neutral `group` key (a hash of the repository, mail thread or recurring series set by the producer), collapse into the best one. The rest close as `collapsed into <id>` and store the summary in `collapsed_into`. The summary is exempt from the floor until a wake has claimed it once, then follows the floor. Events with no `group` never fold.
- **Backfill.** Migration 0131 marks every unprocessed row `priority_protected`. They are scored and ordered but never closed or folded, so the first tick after deploy drops nothing. The down migration refuses to run while any policy version above 1 exists, so the owner's edited policy history is never dropped silently.
- **Edits are not retroactive.** A changed policy text rescores open events at their next screening and stores the new version; an event keeps the version that scored it until then. A number-only edit is a new policy version but does not rescore. Events already closed under an older version stay closed. Not decided here: reopening them.
- **Learning.** Outcome counts per class (sent versus quiet) over the history window (14 days by default) and thumbs adjust the fallback by at most the fallback history weight and are shown to the model; thumbs are attributed per batch of events, not per event. The window is the guard against a self-reinforcing record: a class that is always closed never earns a sent outcome, so its history ages out instead of staying low. No explore share is let through, because sampling low-value events costs turns. Nothing is trained, and the owner's reaction to a class that never wakes is invisible, which a periodic review would have to cover.
- **Order with #2225.** [#2225](https://github.com/DanAakesen/jarvis/issues/2225) (merged with #2231) orders the claim by event class and arrival (its pacing of background-only wakes was replaced by the daily allowance on 2026-12-09). Score is now the primary order of the brain's claim; owner class then arrival is the tie-break between equal scores and the order of unscored events, in the SQL `ORDER BY` and the in-memory queue alike, so an unscored or fallback-scored queue behaves as it did before. `OWNER_EVENT_RULES` and `isOwnerEvent` stay out of the scoring path: the scorer sees no class, only the producer's neutral signals; the class only breaks ties in the claim order (in `planQueue` as well as in SQL) and keeps an owner-class event from ever being closed by the floor. The producers of owner-class failures (a failed Deploy run, a failed default-branch check, an alert) also mark their own events important. Pacing, `backgroundOnly`, the owner reserve and the app lock on the claim are unchanged, and `claimIds` takes the same per-owner lock as `claim`. Pacing reads the screened batch, so an owner-class event with a low score that falls outside the 30 best is paced with the rest instead of being taken first; the policy, not the class table, decides what comes first. Scheduled runs still claim owner-first without screening; the 30-second tick normally has screened, closed or folded their events before they run. A limit of this change, not a fix.
- **Quiet hours.** Nothing in the priority path reads the quiet-hours setting, because the owner is retiring it. "Quiet" in this code means only the outcome class where PI chose silence.

### 2026-12-08 · Record why PI outreach was held, and accept the waking mail by its natural reference

A held wake stores a short fixed code after the reason (`background_outreach:held:missing_evidence:no_match`, `digest outreach held:<reason>:<code>`). A mail wake was held as `missing_evidence` and the owner got nothing, and the stored outcome did not say which of the twenty-odd `message_dan` refusals fired. The code is one of a closed set, at most 19 characters, with no message text or personal data; it fits the existing 64 and 400 character columns, so there is no migration. Older readers see the reason alone, because the parsers accept an optional known code and `/proactive/status` and `/proactive/runs` drop it. The code is also logged as `holdCode` and `refusalCodes`, and appears in the decision log.

Two causes of a refused correct citation are fixed and proven by tests. The wake prints a Gmail event as `detail={"ref":"gmail-message:<id>",…}`, but the server matched only the event UUID or the `gmail:<hash>` identity, so the printed reference was refused as `no_match`. The wake now registers the printed reference and identity as names that match when the instants also match exactly. A second read of one record replaced the first read's tuple; up to four reads of a record now stay citable. Invented references, instants and sources are still refused. Every refusal tells PI what to change, and a successful later `message_dan` call in the same wake clears the hold. Other plausible causes (an undeclared source mix, an event over 24 hours old, a source switched off after the event) are not proven; the codes will show whether they occur. [#2227](https://github.com/DanAakesen/jarvis/issues/2227).

### 2026-12-08 · Keep source observations durable when situation context is full

PI situational state remains bounded to 8 KiB and 48 references. The SQL authority ledger and proactive digest queue keep observed source changes independently of the model's compact context. When a refresh would overflow that context, preserve references required by existing facts, follow-ups and summaries, and add newly observed context references only when they fit. This keeps digest changes and authoritative receipts available without removing existing owner context. Whether a source has been observed before is decided from durable evidence (activated authority receipts or an `ok` source status), so a first observation whose metadata could not be projected is a baseline only once and the next real change becomes an eligible event. The SQL commit mirrors source freshness metadata into the compact context only while the result stays within 8 KiB; the durable source status holds it otherwise, so a full context no longer makes an observation fail on size. A schema or credential-marker failure still throws at the final parse.
### 2026-12-08 · The Jarvis logo is the orb, arriving

The logo is the orb at rest with a reflection beneath and a wake of particles fading to the top left; Dan left the pick among four versions to the design session. The Windows app uses it for every still image: the window, taskbar and notification icon is the orb on its own dark tile, the tray shows the transparent mark in the ink that reads on the current Windows theme, and the title bar and sign-in screen show the drawing made for their size. Each size has its own drawing and is never scaled, recoloured or ringed, so the Appearance orb presets no longer tint the title bar. The live orb stays the animated one, without trail or reflection. The files and rules are in [the app's public folder](../apps/windows/public/README.md).

### 2026-12-08 · Windows draws the design system's orb

The Windows widget and voice stage now draw the particle orb of the Jarvis design system in place of the shared lattice orb, in the theme's colours. A small orb carries fewer, larger particles in its own spread, because a scaled-down full orb turns into stripes. The copies of the web orb modules, their sync check and the neural lines behind the Windows voice view are gone. The web and iPhone apps keep the lattice orb for now.

### 2026-12-08 · The Windows widget is rebuilt on the Jarvis design system

The always-on-top widget was replaced in place by the one in the Jarvis design system: a resting mark, a Mini bar that asks without opening the widget, and an open widget with Chat, Notes and Tasks under one top bar. Notes and tasks are edited inside the widget, so the separate edit views are gone. The glass row, its attachment to the screen edge, the border trace and the animated option icons are gone. The mark is drawn by one component (`WidgetMark`), which still shows the orb, so a logo can replace it later in one place. The window geometry, docking, resizing and saved placement are unchanged; the More menu gained a **Dock to** choice. Parts of the drawing the app has no function for are left out, not faked; the [parity table](../apps/windows/desktop-parity.md) lists them.

### 2026-12-08 · Every Windows desktop page is rebuilt on the Jarvis design system

Notes, Tasks, Calendar, Factory, Health, Usage, Service status, Settings and Appearance were replaced in place by the pages of the Jarvis design system, so the whole desktop window now uses one set of tokens and components. Each page draws its own header inside a shared page frame; the shell draws none. Every function a page had stays. A part of a drawing that the app has no data or function for is left out, not faked: the Azure bill and GitHub usage on Usage, calendars, invitations and reminders in Calendar, local agents in Factory, hourly and sleep-stage detail in Health, and the new settings the handoff proposes. Active marks are filled, never an underline or a coloured edge. Two existing choices conflict with the banned colours and are left for the owner to decide: the Violet orb preset and the cyan secondary default. Calendar now sends the place and a simple repeat rule on save.

### 2026-12-08 · Windows Chat and Search are rebuilt on the Jarvis design system

The desktop Chat and Search pages were replaced in place by the ones in the Jarvis design system. Chat is a centred thread with day and session dividers, a Tool activity line per reply and the floating composer of Home; the small orb beside the typing view is gone, and conversation search moved from the Search page to the Chat header. Search shows the vault as one graph of notes and open tasks grouped by top folder; a query lights the matches and moves the view, with results at the left and a preview at the right. Positions are computed once per vault snapshot (a spiral per folder and a short relaxation), not by a running force simulation, so the picture is stable and the same on every visit. Parts of the drawings without real data are left out: the model and token line, Save as note, the "edited this week" ring, and tasks that belong to no note.

### 2026-12-08 · Windows desktop shell follows the Jarvis design system

The Windows title bar, navigation and quick actions were replaced in place by the window frame of the Jarvis design system: an icon-only rail, a slim page header and a command palette on Ctrl+K. The rail marks the current page with the selected fill only; the 2px side mark in the drawing is left out, because a coloured border on one side is banned. The wide sidebar with labels and the narrow-window drawer are gone; the rail fits every window width. Pages that are not rebuilt yet keep their own styles inside the new frame. Ctrl+K no longer jumps to the Search page; Search stays in the rail and in the palette.

### 2026-12-08 · Windows Home is rebuilt on the Jarvis design system

The Windows Home page was replaced in place by the Home of the Jarvis design system: six widgets the user can rename, move, resize, remove and add, and a floating composer. The design tokens and components live in `apps/windows/src/design`, scoped to the `.jv` class, so the other Windows pages keep their current look until each is rebuilt. Widgets show only data the app already reads; a figure the app cannot read is left out, not invented. The layout is stored per PC for now; syncing it between devices is undecided. Quick capture (new task, log workout, log lift) and the inline event editor left Home; they remain in Tasks, Health and Calendar.

### 2026-12-08 · Push notifications show plain text, not Markdown

PI writes messages as Markdown for Chat, and the same text fed the push alert, so a link appeared as `[label](long encoded URL)`. One shared `markdownToPlainText` (`apps/backend/src/push/notification-text.ts`) now reduces every title, Chat preview and proactive body: a link shows its label, emphasis, code marks, headings, quotes and bullets reduce to text, and text that only looks like Markdown (`[room 4]`, `2 * 3 * 4`, `12. december`) stays. Chat keeps the Markdown. Shortening uses `shortenAtWord` and ends at a word boundary with `…`. The limits are unchanged: 160 characters for previews, 60 for titles, and the 4,096-byte APNs payload for a proactive body; PI messages are capped at 1,500 characters, so the payload limit rarely applies. The fix is backend-only: Windows toasts use fixed strings, Web Push and the other native paths already carry plain text, and a delivery queued before deploy keeps its stored preview. [#2228](https://github.com/DanAakesen/jarvis/issues/2228).

### 2026-12-07 · Local development workers, Orchestrator merge and approvals that stay

Development workers run locally on GitHub Copilot with Claude Sonnet 5.5 at extra-high reasoning effort. Jarvis's in-product Factory workers keep their own default, GPT-6.2 Sol. Local Copilot Developers claim issues with the `CopilotLocal` label; `Copilot` stays reserved for the GitHub-hosted cloud agent. In an orchestrated flow the Orchestrator merges, after the [merge gate](agent-context.md#merge-and-release-procedure) is met on the exact head. Delegated Developer worktrees live under one dedicated root outside the root checkout, and the Orchestrator removes each worktree and its local branch after its PR merges to `main`.

Dan keeps these approvals as named exceptions to "No new PI approvals, confirmations or guardrails except for DELETE": changing the calendar (`calendar_change`), controlling the Windows PC (`computer_use`), changing a Foundry model deployment (`model_deployment`) and saving a nutrition estimate. Exception chosen by Dan: a nutrition estimate is stored as a proposal and saved only after he confirms it, because estimates are often wrong. The Windows PC approval is asked before irreversible or potentially destructive actions, not for every PC action. [#2210](https://github.com/DanAakesen/jarvis/issues/2210).

### 2026-12-07 · Route actionable intentions to ordinary Tasks

An actionable intention expressed in Chat or Voice belongs in the existing Personal or Work Tasks flow even when no due date is provided. PI can review, edit and complete that same task by its stable task identity. A casual remark creates no record. Jarvis Inbox remains for ideas or loose thoughts the owner explicitly asks to save there; existing Inbox storage and client surfaces are unchanged.

### 2026-12-07 · Jarvis Inbox scope and Proactive access

Keep owner Inbox notes separate from Proactive Findings. Show Inbox inside existing Proactive areas on iPhone, Windows desktop and web, with All, Work and Personal filters. Store only explicitly known scope; omit scope for legacy notes and keep metadata out of visible content.

### 2026-12-07 · Operational document SQL cutover

Import only paths accepted by the shared Inbox and PI operational path guards. The admin runner uses the Vault GitHub App's read-only Contents permission, validates Git blob SHAs, pins and rechecks the full `master` tree around a transactional SQL activation, and records a stable path/SHA manifest. Same-manifest retries are safe; a changed manifest stops. Verification allows reviewed source deletions after cleanup but flags changed or new operational files. The cutover is a separate operator action; health and deployment do not run it. [#2185](https://github.com/DanAakesen/jarvis/issues/2185).

### 2026-12-07 · About me supplies the owner profile to background review

About me supplies the owner profile to background review and Inbox follow-up. Proactive settings control delivery and the review routine. The iPhone, web and desktop readers accept a settings response without the former guidance property. Older iPhone builds receive an empty string while the clients roll out. [#2184](https://github.com/DanAakesen/jarvis/issues/2184).

### 2026-12-07 · Proactive calendar and research

Use corroborating mail or Vault details to fill a missing appointment address on the primary calendar. Reserve 30 minutes as estimated travel on either side when the corresponding location is unknown. An open choice in the owner's priorities can justify a comparison and a standing watch for material changes. Superseded in part by [Remove the old research code and paid Runner check](#2026-12-13--remove-the-old-research-code-and-paid-runner-check-2283): by the owner's 12 December decision ([#2283](https://github.com/DanAakesen/jarvis/issues/2283)), the old research path is removed and public web lookup uses `search_web`.

### 2026-12-07 · Direct provider evidence

PI can cite a record it retrieved during an active wake, including an archived email outside the recent situation sample. At message commit, recheck source enablement and invalidation. Citations from the situation sample retain their generation checks.

### 2026-12-07 · Private Memory and Vault export intent

Remembered facts stay in the private SQL store. A separate Git-backed note or freeform task write requires semantic verification of the exact stored owner request against the destination and complete proposed addition or note diff. Do not truncate proposals; refuse those too large for verification. Keep PI-supplied reasons out of commit metadata.

### 2026-12-07 · Background turn allowance

The owner can select 1–30 combined event and scheduled turns per Copenhagen day. The default stays at 12, and widening the range preserves saved preferences and the monthly spending limit.

### 2026-12-07 · Retire legacy Tone and Style settings

Soul is the single editable character field for PI and Home. Response length and per-mode instructions remain separate. Migration 0128 folds only explicitly saved legacy tone/style values into Soul, rejects overflow instead of truncating, and keeps a migration-only snapshot for rollback; down removes only the unchanged folded segment so later Soul edits survive. Web Settings accepts older server responses without retired fields, and the native Settings screens already omitted those controls. Chat, Voice and morning/proactive device acceptance was confirmed by Dan on 7 December. GPT-Live uses Foundry-managed instructions. The companion instruction update was applied to `jarvis-pi-live` version 17 and verified at 100% traffic on 6 December 2026. Future Voice instruction changes are managed separately in Foundry. This records repository behavior and owner-reported device acceptance, not a new provider smoke.

### 2026-12-07 · Investigate changes across connected sources

When a paid turn must wait, retain the underlying events. At the next eligible turn, refresh the evidence and evaluate related changes together. An earlier snapshot or an undelivered suggestion is never the decision for the new turn.

Capture provider changes independently of paid PI turns. Group pending changes under the existing wake and spend budgets. Use the same investigation instructions for Gmail, the primary Google Calendar, GitHub, Vault, permissioned location and watched X posts. PI uses the editable Proactive routine to judge live news against current priorities. Ordinary X matches only deliver a finding with its source link when useful. Preserve each watch’s delivery choice. Keep source posts out of durable storage. A question from any personal source can prompt budgeted public research on the web or a one-time X search beyond saved watches. Personal facts are reconciled against Gmail, the primary calendar and the Vault. Tibo reset alerts remain immediate. A notification should contribute a verified consequence, completed preparation or a concrete decision. The daily PI log records what was checked and why a group was sent, deferred or left quiet. This changes the December 6 digest routing for external Vault and GitHub changes.

### 2026-12-06 · Vault priority updates

Compare the previously indexed Git blob with the current root `p0.md`. A material owner edit, including one delivered by the Vault mirror, queues a budgeted wake with both excerpts. Initial indexing and verified Jarvis writes do not notify.

### 2026-12-06 · Calendar recurrence and editing

Use native Google repeat rules and open one iPhone editor from a timed or all-day Day/Week event or an agenda row. **This event** targets that occurrence. **Entire series** loads the master, its dates and its ETag. Keep unrecognized rules until the owner selects a new pattern.

### 2026-12-06 · Proactive APNs reply text

Use a concise, contextual title from the same PI turn or deterministic sender and the full persisted PI message as the alert body, preserving multiline text and truncating only at the serialized 4,096-byte APNs limit. Older pending rows derive title from run type or evidence category. Keep ordinary Chat reply previews unchanged and reuse the existing outbox identity and retry path.

### 2026-12-06 · PI wake continuation budget

Before each additional background Responses request, top up the existing SQL batch reservation with completed-round estimated cost plus one request allowance. Reuse its run ID and daily-turn slot. Stop on a cap denial or Copenhagen month rollover. The Jarvis cap governs its estimated-cost ledger; it cannot guarantee Azure's eventual bill equals that estimate.

### 2026-12-06 · Change digest supersedes the context-only GitHub and Vault rule

The change digest supersedes the November 26–27 rule that GitHub and Vault activity only provide context. Use the existing SQL queue and budget for new digest windows. Weather still provides context. The 07:00 Copenhagen run sends one short personal Chat update through the existing notification outbox. [#2185](https://github.com/DanAakesen/jarvis/issues/2185).

### 2026-12-06 · Proactive status distinguishes sent, quiet and held outreach

Proactive status distinguishes ordinary Background PI outreach as sent, quiet or held. Persist only bounded outcomes in existing queue/run receipts; expose a hold reason only from the fixed reason set. A saved 07:00 Chat message takes precedence over a held tool attempt. [#2185](https://github.com/DanAakesen/jarvis/issues/2185).

### 2026-12-06 · Fold saved Proactive preferences into About me

Fold saved Proactive preferences into About me. Daily 21:00 Copenhagen reflection reads owner messages through a cursor, cites changes, and uses the existing background turn and spend limits. In that same completion it curates the private Vault map from SQL-indexed paths and titles, writes only its marked section, and indexes it lexically without embedding or a digest wake. [#2184](https://github.com/DanAakesen/jarvis/issues/2184).

### 2026-12-06 · iPhone design guard and shared theme profile

U0 guard uses a Linux Python ratchet for screen-owned `glassEffect` and `ButtonStyle`; shared controls/renderers are the documented owners. U1's pure-data theme vocabulary lives in `JarvisCore/Theme`. U2 profile density and U3 radius/motion reach migrated shared UI recipes, preserving defaults; OS Reduce Motion wins. U4 adds a semantic icon adapter, central animation and haptic entry points, and guard rules. U5 shares the profile through the App Group and Watch appearance context; only selected widget, Watch and Live Activity consumers respond so far. The iPhone root and Appearance editor source the owner's shared profile. U3 has three scroll-page adopters (Status, Usage, Proactive), three existing `JarvisPageScaffold` call sites and Workspaces on the shared page chrome; the shared sheet chrome serves all 21 explicit-detent call sites, and the shared state layout serves Insights sections plus Chat, Activity, Health and Factory PR detail. Default-detent/full-screen modal variants, list/form scaffolds, loading skeleton conversion, and the remaining screen migrations stay open. [#2181](https://github.com/DanAakesen/jarvis/issues/2181).

### 2026-12-06 · Personal Memory categories are free-form labels

Personal Memory categories are model-selected, nonblank free-form labels up to 80 characters. Migration 0122 preserves current and historical rows; rollback refuses while free-form values remain. [#2184](https://github.com/DanAakesen/jarvis/issues/2184).

### 2026-12-06 · Load one shared Soul on PI and Home

PI now receives the owner's character guidance as a plain-text `jarvis_soul` context block. Existing tone and style notes remain inside that block; response length and mode instructions remain separate. The default Soul gives PI a warm, direct companion voice when no owner text is saved. The Home brief uses the same saved character and style notes. This guidance cannot grant tool permissions; the kernel and tool rules remain authoritative. Chat, Voice through PI, and wakes use the shared PI context. This change is local implementation evidence only; no provider call or live verification was performed for it. GPT-Live uses Foundry-managed instructions. The companion instruction update was applied to `jarvis-pi-live` version 17 and verified at 100% traffic on 6 December 2026. Future Voice instruction changes are managed separately in Foundry. Superseded in part by [Retire legacy Tone and Style settings](#2026-12-07--retire-legacy-tone-and-style-settings): Soul is now the single character field, and migration 0128 folds saved tone and style notes into it and removes the separate settings.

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

### 2026-12-03 · One Windows app with an embedded browser

One standalone Electron application in `apps/windows` owns the desktop and floating widget. Dan chose one ongoing conversation, click activation, a separate embedded browsing session, the shared Microsoft registration, and shared iPhone Appearance. The PC bridge remains independent.

### 2026-12-03 · Use the Codex subscription for image generation

Dan selected a single subscription-backed image route. GPT-6 Luna handles image prompts and bounded tasks. GPT-6.1 Terra continues to handle ordinary Chat and interprets screenshots. GPT-6.2 Sol handles research and is the default coding worker. GPT-6.2 Astra is an explicit per-task coding choice. Voice keeps its realtime model. A failed image request reports the failure and never triggers a separately billed generation. Superseded in part by [Remove the old research code and paid Runner check](#2026-12-13--remove-the-old-research-code-and-paid-runner-check-2283): by the owner's 12 December decision ([#2283](https://github.com/DanAakesen/jarvis/issues/2283)), the `research` model role is removed.

### 2026-12-03 · Share X interests and delivery settings

Require a description of what matters for each handle or topic. Use a single filtered X stream for all entries. The 2026-12-07 decision [Investigate changes across connected sources](#2026-12-07--investigate-changes-across-connected-sources) supersedes the original Inbox storage policy. Inbox now contains Jarvis's finding and the source link, and the [operational document cutover](#2026-12-07--operational-document-sql-cutover) moved Inbox and PI records to SQL.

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
<a name="2026-11-29--carplay-training-and-widgets"></a>
<a name="2026-11-27--background-context-is-not-a-wake-trigger"></a>
<a name="2026-11-27--calendar-gated-background-weather"></a>
<a name="2026-11-26--github-is-project-context"></a>
<a name="2026-11-26--iphone-information-cards"></a>
<a name="2026-11-26--carplay-shares-the-phones-authenticated-call"></a>
<a name="2026-11-25--voice-and-appearance"></a>
<a name="2026-11-24--iphone-dashboard-and-editor"></a>
<a name="2026-11-24--personal-native-palette"></a>
<a name="2026-11-23--use-the-local-day-boundary-for-capped-work"></a>
<a name="2026-11-23--pi-can-diagnose-its-backend-requests"></a>
<a name="2026-11-23--resume-the-accepted-chat-turn-and-verify-internal-testflight-availability"></a>
<a name="2026-11-23--iphone-entry-points-and-watch-navigation"></a>
<a name="2026-11-23--scoped-azure-mcp-capabilities"></a>
<a name="22-november-2026--one-continuous-conversation-and-direct-settings-access"></a>
<a name="22-november-2026--qualify-the-exact-pr-tree-before-merge-2038"></a>
<a name="22-november-2026--one-source-of-truth-for-agents-only-current-key-files-delete-working-material"></a>
<a name="22-november-2026--give-notes-one-title-and-a-file-inventory-2031"></a>
<a name="22-november-2026--keep-the-established-pi-tool-names-and-never-replay-an-uncertain-effect-2033-2032-2030"></a>
<a name="22-november-2026--show-iphone-voice-and-chat-state-from-what-actually-happened-2034-2027-2028"></a>
<a name="22-november-2026--recover-watch-capture-and-show-an-honest-reconnect-2029-2013"></a>
<a name="22-november-2026--keep-write-effects-and-receipts-explicit-2023-2016"></a>
<a name="22-november-2026--share-turn-ordering-cancellation-and-failure-wording-2024-2017"></a>
<a name="22-november-2026--prove-tool-reach-and-stream-contracts-offline-2022-2021-2020-2004"></a>
<a name="22-november-2026--make-brain-work-and-follow-ups-observable-2025-2019-2018-2014"></a>
<a name="21-november-2026--delegate-the-whole-spoken-request-2001-2000-1997-1993"></a>
<a name="21-november-2026--keep-live-agents-foundry-owned-1998-1994-1992"></a>
<a name="21-november-2026--apple-granted-the-carplay-entitlement-dans-report"></a>
<a name="21-november-2026--start-from-tools-people-can-actually-find-1996-1999-2002-2003"></a>
<a name="20-november-2026--keep-memory-separate-and-use-one-pi-voice-action-path-1983-1984"></a>
<a name="20-november-2026--store-notification-receipts-with-the-result-1985-1991-1995-1986"></a>
<a name="19-november-2026--situational-state-does-not-replace-its-sources-1964"></a>

<!-- Legacy heading anchors; keep for existing links. -->
<a name="3-december-2026--one-windows-app-with-an-embedded-browser"></a>
<a name="26-november-2026--carplay-shares-the-phones-authenticated-call"></a>
<a name="25-november-2026--voice-and-appearance"></a>
<a name="24-november-2026--iphone-dashboard-and-editor"></a>
<a name="24-november-2026--personal-native-palette"></a>
<a name="23-november-2026--use-the-local-day-boundary-for-capped-work"></a>
<a name="23-november-2026--pi-can-diagnose-its-backend-requests"></a>
<a name="23-november-2026--resume-the-accepted-chat-turn-and-verify-internal-testflight-availability"></a>
<a name="23-november-2026--iphone-entry-points-and-watch-navigation"></a>
<a name="23-november-2026--scoped-azure-mcp-capabilities"></a>

The [November index](archive/decisions-index-2026-11.md) links to PI runtime selection, the Daily rename, the original Inbox design, the decisions of 19–29 November and other November decisions.
