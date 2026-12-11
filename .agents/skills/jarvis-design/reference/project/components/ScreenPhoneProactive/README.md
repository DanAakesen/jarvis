# iPhone: Proactive

A log and the way to its settings. Nothing is decided here: when Jarvis needs an answer it asks in Chat, and the row says "Asked in Chat" and goes there. Here you see what it found and did, why, and you give thumbs up or down so it learns. The tabs are in the floating bar over the navigation, where the thumb reaches; the list scrolls behind it. The header keeps the title and how fresh the data is. Two tabs: Log and Checks. The bar's last button filters the log (All, Open, Snoozed, Dismissed), which replaces today's Open and Earlier.

- **Log:** on top, whether it is active, the last check, this month's spend against the budget and the turns used today, with Pause, and one row into the settings (Settings, Proactive). Then every item, newest first: time, what it is, why in one or two lines, the sources it used, and thumbs up and thumbs down on the row. "Check now" is in the header.
- **An item opened in place:** the evidence it acted on, source by source with the time; "Was this right?" with the two thumbs; Add to Tasks, Snooze to tomorrow and Dismiss; and "Talk about it in Chat". A thumbs down offers "Fewer like this" on the row. Swiping a row left dismisses, as today.
- **Checks:** the latest wake (when, how long, cost, how it ended), the last morning digest and the last change to About me; every check today with what started it and how it ended; then the sources and when each was last read.

## What the phone gets today (checked in the code, 2026-12-09)

- **Items** `GET /proactive/items` (`JarvisProactiveItem`, JarvisProactiveClient.swift): title, body, category, urgency, dueAt, evidence (source, label, observedAt), state (new, seen, snoozed, dismissed), snoozedUntil, feedback (useful or wrong), fewerLikeThis, todoAdded, createdAt.
- **Feedback** `POST /proactive/items/:id/feedback`: seen, useful, wrong, fewer, undo_fewer, snooze, dismiss. Add to Tasks makes a task from the item. `POST /proactive/items/:id/conversation` puts the item in Chat.
- **Checks** `GET /proactive/runs`: trigger (scheduled, manual, catch-up), status (running, done, failed, skipped, cancelled), reason, times, findingCount. `POST /proactive/runs` is Check now.
- **State** `GET /proactive/status` and `GET /pi/brain`: paused, quiet hours, next check, budget and spend, turns used and allowed today, the last wake (time, duration, tokens, cost, outcome), the last digest, the last change to About me, the queue, and each source with its state, reason and when it was read.
- **Settings** `GET/PATCH /proactive/settings`: pause, budget, turns a day, sources, categories, scope of suggestions (All, Work, Personal), news feeds, instructions, preferences.

**Thumbs:** thumbs up sends "useful". Thumbs down sends "wrong"; the backend takes it and passes it to the next wake, but today's iPhone app has no button for it (it has Useful and Fewer like this), so the app needs that one action added. "Fewer like this" after a thumbs down sends "fewer". Kept: Add to Tasks, Snooze, Dismiss, Check now, Pause. Removed: answering on the card, Accept and Decline, the time picker, Undo, "Open in Calendar" (none exist, and answers belong in Chat).

## Needs backend work

- **A row for something Jarvis did without telling you.** The log is the items; an item exists when Jarvis found something or sent a message. A wake that only wrote to the calendar, changed About me or stayed quiet leaves no item. The full record of every wake (what woke it, what it looked at, what it wrote, what it told you, the cost) is written to the vault as the decision log and is not served to the app; only the last wake, the last digest and the last About me change are. Serving that log would let every wake be a row here.
- **"Asked in Chat" as a state.** Today the app can put an item in Chat; an item does not say that a question about it is already waiting there.

The All, Work, Personal choice is the scope of suggestions, a setting; it is in Settings, Proactive. Inbox (open notes) and "People and topics on X" leave this page: Inbox is in Notes, X is a source in the settings.

Guesses, not from Dan: the two tabs; the filter in place of Open and Earlier; thumbs on every row and again, larger, in the opened item; the wording of the rows; moving Inbox off the page.

All content is made up.
