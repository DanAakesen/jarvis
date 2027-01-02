# iPhone: Software Factory

The Factory on iPhone, reached from More (#2946). Dan approved this design in December 2026. It replaces the earlier Floor and task list. Board, Tasks and Releases keep their own card (`ScreenPhoneFactoryBoard`).

## All projects

- One card per project: name, decisions ("2 need you", red), failing items ("2 items with failing checks") and how old the figures are.
- The test count, large and blue, beside one line per device (iPhone, Windows, Backend, Watch, Other) with a bar against the largest. The count and each line open the project's tests, a line filtered to its device.
- The two newest tests. Each opens that item.
- The queue: Queued, then Coding, Checks, Review and Release as columns (red is the part with failing checks), then Done 48 h.
- Projects with nothing open are one quiet list, "Nothing open". A project whose figures are not confirmed keeps its card and says so.

## One project

- The queue by stage, then groups: Needs you, To test, Working, Queued, Done 48 h. Needs you and To test are open.
- To test has device chips ("All 33", "iPhone 16").
- A row: device tile, title (two lines), then device, number, where it stands and age. A working row has four stage dots.
- Swipe a test right to Approve, left to Failed. Nothing rests open.
- An opened test: number and title, device, "Ready for your test", the path to the test when there is a pull request, **Try** and **Expect**, what Dan wrote after a failed test, facts, then **Approve**, **Failed**, **Open** and one line saying what Approve does.
- **Failed** opens a sheet: reason chips, an optional private note, **Send back**. A note over the service limit is shown, never cut.
- Approve shows "Approving" for a moment. Every verdict waits five seconds with **Undo**, and is sent at once when Dan leaves. The row and its count go at once; the line above the bar says "Approving #N" or "Sending back #N", then "Saved: #N approved" or "Saved: #N sent back" on the server's receipt.
- Closing the Failed sheet without **Send back** discards what was typed.
- A test that comes back says why. "Not confirmed" (caution colour) when the answer may still be saved: "Your approval may still go through" (or "failed result") in the opened item and the Failed sheet; "Checking…" while the same request is asked about again. "Not saved, try again" (red) only when nothing can have been saved. "Check again" when it changed or already has an answer; the next answer is then a new submission, and nothing refused is sent again.
- Only a receipt is called "saved". A report showing the item answered says "#N marked failed" or "#N marked approved". Words the report does not show, or that a different answer replaces before anything shows they arrived, stay in the opened item under "Kept on this phone, not confirmed sent" (selectable), with "Words kept" in caution on the row. They prefill the Failed sheet only for the test they were written for, never a newer one, and are never sent by themselves. Words shown to have arrived are cleared.
- When a choice still under Undo gives way to a saved answer, the line above the bar says what was saved as the Undo runs out, also when a report confirms it first.
- Offline disables Approve and Failed. An item without a test revision says it cannot be answered yet.
- The header says when the figures were checked, never "Live". Updates from GitHub are read quietly and never move the list.

## Words

Approve records an OK on the tested revision only. It never says closed or done; "Approved, waiting to merge" is used only when a merge is pending. A verdict is never called unsaved while it may still go through.

Guesses, not from Dan: the "need you" tag on a card (the drawing had no decisions); the facts beyond Pull request, Checks and Updated; "Open task" and "PR" under the three buttons.

All content is made up.
