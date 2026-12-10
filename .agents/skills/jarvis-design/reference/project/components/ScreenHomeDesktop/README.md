# Home, desktop

Chat first, then everything else as widgets. The composer floats at the bottom centre and the page scrolls behind it.

- **Chat is one keystroke away.** The composer has focus when the app opens, and typing anywhere on Home goes to it.
- **The composer is one row, slightly see-through:** plus, the text, dictation, and one trailing button. Plus opens the same menu the app has today: Photos, Camera, Files, Share window or screen, Live camera. The trailing button is Voice while the field is empty and becomes Send as soon as there is text (and Stop while a reply is running, as today); it is always a ring with no fill. Two lights travel its border. Both are described in `Composer`. No quick-action chips.
- **Six widgets:** Activity, Calendar, Tasks, Notes, Factory, Usage. There is no separate Agenda widget: the agenda is the Calendar's default view. Each is a Widget (see that component): a panel with a title you can rename, a freshness mark and its own controls.
- **Everything is editable.** Every widget has its options menu (⋯) at the top right, always visible: chart type, rename, resize, remove. Hover adds the pencil (rename) and the grip (move). "Edit Home" shows every control at once, adds resize corners and remove buttons, and opens the list of widgets that are not on Home yet.
- **Grid layouts.** Edit mode offers 2, 3 or 4 equal columns, or Free: a 12-column grid where each widget spans 3 to 12 columns. Heights snap to rows of about 100pt. Each widget shows its size (columns × rows) while editing. "Save layout" keeps the change, "Cancel" drops it.
- **Activity shows every target.** Gym and runs per week (`gymTargetWeekly`, `runTargetWeekly`), steps (`stepsTarget`), sleep (`sleepTargetHours`), the energy budget (allowance = resting + active burned − deficit target; left = allowance − eaten) and the deficit target. Each has a progress bar toward the target. Active burned is live: today's active energy so far, updating as it syncs.
- **Calendar has three views:** Agenda (default: today's brief, the day timeline and the next events), Week (an hour grid from 08 to 20 with horizontal hour lines, events placed by time) and Month (the grid with a bar per day for how busy it is, plus the coming days). The chosen view is saved with the widget.
- **Chart type per widget.** The options menu lists the chart types that suit the widget's data (for example bars, line, area, numbers only, table). The choice is saved with the widget.
- Every figure comes from data the apps already have: `homeBrief`, `calendar`, health daily rows (including resting heart rate and HRV), `nutritionBudget`, tasks, notes, the Factory board and usage entries.
- Renamed titles, the grid choice, widget order, sizes and chart types are new settings the app must store.

## Changed in the Windows app (Dan, 2026-12-09)

Dan asked for each of these while the Windows app was built. The drawing above was updated on 2026-12-09 to match, except where a line says it is not drawn.

- Drawn on `ScreenProactiveDesktop`, not here. Title bar: an "Update" button at the right, left of the window buttons, appears when a newer build is installed and restarts into it. Dan: "CAn we also move the update button to the right side please".
- The app reopens as it was closed: full app or widget, maximised or not. Dan: "Can you save the window state on close, so it opens the same way?"
- Closing asks a question only when something would be lost, and lists what; the buttons are "Keep Jarvis open" and "Close anyway". Dan: "it should not show if there is no unsaved changes right?"
