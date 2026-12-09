# Decisions

Read [PRODUCT.md](../PRODUCT.md) for requirements and [PLAN.md](../PLAN.md) for what to do next. Merged code and offline fixtures are not live provider or physical-device acceptance.

## Standing rules

| Date and source | Rule |
| --- | --- |
| 2026-11-22 — [Factory and release rules](agent-context.md#merge-and-release-procedure) | Fewer, review-ready PRs. Independent review and green CI for the exact head; fix High findings and fix or track Mediums. Test on device only after delivery, naming the build and daily-core checks in order. |
| 2026-11-22 — [Cost rules](agent-context.md#cost-and-safety) | Work locally. Get approval for costs and the exact command for paid or live tests. Development workers run locally on GitHub Copilot with Claude Sonnet 5.5 at extra-high reasoning effort. |
| 2026-12-08 — [#2241](https://github.com/DanAakesen/jarvis/issues/2241) | Few well-chosen backend tests; extend an existing file before adding one; no duplicate cases; no test calls a paid model or Foundry agent or a real outbound host; never run the whole backend suite locally ([details](#2026-12-08--backend-tests-fake-time-no-real-network-few-tests)). |
| 2026-11-22 — [#2009](https://github.com/DanAakesen/jarvis/issues/2009) | At the owner's request, Jarvis may administer Foundry. Preserve the protected tool contract. |
| 2026-11-22 — [Cutover](pi/cutover.md) | Build and test the replacement, then explicitly delete the old path. No fallback or shim. Call out any deliberate cutover gap. |
| 2026-11-22 — Dan | Use Astra for real decisions; never commit `CopilotAndCodex.md`. Answer first, keep replies short, and put a legend on diagrams. |
| 2026-11-21 — [#2011](https://github.com/DanAakesen/jarvis/issues/2011), [#2012](https://github.com/DanAakesen/jarvis/issues/2012) | Prefer model judgement and deterministic checks for exact results. No new PI approvals, confirmations or guardrails except for DELETE and the approvals Dan keeps: calendar changes, Windows PC control, Foundry model deployment changes, and saving a nutrition estimate, which stays a proposal until he confirms it ([details](#2026-12-07--local-development-workers-orchestrator-merge-and-approvals-that-stay)). Banking is outside this rule. |

## Decisions of the last 14 days

Add confirmed decisions here, newest first. When an entry is older than 14 days, keep a dated link to its text in Git history in the relevant [monthly index](#index-of-older-decisions). Preserve existing IDs and anchors; do not duplicate the text.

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
- **Travel.** A wake has no route or travel-time tool (`apple_maps` shows a map on the iPhone and is held in a rehearsal); PI estimates the journey itself from the two places. Dan's home is only what About me, the situation snapshot, the location source or the Vault say, never a value in code. No server check of the estimate exists; the guarantee is the code-owned instruction.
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

Use corroborating mail or Vault details to fill a missing appointment address on the primary calendar. Reserve 30 minutes as estimated travel on either side when the corresponding location is unknown. An open choice in the owner's priorities can justify a comparison and a standing watch for material changes.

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

Dan selected a single subscription-backed image route. GPT-6 Luna handles image prompts and bounded tasks. GPT-6.1 Terra continues to handle ordinary Chat and interprets screenshots. GPT-6.2 Sol handles research and is the default coding worker. GPT-6.2 Astra is an explicit per-task coding choice. Voice keeps its realtime model. A failed image request reports the failure and never triggers a separately billed generation.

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

### 2026-11-26 · CarPlay shares the phone's authenticated call

Use native templates for the dashboard and active call; reuse the phone's signed-in data clients and Voice session, not a second assistant. [#2104](https://github.com/DanAakesen/jarvis/pull/2104).

### 2026-11-25 · Voice and Appearance

Fix the iPhone orb behind captions and per-call windows. Orb themes pair icon and primary accent; display mode stays independent. From 24 November, app-owned cards and controls use [one shared glass finish](ui/style-guide.md#3-glass-and-surfaces); per-card overrides change colour only.

### 2026-11-24 · iPhone dashboard and editor

Home leads with Up Next. Home and Health share translucent cards and floating chrome; navigation uses the primary accent. Calendar edits the same primary calendar used by Home, Chat and Voice. Notes uses pinned tiles and two-column folders, opens its Markdown editor with an editable table grid, and saves a folder move and content edit together. [#2071](https://github.com/DanAakesen/jarvis/pull/2071), [#2076](https://github.com/DanAakesen/jarvis/pull/2076).

### 2026-11-24 · Personal native palette

Dan chose orange and blue-cyan as independently editable defaults. Use the saved appearance preferences across
iPhone and Watch, including the neural artwork. Use the Watch Up Next card as the reference for the dashboard surfaces.

### 2026-11-23 · Use the local day boundary for capped work

Use the next Copenhagen midnight, not a fixed-hour delay, so queued work can be checked as soon as the allowance resets across daylight-saving changes.

### 2026-11-23 · PI can diagnose its backend requests

Dan approved scoped backend diagnostics in Chat and Voice. Keep other apps, device logs and raw content outside the reader; use [the log reference](reference/logs.md) for what can be correlated.

### 2026-11-23 · Resume the accepted Chat turn and verify internal TestFlight availability

Use server turn state and committed history on return to Chat; do not resend the owner message. After upload, read Apple's processing and internal beta state for the same build instead of inferring availability. [#2043](https://github.com/DanAakesen/jarvis/pull/2043).

### 2026-11-23 · iPhone entry points and Watch navigation

On iPhone, one manual entry adds one meal with kcal and optional protein grams. Omitted macros remain unknown. Log workout and Log lift belong in Home’s + menu beside Upcoming. Watch keeps its existing destinations and uses the native clock and Back area.

Use one Copenhagen-day nutrition calculation for the Today card and the assistant. Choose one daily active-energy total so iPhone and exporter data do not count the same activity twice. [#2055](https://github.com/DanAakesen/jarvis/pull/2055).

### 2026-11-23 · Scoped Azure MCP capabilities

Allow only the pinned Azure MCP leaves for inventory, scoped storage, metrics, health and workbooks. Exclude raw Log Analytics queries: the MCP identity's role union can bypass table-level controls. The separate backend identity handles bounded log reads and queue operations. See [the tool boundaries](architecture.md#tools-retries-and-failure-copy).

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

The [November index](archive/decisions-index-2026-11.md) links to PI runtime selection, the Daily rename, the original Inbox design, the decisions of 19–22 November and other November decisions.
