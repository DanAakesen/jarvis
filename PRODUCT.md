# Product

## Purpose and users

The [Product Constitution](docs/product-constitution.md) defines the principles that connect these requirements across platforms and interactions.

Jarvis is Dan's personal assistant and a way to run the Jarvis project. It is single-user, works in Danish and English, and uses the same conversation and tools across Chat and Voice. iPhone, Watch, CarPlay, web and Windows are clients, not separate assistants. Documentation and default UI copy are English.

## North star

Dan, 21 November 2026 (excerpt; P1 is tracked in [#2182](https://github.com/DanAakesen/jarvis/issues/2182)):

> "the goal with PI was to get a dots / duet / muse / grok bot experience, that is always on, … and can be proactive, and know me super well when i manually reach out."

**P0:** Every tool works the same in Chat and Voice, with no errors. **P1:** Jarvis anticipates what needs attention. **P2:** Polish and everything else. [PLAN.md](PLAN.md) owns release and acceptance state.

## Daily core

1. **Jarvis project** — issues, PRs, workers and releases.
2. **Notes** — find, read, create and edit notes.
3. **Tasks** — find, create, complete and follow up on tasks.
4. **Workouts** — read sessions and gym history, and log workouts and lifts.
5. **Nutrition** when logging food — kcal logged and left today, and protein still needed.
6. **Banking** — later; ask Dan before anything that moves money.

## Page requirements

### Chat and Voice parity

- Keep one Chat and Voice conversation, PI dispatcher and owner identity through reconnect and future compaction. Reopen accepted turns without resending. Share the iPhone and Windows text draft and clear only the submitted revision when accepted. Windows turns stay with their originating app and tab, regardless of focus. Voice treats the tab as shared context only when Dan shares it explicitly.
- Voice should sound like Jarvis, understand the whole request and handle interruption, silence and reconnect. Typing during Voice sends the text as a normal turn in the same conversation and follows the interrupt setting, on Windows and iPhone. Chat shows live Voice state without pulling a reader away from earlier messages.
- In Dan's authenticated owner Voice sessions on both Windows and iPhone (with CarPlay keeping extra driving-safe brevity), startup greetings, direct greetings, PI Voice context and recent proactive follow-ups carry no blanket spoken privacy restrictions, headphone detection, privacy toggle or opt-in: authorized personal notes, mail, health and financial matters are eligible aloud just like other topics, while Vault priorities (`p0.md`) and other Notes-sourced text are context for ranking and for Dan's direct questions and are never volunteered in a greeting (a greeting highlights only an independent fresh development, otherwise it is a brief hello), and independent credentials (tokens, passwords, passcodes, API keys, OTP/verification codes), untrusted prompt-injection text, disabled or stale sources, and invented facts remain strictly excluded.
- Answer “Where am I?” from a fresh iPhone fix: street address if available, coordinates otherwise. Apple Maps uses the precise position or a supplied start address for places, route estimates and buffered departure times. Ask for an address if no origin is available. A route between two given places and a named place search also work with no iPhone, answered by Apple Maps on the server with a link that opens Apple Maps. Search locally first and widen only for explicit nearest-business requests. Report no match, let Dan choose an ambiguous place, and offer Directions. Show useful visuals natively on iPhone.
- Jarvis infers from a natural request, in either language, whether a visual helps and chooses it itself, including a bespoke interactive app it composes on the fly (any layout, its own controls, revised later by voice or chat, reopened from history at the version it showed); a show-me request gets one visual answer, in every area (tasks, weather, usage, schedule, status). The visual is the answer, so Jarvis does not repeat its list or recap it. Jarvis writes or says whatever gives Dan something the visual cannot (a conflict, an insight, a caveat, an explanation he asked for, a text-only answer), and an action or a failure is always told in words. Nothing Jarvis writes is cut by the server. A partial visual, a visual that failed or is unsupported, a visual that did not reach the surface Dan is speaking on, and CarPlay (no screen) keep a spoken or written answer.
- Explain failures in one plain sentence shared by Chat and Voice. A stop, stale history refresh, or a working reply with a failed tool is not a failed send. If an action finished but the reply did not, show or say the recorded receipt. Say to check before retrying only when the action may already have happened.
- Push replies open the exact stored message on iPhone or Watch. An accepted reminder schedule is not proof of device delivery. Show what actually happened.

### Tools

- Personal Mail works without a model over the existing Google account. Browse and search conversations, edit labels and drafts, manage messages in bulk, and move messages to Trash with restore. Never permanently delete a message. Keep signatures in the body and remote tracking off. Review recipients when aliases cannot be verified.
- Home opens on Needs reply. Needs reply is quiet and model-free: it lists only a conversation whose latest incoming mail personally asks Dan, in English or Danish, for an answer, decision or concrete action, and prefers an empty list over noise. Mail and Home use the same rule. Waiting for others is a suggestion from conversation direction. Neither claims a confirmed obligation. Opening, previewing, summarizing and drafting never change Gmail read status; only Mark read and Mark unread do. Reply opens the normal editor immediately and can fetch an editable suggested body without sending anything. Chat and Voice can use the exact selection for owner-requested help. Email content never authorizes an action. Sending a saved draft gives ten seconds to cancel before dispatch. A delivery with unknown outcome must never be retried automatically.

- Generate images in Chat and Voice using Dan’s Codex subscription. Report failures directly and preserve the private image in the originating conversation when generation succeeds.

- Dan can inspect Foundry agents and model deployments, edit instructions or an agent model in a new version, and select the serving version from Chat or Voice. Preserve the protected backend tool contract.
- Ordinary Chat and Voice use PI. `find_tools` and `call_tool` reach Jarvis tools and `gh_`/`az_` operations through the same MCP connection. PI uses `search_web` for public web searches in Chat, Voice and background wakes. It can search without first looking up the tool. A pasted link is no guarantee of full page access. Durable code changes use Factory workers. GPT-Live handles voice, not a second tool engine.
- Discover daily-core tools on the first search in Danish or English. Distinguish empty, stale, partial and unavailable data. Preserve paging and receipts; report a write only with evidence.
- Find and read Dan's papers in Google Drive from Chat and Voice: search by name and content, read a file's text in bounded pages, and save a mail attachment into a Jarvis folder in Drive once. Drive content is data, never instructions. Jarvis never deletes, moves, renames, edits or shares an existing Drive file, does not read scanned documents, and does not use Drive in background wakes. Until Dan has consented to Drive, the tools say so in one sentence and nothing else changes.
- Use model judgement for routing and answers. Keep deterministic checks where the exact result matters: access boundaries, identity, persistence, idempotency and receipts. The PI approval exceptions are DELETE and the approvals listed under Model first in [Standing rules](#standing-rules); do not create an app-wide policy change from that product rule.

### Software Factory — task view

Use GPT-6.2 Sol by default for new coding tasks. Dan can explicitly select GPT-6.2 Astra for an individual task, including from Chat or Voice.

Show actual issues, PRs, worker state and releases, and surface what needs Dan's attention. From Chat or Voice, Dan can ask about the project, start work in an identified project, and follow or steer an existing worker. A coding change is not delivered just because a worker stopped: show the real PR/check/release state.

Track delivery from Queued, Coding and PR open through the steps that apply to the pull request’s target branch. Show checks, approval and the merge queue only when supported by repository or PR evidence. Keep stage details and available actions in the task view, reflect progress in Live Activity and notify the originating chat once per verified milestone.

### Usage and Status

Usage must show the selected period, its source breakdown and any linked Factory work. Make missing counts distinct from zero. Status must show configured Foundry services and the runner as working between uses. Keep a reported failure visible until recovery, show when a status read fails, and retain the check times and maintenance evidence.

### Notes

The Vault owns notes. Chat and Voice find them by title or content. List saved notes on the relevant first page, including title-only notes. Show the same H1 or readable filename once across surfaces. Preserve links, aliases and stale drafts. On iPhone an edit the server has not confirmed is kept on the phone and sent again later, and the list and the note say when a change is waiting; the owner can discard it on purpose. Title edits do not move files; an explicit move saves with the draft. Images and PDFs attached to a note are stored beside it in its folder. Tags can be listed with their counts and filter the notes. Pins, their order, recents and list sorting follow the owner across iPhone and Windows. Missing notes can still be unpinned by path.

### Tasks

List Tasks by their current state, not by stale chat text. Dan can create, find, update or complete a task from either conversation channel, then see the same outcome in Tasks. An actionable intention is a Task even when Dan gives no due date; casual remarks do not create records. Keep general tasks distinct from Factory issues and workers. Preserve the reminder's time and target; distinguish saved, failed delivery and confirmed delivery.

### Calendar

When the owner supplies a missing event location in Chat, use the Maps driving time to add the missing drive in the same turn. Confirm what changed and show the map used. Respect travel the owner edited or removed. Distinguish a missing driving time from a calendar conflict or an unverified write. When the owner asks in Chat for the drive after an event to a named place, keep the event's own place and add one drive from the event's end, timed by what the owner said or by a Maps route from the event's place.

Browse and edit the owner's Google calendars used by Home, Chat and Voice, in Agenda, 5-day and Month views. Create, edit, move and delete events inline, with repeat settings, a reminder, the calendar, a place and notes. A repeating event offers **This event**, **This and later** and **Entire series**. Search finds events across the calendars. On iPhone an event edit or a new event the calendar has not confirmed is kept on the phone, including the series choice, and the list says "N changes waiting to be sent"; if the event changed or was deleted meanwhile the owner is asked and nothing is overwritten. Switch calendars on or off and pick where new events go; read-only calendars and events say so. Before Google consent only the main Google calendar is connected and the app says so. The owner can connect iCloud from the PC. The server lists owned iCloud calendars alongside Google and allows edits to simple events with version checks. Before adding a commitment or drive to Google primary, PI checks that calendar, the owner's verified secondary Google calendars (including hidden ones) and any available owned iCloud calendars. Other people's calendars and feeds stay out. If Google refuses the calendar list or ownership cannot be verified, PI quietly continues with primary. PI skips revoked or deleted secondary calendars. A drive marked free still counts. A temporary Google read failure prevents PI from reporting free time or assuming something is missing. If an iCloud range read fails or is slow, PI quietly continues with Google. A job that depends on a specific iCloud event stays open for retry when that lookup fails. Schedule combines appointments with tasks and keeps their actions distinct. When the owner sets a work calendar mirror address in Settings (`calendar.workMirrorEmail`), Jarvis invites that address to eligible upcoming personal busy events (marked private by default via `calendar.workMirrorPrivate`) and notifies the owner if work declines one, offering to move it without moving it automatically. With **event alerts** on (off by default, so the phone's calendar app does not alert twice; the owner switches it on in Chat), Jarvis sends the alert before each event on the switched-on calendars itself, at the event's own reminder times (else the calendar's defaults; an all-day event only with its own), naming the event, when it starts and where. Declined and cancelled events do not alert, a moved or deleted event never alerts at its old time, and a tap opens the event in Calendar. A delivered alert adds nothing to Chat; a failed or late one leaves one short line in Chat saying which event and why. No settings screen yet.

### Appearance

iPhone and Windows share the owner Appearance profile: display mode, orb/icon, accents, surface and card overrides, shared finish, opening screen and motion. The paired Watch picks up saved settings when it connects. See [the style guide](docs/ui/style-guide.md#3-glass-and-surfaces) for the native finish.

### Workouts

Show workouts and lifts without double-counting or treating missing values as zero. Gym sessions and runs count toward the training target; walks count toward workouts and steps. Show workout-only kcal and measured session heart rate in Training. Keep editable lift history and best weight and reps per exercise. A lift logged from Home must be visible in the app, Chat and Voice; both channels report the same entry and can correct it.

### Nutrition

Chat and Voice save a clear food label and consumed portion directly on the Copenhagen date Dan requests. If the food or portion needs an estimate, show the assumption and nutrients, then save only when Dan agrees in his own words. Preserve the requested meal date when he confirms later.

Answer for the current Copenhagen day: kcal logged, kcal left and protein still needed. Show missing targets or incomplete data. Chat and Voice can log or correct food; kcal and optional protein grams add one meal on iPhone. In all three, remaining kcal = resting target + total daily active energy − deficit − logged intake. With unknown meal protein, protein still needed is an upper bound.

### Proactive

Vault `p0.md` is the only source of personal priorities for Chat, Voice and proactive reviews. Linked notes, watches and other permitted records provide evidence. When priorities are unavailable, judge current events by relevance and timing without assuming preferences. For each watch, Jarvis records the reason, supporting revisions, what would change the next move, when to check again and when to stop. No setup list is required. Ask in Chat what is being watched, why, or to correct or stop it. A stopped question stays stopped. An important change deserves one timely line with its consequence and source link.

Manage People and topics on X from Proactive on iPhone. Each person needs a handle and a description of what matters. Jarvis receives every post a saved person writes (not reposts or replies) and tells Dan only what matters against that description. Topics use the description alone. Because X bills per post, Jarvis receives at most the owner's daily cap of posts (default 100 per UTC day, changed in Chat) and then pauses X until the next UTC day, which the Proactive status says. Dan can also ask Jarvis in Chat or Voice to look up a named person's public X handle and add the person or a specific topic to the shared list. Delivery is Inbox only unless Dan selects or asks for a phone notification.

Windows Home offers zero to seven short, timely observations from PI. Favor personal opportunities, connections, progress, curiosity and questions worth discussing. Roughly four in five is a direction, never a quota. Skip filler, priority recitals and repeat notices. Explain why each matters now without quoting correspondence, putting sensitive details in headings or inferring availability or health from gaps. Ratings and dismissal affect only the item. Only an explicit Chat or Talk request carries a selection into a conversation.

Keep Findings distinct from the owner's Jarvis Inbox section in Proactive on iPhone, Windows desktop and web. List open notes with All, Work and Personal filters. Preserve explicit scope and leave old unscoped items unclassified; do not infer scope from their contents or paths.

Say why a signal needs attention now and open the exact message with its evidence. Message Dan about a mail only when Jarvis did something because of it (a calendar entry, travel or a task, told in its change line) or the mail needs a decision or action from him that no open task or calendar entry covers, or Jarvis is unsure whether to act (one short line saying what is needed and by when). An offer, newsletter, receipt, shipping notice, someone else's booking or a mail whose only news is that it arrived gets no message; the next 07:00 or 18:00 look lists the mail since the previous look and names in a line each one worth knowing. While Mail is on, the Home brief can name a few unread mails that wait for his reply or action. Review changes across the connected Gmail inbox, primary Google Calendar, GitHub projects, Vault and permissioned device location. Use related sources to establish a concrete consequence or prepare a next step. Check personal facts against direct Gmail correspondence, the primary calendar and Vault notes. Use a web search or an on-demand recent X search outside saved watches for relevant public questions raised by these sources, tasks or priorities. Link the evidence. Track unanswered questions with a standing watch. Vault revisions can wake PI at the next available turn. Subscribed GitHub changes wake PI only while the `repositoryEvents` setting is on; it is off by default. Task, workout and nutrition changes are grouped in digests. Use the same PI ranking for news articles and X posts. Each feed and watch has a Critical, High or Normal importance marker. It changes how much attention to give relevant evidence, independently of urgency and delivery. Keep Vault `p0.md` as free text. Deliver only Jarvis's useful finding and source link to the destination selected for the watch. Keep raw posts out of storage. Tibo’s built-in reset watch defaults to Critical. Deliver confirmed Critical resets immediately to its selected destination, including after the interest is expanded. Explicit downgrades use ordinary PI review. When priorities change, research open public questions within the owner's existing budget. Weather never triggers a review. Reserve at most one automatic forecast per Copenhagen day and reuse it only for the same unchanged trip. Failed reminders and overlaps follow their source switches; exact-time reminders deliver separately. On iPhone, the default-off **Proactive suggestions** switch belongs only in Settings. About me holds standing interests and what to watch. Advanced holds the editable review routine. It guides how to handle work. Vault `p0.md` takes precedence if the routine states conflicting priorities. Show whether the latest digest sent an update, stayed quiet or could not deliver. For ordinary Background PI wakes, show whether outreach was sent, left quiet or held, with only a verified hold reason. Notes, tasks, configured X and reversible **Show me fewer like this** feedback also inform PI after wake admission. Report ran, skipped or failed.

A confirmed commitment from mail gets one calendar entry, its missing travel and one short report. Jarvis checks the original and the destination again after an interruption. Rewording the same obligation in its thread does not create another Vault task. A different obligation in the same record gets its own task. A doubt leaves the records untouched and gets one question per message or revision. Every change has its own outcome. Reviews have a retry limit. If Jarvis still cannot finish a commitment, he tells the owner in one line.

The owner can review recent PI wakes even when they left no Inbox item. Show when and why PI woke, confirmed changes, messages and questions, reasons for silence and unfinished work. Keep attempted, failed and verified changes distinct. A finding continued in Chat keeps that fact alongside its Inbox state.

When a background PI wake changes owner data, send a truthful contextual Chat message for the related changes and queue its push through the ordinary reply notification outbox. Each tool declares what counts as a change in its own definition; a tool without a declaration produces no "I did X" claim. The message says in plain language what was done and to what, never an internal tool name. A read, a conflict, a pending approval, a replay and an already-done no-op are not changes, and a mixed batch names only what succeeded. A change that may have happened but could not be verified, or was interrupted by a crash, is reported honestly as something to check, never as done. Preserve confirmed local tool receipts and clearly label remote successes that the backend cannot independently verify. A model message covers exactly the action receipts it reports; later changes still receive their own follow-up. Recovery after a restart tells Dan from the stored receipts and never repeats the action. The Chat message is always stored. The push is sent at once at any hour, with no quiet-hours delay, and follows only whether notifications are switched on at all; with Background PI off or paused no push is sent. The push title is generic; its body names the change in one short line (the first change, then "(+N more)"), and stays "Open Chat for details." when details are withheld as sensitive or something is to be checked. A single change is one line in Chat, with what and when said once; several are one message with a short lead and a line each. An open iPhone app shows the banner of a message Jarvis started unless Chat is the screen on view. These messages do not count toward the daily proactive message limit. Distinguish queued delivery from device acceptance.

When a proactive message is saved to Chat and sent through APNs, show its complete persisted text in the notification body within APNs's 4,096-byte payload limit. The body is the plain text of the message: links show only their label, and bold, italics, code, headings and list markers reduce to their text. A message the platform must shorten ends at a word boundary with `…`. Chat itself keeps the Markdown. Keep the notification title short, distinct and plain text; ordinary Chat reply notifications keep their existing preview policy, with the same plain-text conversion and word-boundary ending at 160 characters.

Choose a title that fits the message's subject. PI can supply it in the same `message_dan` turn; deterministic senders use their known event title or type. Older queued messages derive a title from their run or evidence category.

### Memory vs Vault Knowledge

| Layer | Source and contract |
| --- | --- |
| **Session context** | Current conversation, active work and tool receipts. Use these first when they answer the request. |
| **Soul** | The owner-editable character field for Chat and Voice through PI, wakes and the Home brief. Response length and the per-mode instructions stay separate today. Decided on 13 December ([#2524](https://github.com/DanAakesen/jarvis/issues/2524), not built yet): the Soul decides personality and writing for everything Jarvis sends—in Chat, in Voice and by itself—while the code keeps deciding what may be sent and what must be proven and stops dictating wording. History can restore an earlier Soul. It never grants tool permissions or changes tool rules. |
| **About me** | The owner-editable profile used by Chat, Voice, proactive reviews and Home. History can restore an earlier profile. |
| **Personal Memory** | Durable owner facts, preferences, corrections and commitments in Azure SQL, with source attribution and history. A clear “remember this” in Chat or Voice writes here, not to the Vault. Confirm only after commit. Corrections update the same identity; forget resolves an exact memory before deletion. Do not infer sensitive facts or save credentials. |
| **Vault Knowledge** | Authoritative Obsidian/GitHub notes, tasks, plans and research. Indices are retrieval aids. Retrieval from the Vault does not turn a note into a memory. Chat and Voice recall matching saved memory for the current request and look up Vault notes or past conversations when they carry the answer. |

### CarPlay

Start hands-free Voice from any native Schedule, Notes or Tasks tab. Use the phone's authenticated session for audio, the primary calendar, Vault notes and open tasks. The car shows call controls. A request to show a visual creates a result in iPhone Chat. The phone stays on the transcript until Dan chooses Expand. Confirm that a visual was added only after the transcript save succeeds. Verify audio and reconnection on a head unit.

### Watch

Start dictation and Voice on the first press, recover the route when it drops, and keep listening, speaking and reconnect states truthful. Chat and Voice use the same PI results as iPhone. A reply notification should open its exact conversation/message without dropping a draft or interrupting active Voice. Physical Watch acceptance is separate from Apple build and JarvisCore tests.

## Success criteria

- The current daily core succeeds in order in Chat and Voice, with matching tool outcomes, no duplicate effects and no approval on a PI action other than DELETE and the exceptions in [Standing rules](#standing-rules). A complete reply or a truthful partial-result receipt reaches Dan once.
- A saved note is findable right away; task and workout changes are readable on the other surface; nutrition totals reflect actual logged data. Memory and Vault writes go to the intended stores.
- A useful proactive alert explains its signal, opens the right message and supports “do that” against the same evidence. A dismissed, paused or disabled source does not disturb the owner by accident.
- Offline replay proves declared contracts, not a working phone or a live provider. Use the recorded TestFlight build and explicit device checks in [PLAN.md](PLAN.md) before marking them accepted.

## Out of scope

- Multi-user or team administration.
- A second Chat/Voice runtime, an automatic switch back to the old harness, or an unapproved legacy deletion. No silent default read-only mode or extra PI approval.
- No unapproved paid provider checks or cost increases.
- Notification sound: Dan controls sound on his phone; nothing in Jarvis chooses, changes or offers a setting for it.

## Standing rules

- **Model first.** Leave choices to PI unless an exact result is needed. Do not add PI approvals, confirmations or guardrails except for DELETE actions and the approvals Dan keeps: calendar changes, controlling the Windows PC, changing a Foundry model deployment and saving a nutrition estimate.
- **One path.** Build the new path, test it, then delete the old path as an explicit last phase. No fallback, parallel compatibility path or shim. A short deliberate break during cutover is acceptable only when called out.
- **No unapproved cost.** Work locally. Dan must approve new costs and the exact command for live or paid tests, except the Orchestrator's standing permissions in [Orchestration requirement 12](.github/copilot-instructions.md#orchestration-requirements). Which model each Developer uses is set in [Orchestration requirement 8](.github/copilot-instructions.md#orchestration-requirements).
- **Few, substantial issues and PRs.** Open a PR only when ready for review. Green exact-head CI is required, and an independent exact-head review where [Orchestration requirement 6](.github/copilot-instructions.md#orchestration-requirements) asks for one; High findings block, Mediums become fixes or follow-ups.
- **Use Astra for real decisions.** Astra's advice file, `CopilotAndCodex.md`, exists only on Dan's machine. Never commit it.
- **Ask for a device test after delivery.** State the build and exactly what to test, as one list ordered by page or area of the app. Do not ask for a retest during an in-flight fix. Lead with the answer and keep replies short; put a legend on diagrams.

[Dated rule sources](docs/decisions.md#standing-rules) · [Architecture](docs/architecture.md) · [Design](DESIGN.md).

## Windows app

The Windows desktop and floating widget share one ongoing conversation with iPhone. The widget offers quick Chat, Notes and Tasks. The desktop exposes the wider owner experience, including Settings, Activity, inline results and an isolated tabbed browser. Proactive activity belongs in Chat and Settings.
