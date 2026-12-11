# iPhone: Calendar, calendars and the event box

Two pieces of the calendar that were described but not drawn.

- **Calendars:** the layers button in the floating bar (Dan, 2026-12-09: "Fine in the bar") opens a sheet with every calendar and a switch to show or hide it. A hidden calendar keeps syncing; it is only not drawn.
  - Calendars are grouped by account. Dan, 2026-12-09: "Right now i only have one google calender, i have a few others, and a shared icloud calendar. can that be added, it not possible, not add the calendars function." It is possible, so the list shows: **Google** with every calendar in the account, **iCloud** with the shared calendar, and **Jarvis** with "Tasks with a time".
  - A calendar that cannot be changed from Jarvis says "read only". Its events open but cannot be edited or moved.
  - **Add an account** connects another Google account or iCloud.
  - At the bottom: which calendar new events go to. In the event editor, when there are more than three calendars, the Calendar row shows the current one as a single chip that opens this same list.
  - Colours are the calendars' colours everywhere else.
- **The event box (Week and Month):** tap an event and a box opens at the event, which gets an outline. It holds the short version of the editor: title, when, repeat and reminder, calendar, Delete and Done. A repeating event also gets the "Apply to" line (This event, This and later, All), as in Agenda. "Place, notes and more" opens the rest in the same box (the same rows as in Agenda). Tap outside to close; changes are saved as they are made. If the event is in the lower half of the screen the box opens above it. In Month the box opens the same way from the day's list under the grid (third phone; Dan approved it on 2026-12-09).
- **Time zones are not part of the calendar.** Dan, 2026-12-09: "I do not need time zones". Times are shown in the phone's zone, with no zone controls.

**What the calendars list needs that does not exist today** (read from the code on 2026-12-09):
- Jarvis reads and writes only the Google account's main calendar: every call in `apps/backend/src/google/` goes to `/calendars/primary/events`.
- Jarvis holds only the `calendar.events` permission. Listing the account's other calendars needs one more Google permission, so Dan has to approve Google access once more (`apps/backend/src/index.ts` notes that the calendar list returns 403 today).
- Events then need to carry which calendar they belong to, in the backend, the tools Jarvis uses, and the proactive side.
- iCloud has no connection at all today. Two ways: the backend reads it over CalDAV with an app-specific password from Dan's Apple account, which also gives it to the desktop app and to Jarvis itself; or the iPhone reads it through iOS, which is less work but leaves the desktop and Jarvis blind to it. Not decided.

Guesses, not from Dan: the grouping by account, "read only", Add an account, and the short box with "Place, notes and more".

All content is made up.
