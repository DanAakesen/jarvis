# Chat, desktop

One continuous conversation, as the app has today, with a context panel beside it. First draft.

- **No conversation list.** The thread is one conversation divided into sessions and days. "Earlier messages" loads older ones; the search field in the header searches the whole conversation (filters: source and date).
- **The composer is the same one as on Home, in the same place:** bottom centre of the thread, floating, with the thread scrolling behind it. While a reply runs its trailing button is Stop (a red ring with an ink square); typing during a reply turns it into Send, which steers the reply. The lights, the ring button and their states are in `Composer`.
- **Replies** carry a collapsed "Tool activity" line (count, tools, outcome) that opens to the list, then the text, then any result block. A running reply shows its tool lines live and a "Replying" mark.
- **Result blocks** (charts, tables, maps, generated results) sit inline with their source and how complete the data is. "Open in panel" moves a result to the context panel, where it gets room: figures, a larger chart and the full table.
- **Context panel** on the right: tabs for opened results and browser tabs, a button for a new browser tab, and close. It is resizable and can be closed; the thread then centres in the window.
- **Arriving from Home.** Sending a message on Home animates into this screen: the widgets fade and sink away, the composer stays exactly where it is, the message rises from it into the thread, and "Starting session" appears as the first tool line. The context panel is closed on arrival.
- A message carries no model, token, latency or cost data, so none is shown. That lives in Usage.
- Voice mode and its transcript wait for the signature element.

## Changed in the Windows app (Dan, 2026-12-09)

Dan asked for each of these while the Windows app was built. The drawing above was updated on 2026-12-09 to match, except where a line says it is not drawn.

- Tool activity has no borders. It is one quiet line (wrench, "Working" while the turn runs and "Tool activity" after, the count, the tool names in plain words, an outcome mark, a caret) that opens to a plain list. The wrench rocks and the label shimmers for the whole turn; each row's wrench rocks until that call ends. Dan: "lets not do boarders"; "those tools icons are not animating, the should do stuff while the run".
- Thinking is the Thinking live icon (a dot with two dots in orbit) beside shimmering status text; "Replying" has the level meter. They replaced the three bouncing dots and the pulsing dot on 10 Dec (see `Composer`). No spinner and no orb. Dan: "dont do the spinner on thinking, do something else with thinking that animates"; "i dont want the orb in the tools and thinking".
- A generated HTML view is given the app's theme (colour scheme, page colour, text, accent, surface), so it is dark in a dark theme. Not drawn. Dan: "Can we get it to understand the them so it does not show bright stuff in dark mode in the browser?"
- Beside Chat there is a browser panel with tabs. It is for Jarvis to show Dan things (generated views, pages to read); his own Chrome is for everything else. It has no card and is not drawn.
