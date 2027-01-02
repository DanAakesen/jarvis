# Apple Watch: face, Smart Stack and iPhone briefing widget

Approved design (#2949): Dan raises his wrist and sees his day on Apple's Modular Ultra face, then talks hands free.

- **Face.** Seven complications: date with today's timed events around it, task ring (one piece per task due today or late; done lit, late red; number left), voice wave; next event, steps against today's goal (raised when the week is behind, tick at the plain target), gym, run and battery; weight, body fat and lean mass, each with its 30-day line. The orange Action button runs the Talk control.
- **Task ring.** Segments up to 12, continuous above; a tick when all done; dim 0 when nothing is due; a dash when unknown, never 0.
- **Tinted faces.** Only opacity survives the tint, so every empty part (date and task rings, steps track, gym and run dots) is drawn faint beside filled parts at full strength.
- **All-day event today.** "Today" and its name only, so the name gets the room; a later all-day event keeps its weekday and "all day".
- **Smart Stack.** Briefing (one message, Next) and next task (Done), plus a health card. Watch widgets allow no sparklines in the card; Done waits for the Watch app to confirm it and is never shown done before then.
- **iPhone Home widget (medium).** The briefing, one message at a time in the server's order, moving about every 15 minutes, with Next. Showing or skipping never marks seen.
- **Notifications (designed earlier, not built; drawings in this card's Git history).** The five phone kinds answered on the wrist: Needs you (the text, Send and No, speak a change); Done for you (what and why, Undo); Reminder (Done, 1 hour, Tomorrow; double tap is Done); Factory result (quiet); Reply (the answer and Dictate back). Today the Watch handles replies only.

All content in the preview is made up.
