# Decisions

Read [PRODUCT.md](../PRODUCT.md) for requirements and [PLAN.md](../PLAN.md) for what to do next. Merged code and offline fixtures are not live provider or physical-device acceptance.

## Standing rules

| Date and source | Rule |
| --- | --- |
| 2026-12-30 — Dan ([#2963](https://github.com/DanAakesen/jarvis/pull/2963)) | Standing approval covers internal TestFlight previews even while Dan is away. Send one combined iPhone and Watch build for each new app revision. Check the existing upload before dispatch and report availability as soon as Apple confirms it. Device acceptance remains separate. |
| 2026-12-29 — Dan ([#2956](https://github.com/DanAakesen/jarvis/pull/2956)) | Dan approved read-only checks for scheduled Home briefings only. Ordinary PI runs keep their existing permissions. |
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

### 2027-01-02 · Keep earlier PI questions available after unrelated updates ([#3037](https://github.com/DanAakesen/jarvis/pull/3037))

Chat and Voice use the same question IDs and evidence as notification replies. Opening a message gives it priority over questions already present. A question sent later stays available even if news arrives after it. Include a short excerpt of subsequent conversation and tool outcomes so PI can check what happened. An ordinary reply alone neither closes the question nor authorises an action. Only the latest Realtime Voice context read can update the shared session.

### 2027-01-01 · Recognise approved changes delivered separately from open previews ([#3033](https://github.com/DanAakesen/jarvis/pull/3033))

Use an owner-authored release receipt to identify the approved changes delivered through a separate selection while a combined preview remains open. Keep the existing checks on merged code, relevant devices and server deployment. An open reference cannot be set aside without evidence.

### 2027-01-01 · Count only executing Factory issues as Working ([#3029](https://github.com/DanAakesen/jarvis/pull/3029))

Count an issue as Working only while a Factory agent is executing a turn. Keep waiting work in Queued with a reason, retain the four columns and preserve historical observations. A test approval stays open until delivery is verified and the issue is closed. A verified server deployment alone cannot establish that an app shipped. Judge the newest relevant change by merge time, including code referenced by issue number. For a closed issue, include pull requests opened by the time of closure even when they merged later. Work opened afterwards belongs to a later change.

### 2027-01-01 · Integrate approved Apple changes without replacing the preview ([#3031](https://github.com/DanAakesen/jarvis/pull/3031))

Integrate the separable approved changes from TestFlight 396, 398 and 403. Retain the combined iPhone and Watch preview for testing the remaining changes. Do not close linked issues just because one platform merged.

### 2027-01-01 · Keep newer Windows preview changes separate from the approved release ([#3030](https://github.com/DanAakesen/jarvis/pull/3030))

Integrate the approved Windows changes separately from the newer preview. Preserve the installed private preview that also contains later fixes and features. Do not mark the related cross-platform issues complete until their Apple and backend portions are verified.

### 2027-01-01 · Keep notification actions with their original question, approval or task ([#3017](https://github.com/DanAakesen/jarvis/pull/3017))

Each notification action belongs to the owner and the original question, approval or task. Save a correction and reject the original proposal together. A correction never approves a replacement. Put new proactive questions in a writable Chat conversation and use the question ID to recognise a repeated answer. A reply leaves the current conversation on other devices in place.

Offer Undo only for a confirmed task creation with a matching receipt. Show the exact unchanged task before asking for deletion. A failed read can be tried again. If a write may already have run, prevent a second deletion. Respect each registered device's selection of notification kinds at enqueue and delivery. Keep older clients working and leave Focus and sound behaviour unchanged.

[Deploy 1345](https://github.com/DanAakesen/jarvis/actions/runs/53085259707) passed runtime readiness after migration 0179. Keep the migration if reverting the application. A reply without the question ID leaves the question open for up to 24 hours. If a correction loses its acknowledgement, the client can show that the proposal is no longer waiting without being able to confirm the correction. Real delivery and device checks remain open.

### 2027-01-01 · Record Factory Overview at each release ([#3014](https://github.com/DanAakesen/jarvis/pull/3014))

Releases uses the groups shown in Overview. Record completed attempts with their webhook. Store only an Overview observation started after that point, within 20 minutes and before another release. Otherwise mark the observation as missing. Keep movements separate from release contents. Compare against the last proven delivery to the same target. Recompute on late evidence. Unreadable or unconfirmed evidence makes the comparison partial and the count unknown. A known application job is required for Live. An upload alone cannot prove Apple availability.

History belongs to the repository it was recorded against. Changing the repository starts a fresh visible history and preserves the previous records. Release history writers across projects share one SQL application lock. The transaction retries with the same delivery ID on contention. Record Overview observations separately from enrichment, require complete GitHub evidence and preserve proven delivery.

[Deploy 1344](https://github.com/DanAakesen/jarvis/actions/runs/53076887485) passed readiness. Local SQL stress tests recorded all 450 simulated release events with snapshot reads enabled and all 450 with them disabled. Other webhook types could still fail during contention. Real delivery and device acceptance remain open.

### 2027-01-01 · Show the complete forecast and reopen the saved version ([#3013](https://github.com/DanAakesen/jarvis/pull/3013))

PI chooses when to show a forecast. Chat renders native chart data. Voice can use workspace_command with the current owner turn’s weather result. Resolve the reference into a versioned interactive document with one time axis, localized summary and accessible data. Keep real zeroes separate from gaps. Preserve the existing wire format for installed clients and reopen the saved version during follow-ups. No change to model settings, global schema validation or the PI read budget.

Keep a saved forecast separate from each attempt to display it. A known refusal or unsent attempt permits a fresh command. An uncertain outcome stays protected against replay, including when a later request names the same verified device explicitly. Different explicit target devices remain independent.

[Deploy 1343](https://github.com/DanAakesen/jarvis/actions/runs/53073952887) passed readiness. Offline tests checked 168 hourly values, missing readings, parity between Chat and spoken data, and retries after a known failure. An explicit device retry may need new request IDs. Verify natural tool choice and reopening on the devices.

### 2027-01-01 · Start memory lookup while Usage records the request ([#3011](https://github.com/DanAakesen/jarvis/pull/3011))

Keep serial ordering when the pool is busy and for Home. Await both operations and attempt Usage accounting once, even on cancellation or lookup failure. Keep the same retrieval context, request deadlines and action handling. Treat provider transcript timing as an indicator only.

[Deploy 1342](https://github.com/DanAakesen/jarvis/actions/runs/53070964419) passed readiness. The improvement in the simulated calendar scenario matched its injected 60 ms accounting delay. It provides no production latency estimate.

### 2027-01-01 · Review Messages on the requesting iPhone ([#3012](https://github.com/DanAakesen/jarvis/pull/3012))

Bind one private Messages handoff to the original owner request, signed-in phone and active Live grant. Keep preparation and the later outcome on the original redacted tool call. Spoken edits, approval and cancellation use the preview revision visible when the request starts. A changed revision invalidates the earlier approval. Approval opens the editable Apple composer. The owner chooses Send or Cancel in Apple’s composer. Submission does not confirm delivery. No automatic sending, new migration or device registration change.

[Deploy 1341](https://github.com/DanAakesen/jarvis/actions/runs/53067717243) passed readiness. Offline tests covered stale approvals, retries and cancellation. The Windows preview includes the compact Chat status fix. Check cancellation on both devices after the combined Apple build is available.

### 2027-01-01 · Reuse unchanged note sections during indexing ([#3015](https://github.com/DanAakesen/jarvis/pull/3015))

Editing one section used to repeat embedding work for the whole note. Reuse an embedding when the indexed note revision, deployment and full section input match. Preserve completed work when the save deadline expires. Make the latest text searchable and let sync fill gaps. When reusing earlier vectors, check the indexed revision before replacing it.

[Deploy 1340](https://github.com/DanAakesen/jarvis/actions/runs/53057683497) passed readiness. An offline edit of one section in a ten-section note needed one request instead of ten. The review also reproduced duplicate work when a webhook arrives during embedding and a temporary stale index on a slow save without reused vectors. [Track both cases](https://github.com/DanAakesen/jarvis/issues/2845) alongside the native vector check and actual spending.

### 2027-01-01 · Keep Google Drive available through calendar planning ([#3010](https://github.com/DanAakesen/jarvis/pull/3010))

Copying the Google client into the calendar alert planner dropped optional methods. Bind supported file transfer and Gmail session methods to the original client before copying them. Only Calendar writes trigger replanning, including writes with an uncertain result. OAuth scopes and background access remain unchanged.

Offline checks covered spreadsheet search and reading, attachment filing and the shared Chat and Voice path. [Deploy 1339](https://github.com/DanAakesen/jarvis/actions/runs/53054392244) passed readiness. The owner's consent and a real file read remain unverified.

### 2026-12-31 · Carry earlier Outreach corrections into each decision ([#3001](https://github.com/DanAakesen/jarvis/pull/3001))

A newer, unrelated rating could displace repeated corrections. Scheduled and event-driven checks now read up to 1,000 recent rated messages, counting each message once and preferring its Outreach rating and note over a duplicate Chat vote. Match subjects before senders. Within 2,400 UTF-8 bytes, reserve space for repeated corrections and contrasting examples. Jarvis still judges new evidence. Source priorities, spending limits and direct server alerts are unchanged.

Exclude ratings from disabled sources. When any source is off, also exclude ratings with incomplete or unsupported source records. Withhold text if intake removed the subject or sender or if the message indicates a code or sign-in link. Omit mail notes naming codes. Wording can miss sensitive text or hide a harmless note. Report unavailable feedback separately from an empty history and log counts without notes.

Independent tests reproduced the earlier failures and passed on both paths after correction. Use real decisions and delivery records to assess the outcome. A quiet run alone cannot establish that feedback changed the decision.

### 2026-12-31 · Show Factory status before optional history ([#3000](https://github.com/DanAakesen/jarvis/pull/3000))

A slow GitHub read could leave a returning user waiting on placeholders. After 1.5 seconds, Overview can show a snapshot younger than 30 minutes and announce the refresh when it finishes. First reads, older snapshots, verdict checks and the next read after an HTTP write wait for fresh data. Count Ready and Backlog before limiting rows. Releases reads status from SQL and lets clients defer commit history with `history=defer`. Fetch pending history on demand. Ignore late replies to superseded reads.

If feedback changes during a read, retry once and withhold stale test controls if it changes again. Share one refresh notification across readers. Recheck merged pull request references before writing a verdict. A changed reference returns 409 and the next read shows the updated test. GitHub can still change between the final check and the write.

Two hosted runs ran out of time during backend tests. Allow 45 minutes for the whole backend job and retain individual test limits and release checks. [All 314 backend test files passed](https://github.com/DanAakesen/jarvis/actions/runs/53013122095) on the reviewed revision.

### 2026-12-31 · Check a finding’s linked rating with push on or off ([#2998](https://github.com/DanAakesen/jarvis/pull/2998))

A missing rating reference stopped the phone before it could submit feedback. Use one private, uncached detail route for both push settings. Return the current revision for a linked message, explicit null for confirmed absence and a separate unavailable flag for a failed lookup. Keep ownership and revision checks on writes. Without an Outreach store, return the existing item unchanged.

### 2026-12-31 · Verify Chrome tab creation and focus separately ([#2989](https://github.com/DanAakesen/jarvis/pull/2989))

Chrome can create a tab and then fail to bring its window forward. Keep the creation result and check the tab, foreground window, full address and current page before sending input. After a confirmed or uncertain dispatch, suppress a second open for the same owner message and normalized URL. This protection is limited to the running backend process.

Browser progress is optional. Give a silent display one second to respond and keep updates on the original screen. Stop, time limits, permissions and PC failures still apply. In offline tests, a missing phone did not prevent an open and a lost acknowledgement did not lead to input.

A failed lookup cannot confirm a click. Use the existing confirmation for a failed action and preserve useful results, including the names of failed and unattempted bookings. [Mixed replies](https://github.com/DanAakesen/jarvis/issues/2990) still need work when a separate result accompanies a Chrome action.

### 2026-12-31 · Share Factory refresh work and keep one result per test request ([#2985](https://github.com/DanAakesen/jarvis/pull/2985))

During the reported failures, a board read took about 12 seconds at the median. Parse each pull request body once per board and read release evidence in one SQL batch. Deliver events immediately. If an event overtakes a load, flag that result as stale and let newer readers share the next load. Only simultaneous reads with the same repository and permissions share token issuance. Each write gets its own token.

A retry with the same request ID and answer waits for the original result. Reusing the ID for a different answer returns a conflict. Check the latest test instructions and related merges before writing to GitHub. Refuse an answer for a replaced build and keep an uncertain request and its note recoverable. A merge can still race the last check, and a GitHub write can outlast its lease.

### 2026-12-30 · Check Gmail draft membership and preserve the original message ([#2984](https://github.com/DanAakesen/jarvis/pull/2984))

A draft in the Bin counts as discarded. Check Gmail draft membership even when the thread revision has not changed. Keep the existing missing-draft response on iPhone and Windows. A zero-byte body part can omit its data. A missing attachment or an incomplete message must still prevent an unsafe edit.

Header edits preserve the original MIME body. Before rebuilding a formatted reply, check that its plain and formatted versions agree on amounts, punctuation, quotes, list markers and link destinations. Direct the user to Gmail when a rebuild would lose content. The reported failure combined a blank editor with a stale Inbox draft. Tests with simulated Gmail covered both cases and verified that mismatched content caused no write.

### 2026-12-30 · Read the Home feed and current evidence together ([#2980](https://github.com/DanAakesen/jarvis/pull/2980))

Keep receipt history. Look up only the active receipt, named generation and one matching unused lookup per relevant reference. An unhealthy source can also require evidence of an earlier activation. Recheck under lock before committing. Read the stored feed and situation concurrently for Home, Seen and Chat. Include the settings and evidence fingerprints with the stored feed read. If a cited record or settings disagree with the situation, reread up to three attempts under the same deadline. Cancel unused reads, and allow an empty feed to return without waiting on the parallel situation request. No migration or response cache.

The previous service timed out during situation reads. Parallel reads met the deadline in offline tests. The production cause and the effect on real requests remain unconfirmed.

### 2026-12-30 · Share overlapping Home reads and recheck permissions ([#2975](https://github.com/DanAakesen/jarvis/pull/2975))

Home and Now group overlapping requests behind a fresh read that starts after each caller arrives. They retain no completed results. Limit PI receipt reads to relevant rows and apply the existing briefing deadline across settings and sources. Cancel outstanding reads when a dependency fails.

Recheck permissions before saving. If settings changed, reassess the entire publication. Keep confirmed answers across retries. A successful empty answer retires the affected message. If a goal is unavailable, keep a published figure only while the remaining evidence supports it and permissions and expiry allow it. Rounding can affect whether a small change retires a calorie card.

### 2026-12-30 · Reconcile Gmail drafts after changes outside Jarvis ([#2968](https://github.com/DanAakesen/jarvis/pull/2968))

Accept Gmail draft IDs including signed numeric `s:` values in the Drafts list, draft operations and mirror pagination. Encode the ID as a single path segment when calling Gmail. Keep the existing rules for message, thread and revision IDs. Persist the need for a fresh draft mapping before saving changed threads. Keep incomplete or stale results explicit during reconciliation, provider throttling and truncated reads.

### 2026-12-30 · Show shared Factory tests under each applicable device ([#2974](https://github.com/DanAakesen/jarvis/pull/2974))

Factory uses the device labels on each issue to list shared tests under every applicable device. All and the saved verdict still count each issue once. This lets Dan find Watch tests that also require iPhone. The hourly Factory loop reconciles the labels with the test steps and delivery evidence.

### 2026-12-30 · Live 1.2 alone sees and verifies Windows actions ([#2965](https://github.com/DanAakesen/jarvis/pull/2965))

Dan requires continuous screen video throughout the conversation. Live 1.2 listens, identifies targets, observes the outcome and speaks it. Jev or MS Decision 1.1 chooses the action. Codex CLI Computer Use executes it. All contributors must follow the [Vision architecture](vision-architecture.md). Still images are excluded even when a provider or tool forwards them automatically. Leave Windows Vision unavailable if the required interfaces are missing.

### 2026-12-30 · Preserve newer Obsidian saves on retry ([#2933](https://github.com/DanAakesen/jarvis/pull/2933))

After an upload loses confirmation, keep a newer Obsidian save even when its text matches the older version. A deliberate restore and an unchanged save can look identical. Git history retains the earlier edit. Pause uploads if sync could rewrite or remove a name, preserve both copies and continue downloads. The final check cannot prevent a concurrent edit during the upload itself.

### 2026-12-30 · Keep email pictures proportional and visible text available ([#2960](https://github.com/DanAakesen/jarvis/pull/2960))

Keep pictures at the sender’s dimensions when they fit. Scale wide pictures to the available space. If the layout exceeds the reader’s processing limits, show the readable text and leave the original in Gmail untouched. Exclude hidden previews from the text used in Chat, Mail and forwards.

### 2026-12-29 · Let PI prepare Home messages ([#2956](https://github.com/DanAakesen/jarvis/pull/2956))

PI draws on recent context, relevant sources, interests and prior feedback. Dan approved scheduled Home checks that read relevant sources and prepare Home cards. PI may use paid web and X lookups within the existing budget. It reads the last grocery sync without waking the phone. During these checks it cannot take actions, contact people, write to the Inbox or access devices. Ordinary PI runs and rehearsals are unchanged. A legacy vote preserves a quoted version for follow-up. Dismissing it invalidates that version.

### 2026-12-29 · Link one shared grocery list ([#2955](https://github.com/DanAakesen/jarvis/pull/2955))

Chat and Voice use one selected Apple Reminders list for groceries. Other tasks and reminders stay separate. Windows and PI can show the last sync and queue edits. The iPhone confirms each change by reading it back from Apple. A silent notification may wake the phone, but delivery can be delayed. Relinking retires the previous link. Remember answered request IDs for the life of each link so a retry cannot add the same item twice.

### 2026-12-29 · Stop running work by voice ([#2923](https://github.com/DanAakesen/jarvis/pull/2923))

One standalone spoken Stop cancels the owner’s running Jarvis work. Keep calls connected and accept the next request. Leave future schedules, queued sends and completed actions alone. Distinguish standalone English and Danish commands from dictation, questions, negation, quotes and requests to stop a specific thing.

### 2026-12-29 · Count the full day of Watch tasks ([#2952](https://github.com/DanAakesen/jarvis/pull/2952))

Compute progress from the owner’s complete Vault task set in the owner’s local day. A filtered page cannot establish the total. Use trailing task metadata for completion and reopening so dates inside links and code stay intact.

### 2026-12-29 · Keep each Factory verdict with its test request ([#2953](https://github.com/DanAakesen/jarvis/pull/2953))

Each verdict belongs to one test request on one project and issue. Persist the request before GitHub writes and reconcile lost responses by request ID. Preserve later tests, feedback and new worker claims. Expose a saved result for Orchestrator pickup only when delivery is confirmed. Keep the issue open until the approved work meets its merge conditions.

### 2026-12-29 · Resume a lost Live call in the same conversation ([#2947](https://github.com/DanAakesen/jarvis/pull/2947))

One deliberate Start may resume the same conversation only when the service can verify no other call is active. A dropped iPhone connection can still appear active. Check that it is the only call before replacing it and check again before declaring the new call ready. If another device has a call or the check fails, keep the conversation for the next Start. Share the partial reply with Voice without replaying the interrupted turn.

### 2026-12-29 · Windows Vision follows the continuous Live screen feed ([#2948](https://github.com/DanAakesen/jarvis/pull/2948))

Dan directs Windows by voice while watching the screen or walking away. All contributors, including the Orchestrator, must base screen decisions on the continuously updated screen feed sent to Live 1.2. The resulting view verifies the effect and supplies the spoken result. Only Dan can authorize a different approach. The [Windows Vision architecture](vision-architecture.md) excludes screenshots, including for verification.

### 2026-12-29 · Preserve the layout of an opened email ([#2940](https://github.com/DanAakesen/jarvis/pull/2940))

Opening or expanding an email should show its layout and load its pictures automatically. A sender can learn that a message was opened. Lists, search previews, background sync and collapsed messages must make no remote image requests. Links and downloads require a tap.

### 2026-12-29 · Make hands-free Windows control through Live 1.2 a P0 priority ([#2942](https://github.com/DanAakesen/jarvis/pull/2942))

Dan can walk away from the laptop and direct Jarvis by voice while it works across apps. Jarvis verifies the result and reports back aloud. The first goal is for every requested action to work in under four seconds from the end of a spoken command to its correct visible effect. Keep full duplex voice control and defer dedicated Stop testing until ordinary actions work reliably.

### 2026-12-29 · Keep web retries and delayed replies with the original request ([#2932](https://github.com/DanAakesen/jarvis/pull/2932))

Keep a browser draft and its attachments with the account and request that created them. When a reply is lost, read the saved answer before retrying. Keep the same request identity for an exact retry. If History confirms an earlier send owned a queued file, hold the changed question for its author and explain how to attach the file again. Preserve the saved upload. Allow unrelated queued messages to proceed.

Keep pending task, workout and memory updates with the item acted on. Report uncertain task saves accurately. Stop cancels a pending Voice connection even during sign-in.

### 2026-12-29 · Skip unused Windows control scans before input ([#2935](https://github.com/DanAakesen/jarvis/pull/2935))

When `pc_act` only needs to check the application in a known non-Chrome window, it can request `windowOnly` before the first input. Older hosts still return the full list of controls. Preserve the picture used to locate the target. Resume full checks as soon as any tool dispatches input for that request, even if its reply is lost or the bridge is rebuilt. Skipping scans after input made a simulated delayed result arrive too late for verification.

### 2026-12-29 · Recover the original Factory task link ([#2930](https://github.com/DanAakesen/jarvis/pull/2930))

When a Chat reply disconnects, History should link a confirmed `create_task` call to the Factory task it created. The tool result and the stored task must agree on the task ID and originating message. Preserve existing explicit links. Keep failed, uncertain, unrelated and redacted results without a derived link. This lookup only inspects `create_task` results. It cannot derive links for code requests sent through `create_issue` or for selected Mail turns whose results are redacted. This is a read-only projection with no data migration or new action.

### 2026-12-29 · Read a single owner message for internal lookups ([#2929](https://github.com/DanAakesen/jarvis/pull/2929))

An internal lookup of the owner's exact request should not load the contents of up to 19 surrounding replies. Read one candidate immediately before the next ID, omit the paging lookahead payload and still require an exact ID and the owner role. Leave the direct request path and abort handling intact.

Internal readers that only need text and other metadata can omit display blocks and native results in SQL. Voice continuity still needs its booking cards and answer markers, so those Voice rows retain the full metadata. No changes to stored data, public History, visible cards, or pagination for Windows, iPhone, Watch or web.

### 2026-12-29 · Preserve large replies and original profile text ([#2926](https://github.com/DanAakesen/jarvis/pull/2926))

Keep large structured Chat replies readable when the conversation is opened again. Continue to enforce the existing application limits. A rollback of profile migration 0128 must respect text the owner already had, even if it matches the passage the migration appended.

### 2026-12-29 · Keep a Mail question tied to its selected message ([#2928](https://github.com/DanAakesen/jarvis/pull/2928))

An iPhone Mail question can refer to the exact Gmail message open when the owner pressed Send. The shared conversation receives message identifiers and the revision after marking read. Only that turn can retrieve the selection. The existing Mail instructions are unchanged.

Retries include the account, thread, message and revision in the existing submission fingerprint when an email was selected. A retry about a different message cannot reuse the original receipt. Messages without Mail use the existing fingerprint. Windows and iPhone keep their own origin checks.

### 2026-12-29 · Show recorded deployment outcomes in Factory ([#2927](https://github.com/DanAakesen/jarvis/pull/2927))

Show the change title and the outcome that recorded deployments support in Factory. Most pushes were labelled Building indefinitely even though no deployment was running. Use the first line of the change, tag or TestFlight build where available. Let clients use the date when no title is available. Preserve existing fields for older clients.

### 2026-12-28 · Remove verified web and deployment duplicates ([#2920](https://github.com/DanAakesen/jarvis/pull/2920))

Remove verified duplicates and unused code in the web client and its supporting tools. Keep existing service contracts, the web deployment, supported entry points and the rollback paths. Limit infrastructure editing to one duplicated environment variable. The TestFlight helper goes through this normal PR to main, separate from the signing branch.

### 2026-12-28 · Use verified Gmail revisions for Undo ([#2924](https://github.com/DanAakesen/jarvis/pull/2924))

Offer Undo only when Gmail confirms the new revision and reversing the action would restore every affected message. Preserve the existing applied result when proof is missing. Both clients must read the latest state before a new edit and must never substitute a later revision for Undo.

### 2026-12-28 · Recover interrupted Inbox captures ([#2919](https://github.com/DanAakesen/jarvis/pull/2919))

Recover Inbox captures from the notes that actually landed, using each stable item ID. A retry of an interrupted multi-note capture keeps the existing notes and fills the missing first position with the original words. It skips a second model pass that could split the words differently. Include renamed and closed notes in the result without resurfacing a closed note in the active index. Release the attempt's empty reservation after failure, with checks for an intervening completion, nudge, feedback or replacement.

After a lost write acknowledgment, Chat and Voice read the item back by ID. If the read also fails, tell the caller the note may already exist. The Shortcut and MCP routes give accurate retry guidance as well. Keep the existing schema, IDs and client contracts.

### 2026-12-28 · Remove reviewed backend duplicates ([#2925](https://github.com/DanAakesen/jarvis/pull/2925))

Apply the 137 reviewed backend removals from the saved findings. Preserve application behavior, configuration, model placement and entry points. Keep the meaningful wire-size, tone and action checks in the two narrowed cases. Leave the stopped full-source audit stopped.

### 2026-12-28 · Align daily costs and the monthly alert ([#2914](https://github.com/DanAakesen/jarvis/pull/2914))

Use the same daily amounts for the Azure budget monitor and the Usage screen. Add the charges for each UTC day before rounding the day to millionths of a currency unit. Accumulate those days for the monthly total and compare against the threshold before display rounding. Keep the daily values on the server when restoring a saved bill. Preserve the existing one-alert-per-month rule, thresholds, permissions and cost query count.

### 2026-12-28 · Read Tasks again after a vault write ([#2909](https://github.com/DanAakesen/jarvis/pull/2909))

Share an in-flight task scan only across reads that see the same vault write revision. A settled backend write advances the revision even when its reply is lost. A later read starts a new scan and an older scan cannot replace its parsed-file cache. Keep reuse for unchanged files and concurrent reads with no intervening write. This uses the existing single backend replica. No new endpoints or storage.

### 2026-12-28 · Keep saved Factory model selections readable ([#2908](https://github.com/DanAakesen/jarvis/pull/2908))

Keep GitHub Copilot Sonnet 5.6 Extra High as the T3 development default set in #2907. Retire three obsolete entries from the Factory Copilot list. The pinned Factory CLI cannot confirm Sonnet 5.6 and could run paid work on another model, so wait to offer it there until the runner can verify it. Preserve all other models, defaults, reasoning levels and saved selections. Users with an unavailable saved selection can still read it and must select a supported model to change effort.

Client tests use synthetic examples. Audio behavior and the app runtimes are unchanged.

### 2026-12-28 · Use Sonnet 5.6 Extra High for development ([#2907](https://github.com/DanAakesen/jarvis/pull/2907))

Dan chose GitHub Copilot Sonnet 5.6 at Extra High for developer tasks unless he explicitly requests another model. Keep the existing independent review rule and separate the Claude Code usage and attribution guidance from GitHub Copilot.

### 2026-12-28 · Verify uncertain Chrome opens without repeating the search ([#2899](https://github.com/DanAakesen/jarvis/pull/2899))

Treat Chrome’s generic failure to acknowledge an external URL open as uncertain. For an explicit external browser request, check once whether the single focused tab showed the exact requested address, including its query and fragment. Share the bounded tab scan across overlapping and repeated browser calls. Report only what was visible at the time, without returning addresses or titles, claiming creation or page contents, or sending follow-on input. Keep the uncertain result per message and full normalized URL so retries through either browser or PC tools do not open a second tab. Preserve fresh requests, other URLs, confirmed opens, refusals and the internal browser.

### 2026-12-28 · Match spoken digits to the intended Windows control ([#2898](https://github.com/DanAakesen/jarvis/pull/2898))

Bind a named press to the original request when the point model spells the same digit differently. A digit or number word followed by “button”, “key”, “knap” or “knappen” can use the shorter visible label only when both refer to the same unhandled occurrence in the request. Check the physical position against the selected label and require the selected control's bounds when labels compete. Keep operators distinct and preserve order, exclusions and counts. Record which of five intent checks refused an input without logging the request or screen text.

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

## Open questions and proposals

The [plan](../PLAN.md#open-decisions-af) owns unresolved choices and acceptance. Provider call-ID support and live/device behavior are verification questions, not design decisions.

## Index of older decisions

- <a name="2026-12-08--backend-tests-fake-time-no-real-network-few-tests"></a> 8 December — [Backend tests: fake time, no real network, few tests (#2233, #2241)](https://github.com/DanAakesen/jarvis/blob/9105b1d057950b689fe080b974ae34bd04dd835e/docs/decisions.md?plain=1#L1216-L1224).
- <a name="2026-12-07--local-development-workers-orchestrator-merge-and-approvals-that-stay"></a> 7 December — [Local development workers, Orchestrator merge and approvals that stay (#2210)](https://github.com/DanAakesen/jarvis/blob/9105b1d057950b689fe080b974ae34bd04dd835e/docs/decisions.md?plain=1#L1307-L1311).
- <a name="2026-12-07--private-memory-and-vault-export-intent"></a> 7 December — [Private Memory and Vault export intent](https://github.com/DanAakesen/jarvis/blob/9105b1d057950b689fe080b974ae34bd04dd835e/docs/decisions.md?plain=1#L1337-L1339).

<a name="2026-12-15--keep-routine-acknowledgements-brief-2595"></a>
<a name="2026-12-15--bind-native-actions-to-verified-results-2593"></a>
<a name="2026-12-15--use-recent-context-for-greetings-and-alert-replies-2591"></a>
<a name="2026-12-14--alert-feedback-and-meal-portions-in-chat-and-voice-2567"></a>
<a name="2026-12-14--jarvis-interprets-direct-task-requests-once-2565"></a>
<a name="2026-12-14--mid-call-windows-voice-tab-sharing-default-selected-tab-reuse-explicit-new-tabs-and-pi-screen-controls-2553"></a>
<a name="2026-12-14--open-a-named-website-directly-in-windows-chat-and-voice-2553"></a>
<a name="2026-12-14--keep-a-valid-x-post-when-the-optional-long-text-fails-2527"></a>
<a name="2026-12-14--stop-after-opening-a-web-address-on-windows-2553"></a>
<a name="2026-12-13--count-why-x-posts-fail-validation-2527"></a>
<a name="2026-12-13--keep-valid-x-posts-when-optional-data-is-malformed-2527"></a>
<a name="2026-12-13--use-the-focused-windows-screen-for-chat-and-voice-2553"></a>
<a name="2026-12-13--reserve-voice-windows-for-visuals-2550"></a>
<a name="2026-12-13--save-setup-reminders-in-notes-and-explain-azure-billing-failures-2546"></a>
<a name="2026-12-13--chat-can-use-the-address-on-the-iphone-map-card-2525"></a>
<a name="2026-12-13--notify-the-owner-when-an-unread-x-post-cannot-be-read-in-time-2226"></a>
<a name="2026-12-13--icloud-calendars-through-the-server-behind-the-shared-personal-calendar-reader-2292"></a>
<a name="2026-12-13--pi-reads-every-connected-personal-calendar-through-one-shared-reader-2540"></a>
<a name="2026-12-13--bring-the-12-december-windows-work-into-main-2539"></a>
<a name="2026-12-13--fix-duplicate-sends-and-one-tap-model-removal-first-from-the-quality-audits-2421-2536-2537"></a>
<a name="2026-12-13--add-note-rename-and-document-scan-to-the-next-iphone-round-2299"></a>
<a name="2026-12-13--park-lock-screen-approve-and-decline-on-the-factory-live-activity-2297"></a>
<a name="2026-12-13--notification-sound-is-out-of-scope-for-good-2296"></a>
<a name="2026-12-13--drop-phone-origin-chat-marking-for-apple-maps-2295"></a>
<a name="2026-12-13--icloud-calendars-wait-until-pi-reads-every-calendar-and-the-password-is-stored-by-a-one-time-pc-script-2292"></a>
<a name="2026-12-13--old-research-reports-and-research-jobs-deleted-from-production-2283"></a>
<a name="2026-12-13--make-add-to-tasks-match-across-iphone-and-windows-2199"></a>
<a name="2026-12-13--remove-routines-and-presence-modes-from-the-windows-app-2198"></a>
<a name="2026-12-13--soul-decides-personality-and-writing-everywhere-2524"></a>
<a name="2026-12-13--jarviss-live-instruction-text-differs-from-the-repos-text-decision-d-2503"></a>
<a name="2026-12-13--weight-comes-only-from-apple-health-2523"></a>
<a name="2026-12-13--delivery-fixes-count-only-after-a-real-event-reaches-the-owners-phone-2527"></a>
<a name="2026-12-13--first-iphone-round-one-app-icon-scan-meal-work-calendar-switch-notes-dictate-and-build-188-fixes-2487"></a>
<a name="2026-12-13--x-watch-messages-survive-database-save-failures-2527"></a>
<a name="2026-12-13--tomorrow-means-0700-copenhagen-time-everywhere-2199"></a>
<a name="2026-12-13--chat-adds-the-inbound-drive-when-filling-an-events-missing-place-2525"></a>
<a name="2026-12-13--azure-budget-check-logs-each-run-delays-after-start-and-retries-429s-2518"></a>
<a name="2026-12-13--remove-the-old-research-code-and-paid-runner-check-2283"></a>
<a name="2026-12-13--pi-reaches-the-web-only-through-search_web-2283"></a>
<a name="2026-12-13--morning-backend-round-merged-as-one-deploy-2515"></a>
<a name="2026-12-13--durable-empty-observation-baseline-when-working-records-are-full-2230"></a>
<a name="2026-12-13--outside-tool-notices-and-reliable-withdrawal-2237"></a>
<a name="2026-12-13--owner-safe-tasks-reminders-calendar-edits-and-work-mirror-2246"></a>
<a name="2026-12-13--evening-reflection-creates-the-vault-map-for-chat-and-voice-only-2502"></a>
<a name="2026-12-13--live-x-post-text-survives-a-failed-wake-within-its-15-minute-window-2226"></a>
<a name="2026-12-13--failed-wakes-record-where-they-stopped-before-changing-wake-limits-2255"></a>
<a name="2026-12-13--answerable-task-reminder-notifications-push-levels-and-grouping-2296"></a>
<a name="2026-12-13--proactive-wake-log-and-independent-chat-handoff-state-2294"></a>
<a name="2026-12-13--windows-minimised-voice-call-takes-the-composers-place-2335"></a>
<a name="2026-12-13--rename-a-note-within-its-folder-and-keep-every-link-to-it-2299"></a>
<a name="2026-12-12--search_web-is-the-only-web-lookup-with-raised-credit-caps-and-one-quick-retry-2283"></a>
<a name="2026-12-12--usage-routes-for-the-azure-bill-and-github-limits-2300"></a>
<a name="2026-12-12--voice-connection-tool-activity-events-for-the-orbs-acting-state-2323"></a>
<a name="2026-12-12--pi-rebuild-round-1-what-matters-and-follow-through-2481"></a>
<a name="2026-12-12--notes-backend-folder-attachments-index-computed-tags-and-git-file-dates-2299"></a>
<a name="2026-12-12--dictate-capture-route-with-durable-intent-and-serialized-undo-2301"></a>
<a name="2026-12-12--scan-meal-estimate-uses-cheapest-vision-model-and-existing-capture-vocabulary-2302"></a>
<a name="2026-12-12--vault-task-lists-renamed-to-personal-tasksmd-and-work-tasksmd-2475"></a>
<a name="2026-12-12--browser_do-three-state-completion-verification-and-navigation-only-completion-2470"></a>
<a name="2026-12-12--factory-task-issuelabels-cached-in-memory-with-three-state-omission-2469"></a>
<a name="2026-12-12--x-watch-delivery-deploy-handover-gap-catch-up-and-per-event-wake-settlement-2462"></a>
<a name="2026-12-12--non-generic-iphone-page-wrappers-and-simulator-view-type-size-guard-2454"></a>
<a name="2026-12-12--iphone-build-180-feedback-round-health-loading-navigation-5-day-calendar-and-home-screen-widgets-2455"></a>
<a name="2026-12-12--windows-calendar-work-mirror-switch-and-safe-saved-theme-merges-2443-2420"></a>
<a name="2026-12-12--morning-vault_search-validation-and-post-wake-pi_turn-delivery-updates-2453"></a>
<a name="2026-12-12--no-repeating-tasks-planned-repeats-anchor-to-the-set-day-2298"></a>
<a name="2026-12-12--area-rounds-fast-and-full-iphone-ci-lanes-and-testflight-before-merge-2471"></a>
<a name="2026-12-12--iphone-health-overview-page-and-rolling-period-selector-2447"></a>
<a name="2026-12-12--iphone-calendar-swipe-reset-narrow-event-titles-voice-spacing-and-panel-edge-light-2449"></a>
<a name="2026-12-12--shared-jarviscore-date-formatters-and-device-cache-pr-gate-2435"></a>
<a name="2026-12-12--iphone-design-round-shared-tokens-headers-wheel-dock-calendar-swipe-and-systemtextstyle-guard-2436"></a>
<a name="2026-12-11--iphone-home-today-card-next-up-plus-a-short-dated-task-list-2441"></a>
<a name="2026-12-11--per-event-work-calendar-switch-workmirror-2443"></a>
<a name="2026-12-11--dark-logo-is-the-primary-iphone-and-watch-notification-icon-2444"></a>
<a name="2026-12-11--chat-sets-the-work-calendar-mirror-and-event-alerts-when-asked-plainly-2439"></a>
<a name="2026-12-11--saved-themes-shared-appearance-defaults-and-working-iphone-controls-2420"></a>
<a name="2026-12-11--receipts-need-proof-before-done-and-wakes-report-what-really-ran-2427"></a>
<a name="2026-12-11--iphone-keeps-unsaved-note-and-calendar-edits-on-disk-2426"></a>
<a name="2026-12-11--one-loading-rule-on-desktop-and-iphone-2424"></a>
<a name="2026-12-11--jarvis-sends-the-alert-before-a-calendar-event-2413"></a>
<a name="2026-12-11--iphone-navigation-tap-test-gates-pull-requests-not-testflight-uploads-2395"></a>
<a name="2026-12-11--repeating-tasks-continue-when-ticked-calendar-events-switch-between-all-day-and-timed-2422"></a>
<a name="2026-12-11--work-calendar-mirror-invites-the-owners-work-address-2410"></a>
<a name="2026-12-11--quiet-mail-jarvis-messages-about-a-mail-only-when-it-acted-or-needs-a-decision-2412"></a>
<a name="2026-12-10--windows-chat-uses-the-internal-browser-by-default-chrome-only-on-request"></a>
<a name="2026-12-10--routines-and-presence-modes-are-retired-from-the-backend-installed-clients-keep-working-2198"></a>
<a name="2026-12-10--apple-watch-moves-to-the-new-design"></a>
<a name="2026-12-10--a-tapped-link-or-notification-waits-for-the-face-id-lock-in-one-slot-that-is-never-stored-2363"></a>
<a name="2026-12-10--more-iphone-screens-follow-the-approved-design-2286"></a>
<a name="2026-12-10--carplay-follows-the-approved-design-2357"></a>
<a name="2026-12-10--training-is-stored-in-the-database-only-the-old-gym-log-notes-are-not-imported-2353"></a>
<a name="2026-12-10--the-project-board-follows-plan-status-and-every-pi-file-selects-backend-checks"></a>
<a name="2026-12-09--the-iphone-calendar-follows-the-approved-design-honest-about-what-the-backend-cannot-do-2312"></a>
<a name="2026-12-09--iphone-voice-is-rebuilt-on-the-native-orb-2309"></a>
<a name="2026-12-09--the-iphone-app-moves-to-the-approved-design"></a>
<a name="2026-12-09--the-native-orb-is-drawn-with-swiftui-canvas"></a>
<a name="2026-12-09--calendar-routes-read-several-calendars-the-proactive-reader-and-pi-tools-stay-on-primary-2291"></a>
<a name="2026-12-09--the-desktop-app-takes-over-the-pc-bridge"></a>
<a name="2026-12-09--routes-and-place-searches-work-without-the-iphone-from-apple-maps-on-the-server"></a>
<a name="2026-12-09--the-warm-up-and-the-tools-say-where-pis-turn-reference-is"></a>
<a name="2026-12-09--the-proactive-page-drops-one-bad-element-instead-of-failing-the-list-and-a-receipt-counts-as-outreach"></a>
<a name="2026-12-09--a-pi-change-push-names-the-change-in-one-short-line"></a>
<a name="2026-12-09--missing-travel-is-a-gap-of-its-own-in-every-wake-kind"></a>
<a name="2026-12-09--pis-travel-needs-two-named-ends-and-a-wakes-calendar-change-says-what-it-changed"></a>
<a name="2026-12-09--pi-acts-on-what-comes-in-the-calendar-a-vault-task-or-one-line"></a>
<a name="2026-12-09--a-held-pi-message-is-never-lost-and-a-dated-commitment-in-mail-wakes-pi"></a>
<a name="2026-12-09--every-wake-carries-the-mail-that-names-the-next-three-days-next-to-their-calendar"></a>
<a name="2026-12-09--an-event-wake-stays-on-its-events-the-periodic-review-timer-is-removed"></a>
<a name="2026-12-09--money-paces-background-wakes-the-turn-count-is-only-a-fuse"></a>
<a name="2026-12-08--let-the-scoring-decide-which-events-need-a-full-pi-wake"></a>
<a name="2026-12-08--a-pi-rehearsal-runs-the-wake-dry-inside-the-backend"></a>
<a name="2026-12-08--give-the-pi-ranking-the-content-of-each-event"></a>
<a name="2026-12-08--the-daily-pi-turn-setting-is-read-as-at-most-30"></a>
<a name="2026-12-08--raise-the-daily-pi-turn-ceiling-to-40-superseded"></a>
<a name="2026-12-08--stop-running-web-tests-and-stop-pinning-visual-numbers"></a>
<a name="2026-12-08--decision-log-and-plan-merge-additions-from-both-sides"></a>
<a name="2026-12-08--repository-events-stay-out-of-the-proactive-queue-by-default"></a>
<a name="2026-12-08--notify-after-autonomous-durable-changes"></a>
<a name="2026-12-08--owner-class-events-first-and-background-events-never-eat-the-scheduled-turns"></a>
<a name="2026-12-08--score-pi-events-against-an-editable-priorities-policy"></a>
<a name="2026-12-08--record-why-pi-outreach-was-held-and-accept-the-waking-mail-by-its-natural-reference"></a>
<a name="2026-12-08--keep-source-observations-durable-when-situation-context-is-full"></a>
<a name="2026-12-08--the-jarvis-logo-is-the-orb-arriving"></a>
<a name="2026-12-08--windows-draws-the-design-systems-orb"></a>
<a name="2026-12-08--the-windows-widget-is-rebuilt-on-the-jarvis-design-system"></a>
<a name="2026-12-08--every-windows-desktop-page-is-rebuilt-on-the-jarvis-design-system"></a>
<a name="2026-12-08--windows-chat-and-search-are-rebuilt-on-the-jarvis-design-system"></a>
<a name="2026-12-08--windows-desktop-shell-follows-the-jarvis-design-system"></a>
<a name="2026-12-08--windows-home-is-rebuilt-on-the-jarvis-design-system"></a>
<a name="2026-12-08--push-notifications-show-plain-text-not-markdown"></a>
<a name="2026-12-07--route-actionable-intentions-to-ordinary-tasks"></a>
<a name="2026-12-07--jarvis-inbox-scope-and-proactive-access"></a>
<a name="2026-12-07--operational-document-sql-cutover"></a>
<a name="2026-12-07--about-me-supplies-the-owner-profile-to-background-review"></a>
<a name="2026-12-07--proactive-calendar-and-research"></a>
<a name="2026-12-07--direct-provider-evidence"></a>
<a name="2026-12-07--background-turn-allowance"></a>
<a name="2026-12-07--retire-legacy-tone-and-style-settings"></a>
<a name="2026-12-07--investigate-changes-across-connected-sources"></a>
<a name="2026-12-06--vault-priority-updates"></a>
<a name="2026-12-06--calendar-recurrence-and-editing"></a>
<a name="2026-12-06--proactive-apns-reply-text"></a>
<a name="2026-12-06--pi-wake-continuation-budget"></a>
<a name="2026-12-06--change-digest-supersedes-the-context-only-github-and-vault-rule"></a>
<a name="2026-12-06--proactive-status-distinguishes-sent-quiet-and-held-outreach"></a>
<a name="2026-12-06--fold-saved-proactive-preferences-into-about-me"></a>
<a name="2026-12-06--iphone-design-guard-and-shared-theme-profile"></a>
<a name="2026-12-06--personal-memory-categories-are-free-form-labels"></a>
<a name="2026-12-06--load-one-shared-soul-on-pi-and-home"></a>
<a name="2026-12-06--collect-changed-facts-for-pi-digests"></a>
<a name="2026-12-06--automatically-detect-dictation-language"></a>
<a name="2026-12-06--recall-personal-context-in-chat-voice-and-digests"></a>
<a name="2026-12-05--put-x-monitoring-in-proactive-on-iphone"></a>
<a name="2026-12-05--share-one-iphone-swipe-to-reveal-control"></a>
<a name="2026-12-04--share-factory-delivery-progress-across-platforms"></a>
<a name="2026-12-03--refresh-service-health-on-every-read"></a>
<a name="2026-12-03--one-windows-app-with-an-embedded-browser"></a>
<a name="2026-12-03--use-the-codex-subscription-for-image-generation"></a>
<a name="2026-12-03--share-x-interests-and-delivery-settings"></a>
<a name="2026-12-02--route-windows-actions-to-their-origin"></a>
<a name="2026-12-01--share-owner-state-keep-maps-private"></a>
<a name="2026-12-01--keep-results-in-chat"></a>
<a name="2026-12-01--gym-cost-and-status-evidence"></a>

The [December index](archive/decisions-index-2026-12.md) links to the decisions of 1–13 December.

<a name="2026-11-30--separate-clear-food-labels-from-estimates"></a>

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

The [November index](archive/decisions-index-2026-11.md) links to PI runtime selection, the Daily rename, the original Inbox design, the decisions of 19–30 November and other November decisions.
