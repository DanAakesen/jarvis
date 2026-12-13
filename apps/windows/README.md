# Jarvis for Windows

One Electron app switches between an always-on-top widget and a desktop window.
The native app signs in to the owner's live server through Microsoft and stores the
session using Windows encryption. The browser preview uses sample records and simulated voice.

## Run

Use Node 22.12 or newer within Node 22. Run commands **inside `apps/windows`**;
the package and lockfile are independent from the root workspace.

```powershell
cd apps\windows
npm ci
npm run setup:electron
npm run build
npm start
```

`setup:electron` downloads the pinned Electron runtime from its official release
source. It is needed once after installing dependencies; repeated runs reuse it.
`npm start` opens the built native app without a development server.
`npm run build` also builds the .NET helpers in `pc-host/` and `browser-host/`, so it needs the .NET 10 SDK. The PC
that runs Jarvis needs the .NET 10 Desktop Runtime and the Microsoft Edge WebView2 Runtime (part of Windows 11).

For development, run `npm run dev` in one terminal and `npm run start:dev` in
another. The same renderer is also reviewable at http://127.0.0.1:5178. That
browser preview adds edge, motion and surface controls around the widget.

Run `npm run package:windows` to build the portable distribution under
`release/Jarvis-win32-arm64/` on Snapdragon PCs and `release/Jarvis-win32-x64/` on x64 PCs. Packaging, private installation and installed-build checks use the native Windows architecture. Set `JARVIS_WINDOWS_ARCH` (`x64` or `arm64`) to select a different target. Keep the folder together and launch `Jarvis.exe`.
The portable and checkout builds share the same Windows profile. For the private
signed installation, run `pwsh -File scripts/install-private.ps1` after packaging.
The stable launcher verifies the local update signature, checks the archive hash
before extracting, and launches the selected release. Start Menu and taskbar
shortcuts use that launcher. Quit a running build to switch to a newer release.

## Offline work

Opened notes, task lists and previously read calendar ranges have encrypted copies on
this PC. Save note, task and calendar edits offline and Jarvis queues them for reconnect.
If another device changes a note, its version stays available beside your draft.
Queued calendar events survive a restart independently. Calendar conflicts retain the local edit for review or saving as a separate event.
Chat drafts survive restarts. Sending a turn and live Voice require connectivity.
The microphone can use the installed Handy Parakeet model for local Danish and English dictation.

## Interaction

The widget is built from the Jarvis design system (`src/design/widget.css`). It has three shapes on one surface: the
resting mark, the mini bar and the open widget. The mark is drawn by `src/WidgetMark.tsx` and nowhere else, so a new
mark replaces that one component.

- In **Orb only** mode, click the resting mark to open Chat. Enter and Space activate a focused mark. Click it again,
  or the fold button at the end of the top bar, to fold the widget. While Jarvis works or waits for an answer the ring
  of the folded widget warms, and a count shows what waits. A finished reply shows in a card beside the mark for five
  seconds; hover or focus pauses the countdown, and **Open chat** or **Reply** opens it.
- In **Mini bar** mode the folded widget is a bar with an ask field, dictation, Voice, Notes, Tasks and More. Enter
  sends without opening the widget. The reply drops under the bar and stays until it is dismissed or answered;
  **Open chat** and **Copy** act on it.
- The open widget has a top bar with Chat, Notes, Tasks, More, a button that expands to the desktop window and the fold
  button. Chat is the same thread and composer as the desktop page. Voice takes over the body of the widget. Below
  400 px wide the tab names hide and the icons stay.
- Moving away, clicking elsewhere and switching apps leave the widget open. Escape closes More, then the body, then
  the bar in Orb only mode.
- Drag the mark or the top bar to snap to the nearest edge of the current monitor's work area, or pick an edge under
  **More → Dock to**. Moving it preserves its open view, conversation and unsent draft. A bottom-docked widget opens
  upward. Drag a free edge or corner of the open widget to resize it.
- **More** also holds **When folded** (Orb only or Mini bar; choosing one folds the widget to it), **Open in Jarvis**
  and **Settings**. The edge, size and folded form are saved locally across launches.
- Right-click the native mark (or Shift+F10 while focused) for docking and Quit.
  Ctrl+Alt+J reveals the native widget when the shortcut is available. Alt+F4
  closes Jarvis. Tab and arrow keys navigate the bar and the More menu.

## Notes and Tasks

In the widget, notes and tasks are edited in place (`src/library/WidgetLibrary.tsx`); there are no separate edit pages.

- **Notes** lists unsaved drafts, pinned notes and all notes, filtered by the folder chips or the search. A note opens
  in the widget: back to the list, a switch between reading and Markdown, pin, delete, the folder, the text, and
  buttons that insert a task line, a heading, a list item, a note link or bold. **New note** is at the bottom.
- **Tasks** groups open tasks by date, filtered by Work and Personal or the search. A task opens inside the list with
  its date and time, priority, scope, source note, notes, delete and **Done**. **Add a task** is at the bottom.
- Save with the Save button or Ctrl+Enter. Closing the widget, switching tabs and expanding the window preserve a draft.

Use `src/design/Buttons.tsx` for buttons, icon actions and dropdowns (`Button`, `IconButton`, `SelectField`), and the
design system's classes (`jv-field`, `jv-chip`, `jv-seg`) for fields, pills and segmented controls. The earlier
`src/ui/Controls.tsx` and `controls.css` are gone. View styles handle layout and specialized motion.

## Home and the design system

Every page of the desktop window is built from the Jarvis design system. They share these parts:

- `src/design/tokens.css` holds the colour, spacing, radius and type tokens for the four accent themes in light and dark. `src/design/components.css` holds the components (panel, button, segmented control, chip, table, KPI tile, timeline, menu, composer dock and more).
- Everything is scoped to the `.jv` class, because some token names (`--page`, `--surface`, `--focus`) also exist in the older stylesheets with other values. A page opts in by putting `jv` on its root element; pages without it are unchanged.
- The page follows Appearance (`src/ui/useAppearance.ts`, `useTheme`): light or dark, the theme, the gradient, frost and glass sliders, card glow, Glow (`--jv-glowness`: the corner light, the light under the pointer and the colour behind the page), Corner radius (`--jv-radius`, 24 is the design's own), Background (Living aurora, or Daylight studio for an even backdrop), Motion (full, calm, reduced; `html[data-motion]`), background motion and solid glass. Every setting shown has an effect on the desktop; the surface and card colours of the shared profile are not shown and not applied.
- Themes (`src/design/themes.mjs`, `own-theme.mjs`, `theme.mjs`). A theme is a name and look values of the profile: the two colours, card glow, gradient, frost, glass, glow, corner radius, background and the icon. The four designed themes (orange, red, teal, blue) are in `tokens.css`. An accent that is a designed theme's own takes that theme's tokens; any other colour takes the nearest theme for what the accent does not decide, and `own-theme.mjs` works out the accent tokens from the colour itself (accent, its ink, the colour on it, the soft fill and the chart colour, each fitted to at least AA contrast in light and dark) and puts them on the page as a style sheet. Choosing a theme writes all its look values to the profile, the second colour included, so every device draws the same. Saving a change to the look while a theme is in use saves it to that theme; a designed theme keeps the edit until Restore original. New theme keeps the look shown under a name. The list is kept on the account (`appearance.themes`, up to 24 of `{ id, name, values }`, and `appearance.theme-id`), so iPhone and this PC offer the same themes; `src/design/useThemes.ts` reads it and saves it together with the look in one save. Against a server that does not keep themes yet, the list is kept on this PC (`jarvis.windows.themes.v1`) and moved to the account once, the first time the account has an empty list.
- The opening screen (`FullChatApp.tsx`, `.jv-opening`), once for each start of the app, about four seconds: the orb comes out of a blur and connects, then thinks while two rings leave it and the name and a greeting are set under it; then the orb grows and dissolves while the app comes into focus behind it. Reduce motion and the Reduced motion setting skip it, and Appearance turns it off.
- Loading has one rule on every page (`src/design/Loading.tsx`, styles in `components.css`). The first time a card or section opens, `Loading` draws the outline of what is coming (rows, a chart, tiles, a table, text, a form or the graph) with a quiet pulse, and what is already known is shown at once. Every later read keeps what is on screen: `refreshLine` on the card's header runs a 2 px accent line under the title, and `refreshDim` dims the content once the read has lasted half a second, so the re-reads a page does on its own do not make it blink. No screen writes a "Loading…" row; the only words are "Still loading…" after five seconds and "Could not load" with Retry on failure (`Failed` in `Widget.tsx`). Reduced motion stops the pulse and the line and keeps the dimmed state. `tests/loading-rule.test.mjs` guards it.
- Geist and Geist Mono are bundled with `@fontsource-variable`, because the content security policy allows no remote fonts.
- Depth and motion (`src/design/polish.css`, `motion.ts`, `Roll.tsx`, `counting.mjs`). There are three levels: the page with a soft light of the two accent colours behind it, a panel with a shadow and a lit top edge (`--jv-depth-1`, `--jv-depth-2` under the pointer, with a light that follows the pointer), and what floats (`--shadow-float`). Panels and rows arrive in order on the first visit. Interacting ends the entrance immediately. Figures move from their last displayed value. Chart marks, neighbouring widgets and task rows move into their new places. Completing a task holds the row for the tick. The active navigation and segment markers slide, and a theme picked on Home opens from the Theme button. The current page's icon in the rail takes the accent; there is no side line. All of it is scaled by the Motion setting and removed by Reduce motion.
- `src/design/PageMemory.tsx` remembers page choices, filters, selections and scroll positions during the current desktop session. Back, Forward and the navigation rail use the same history. A link to a specific item takes priority. Switching accounts clears the history.
- `src/design/Feedback.tsx` confirms saved changes. Undo can restore a removed named layout or reverse a task status change when the refreshed version still matches. Completing a repeat that generated a new occurrence and deleting a record have no automatic reversal.
- Nothing is left empty beside a list: Tasks shows the next task and the few after it, Notes the pinned or latest notes as cards, Search the first notes of the vault, and an empty Chat a greeting with the composer in the middle of the page and four ways to start. Home's header says the day in a line (overdue, due today, what is next), and Proactive lays its checks and the Inbox side by side.
- `src/design/Widget.tsx`, `Menu.tsx` and `charts.tsx` are the React parts: the widget frame with its loading, empty and error states, the popup menu, and the charts.
- Charts: every chart on Home and Health is drawn by `Chart` in `src/design/charts.tsx`, and the Usage page's cost chart (`src/usage/UsageCharts.tsx`) uses the same marks: bars with a square base and 2px rounded tops, 1.5px between stacked parts, 1.75px lines, a fade under an area that follows the Gradient setting, targets as dashed lines, and marks that rise or fade in once (scaled by the motion setting, off with reduced motion). A chart can be drawn as bars, line, area or dots; several series as stacked bars, grouped bars, lines or a stacked area; and a run of days as a heatmap (`HeatDays`). On Health, a button that shows when a chart is pointed at or focused picks the type, remembered on this PC under `jarvis.windows.chart-types.v1`; the Usage page has the same button in the chart's header (`jarvis.windows.usage.chart`); Home widgets pick it in their menu.
- The Home layout is stored on this PC under `jarvis.windows.home.v1`. `src/home/home-layout.mjs` repairs whatever it reads. In the Free grid each widget has its own place (column and row): Edit Home moves a widget by the grip above its header to any cell, the widgets in its way move down, a widget stays where it is put with empty cells around it, and a corner resizes it while the opposite corner stays. In Edit Home the chart type button in a widget's header, or a click on any of its charts, opens the choice of chart type. The header button sets the type for the whole widget; a click on one Activity chart changes that chart only, and offers its colour. A colour is a slot of the theme's chart colours, not a fixed colour, so it follows the theme and the light or dark appearance; the status colours are never offered. Elsewhere a chart of one series offers the same colours in its chart type menu, stored under `jarvis.windows.chart-colours.v1`. The 2, 3 and 4 column grids keep the widgets in order instead. The Activity tiles always fit their widget and never scroll: a tile without room drops its note, then its bar, then its unit. The widget's options menu, and its chart type button in Edit Home, have a Show list to pick which tiles are shown. The Activity tiles arrange themselves to the size of their widget; a tile with room draws its trend as a full chart with an axis, the days, the target line and values on hover (Gym and Runs show the sessions per day of the week) and Budget lists the figures it is made of.
- The Home Tasks widget (`src/home/ListWidgets.tsx`) lists tasks in groups under their own headings: Overdue, Today, then Upcoming with the next eight tasks that are not due yet, so a day with nothing due still shows what is ahead. New task in the widget makes the task in the list the widget shows (Work or Personal).
- A note or a task opened beside Home, Calendar, Health or Search (`src/chat/SearchPane.tsx`) is shown with the editor of its own page, `NoteDetail` and `TaskDetail`, which take a `pane` with what leads out of the pane. There is one task editor and one note editor in the full window.
- Dates and times are picked in the app's own pickers everywhere (`src/design/DateInput.tsx`): `DateInput` opens a month, `TimeInput` opens the hours and the minutes in steps of five, and `DateTimeInput` is both in one field. All three can also be typed. No screen uses a bare `type="date"`, `type="time"` or `type="datetime-local"` input.
- A chart with little room (under 280 px wide or 130 px high, as in a Home tile) writes thousands as `6k` in a smaller size, leaves the text off its target line, and names a gridline only where its figure has a line of space and differs from its neighbour (`src/design/charts.tsx`).
- The activity sheet behind the bell (`src/ui/Activity.tsx`, `BackgroundActivity.tsx`) uses the design system's surface and buttons through `src/design/Buttons.tsx`, which keeps the call shape of the earlier controls.
- `src/design/shell.css` is the window frame every desktop page sits in: the title bar, the icon rail (`src/chat/DesktopNavigation.tsx`), the page backdrop with its dot grid, the slim page header and the command palette (`src/chat/DesktopCommands.tsx`). The rail shows icons only, with the page name as a tooltip, and marks the current page with a filled background. Only these frame parts carry `jv`; a page that is not rebuilt yet holds no `jv` element, so its own styles are unchanged.
- Desktop Chat keeps a 720px reading width, day and session dividers and the same floating composer as Home. Select the step count to inspect each outcome, including a browser page that opened without verification when the server reports `opened_unverified`. Hover or focus a reply for its time and Copy. Expand Sources to open links. Sort a comparison by a column, click again to reverse it and a third time to restore the original order. Copy keeps the displayed order. A comparison can open beside Chat. Follow-up actions add editable text to the draft and leave sending to the owner. The page header holds the conversation search (`src/chat/ChatSearch.tsx`): a hit that is loaded scrolls into view, an older one opens in place. The side panel next to Chat shows its tabs in one row. Long chats open with the latest eight messages plus any live turns. Scrolling up brings in older history. The thread follows the newest reply at the bottom and keeps the first visible message in place when resized while reading.
- The title bar Chat button or Ctrl+Shift+J opens the same conversation beside a page (`src/chat/PageChat.tsx`). Add to draft inserts the visible selection summary as editable text. Only Send submits it. Escape closes the pane and Expand Chat opens the full conversation with the draft intact.
- `src/design/search.css` and `src/search` are the Search page: the vault as one graph of notes and open tasks, grouped by top folder, with the search field over it. A query lights the matches, moves the view to them and lists them at the left; the selected one is previewed at the right, where a task can be completed and a note or task edited in place. List shows the same results without the graph. `src/search/brain-layout.mjs` computes the positions once per vault snapshot, so the picture is the same every time; `BrainCanvas.tsx` draws it on a canvas and honours reduced motion and the background-motion setting.
- Every page has the same frame: a root `<div class="jv jv-page jv-<name>-page">` whose first child is its own `jv-pagehead` header. The shell draws no page heading; it lays its actions (sync state, Activity) over the right end of that header. Each page has one stylesheet in `src/design` (`library.css`, `calendar.css`, `factory.css`, `health.css`, `usage.css`, `status.css`, `settings.css`).
- Desktop Notes shows root notes in the folder pane. The title and body scroll together above the formatting tools. Focus on note hides both lists until Esc. Open linked notes from Links or Ctrl+click a link while editing. Back restores the draft, selection and scroll position. Ctrl+S saves the open note. A note in the list, and a note result on the Search page, has a right-click menu (also the context-menu key or Shift+F10): Edit opens the note in Notes ready for writing, and Delete asks first and then deletes the note (a read for its current version, then the note delete call). A folder in the tree has the same kind of menu (`FolderMenu.tsx`): Rename asks for the new name and Delete asks first, naming how many notes go with the folder. The vault counts the folder again; when it holds something else than the dialog showed, the dialog shows the vault's numbers and asks again, and any other refusal (a folder that is too large, a fixed folder) is shown in the vault's own words. The top-level scope folders and everything under Inbox and PI are fixed, so their menu rows are switched off. Home has a Theme button next to Edit Home (`src/home/ThemeButton.tsx`) for the standard themes of Appearance and the owner's custom colours, which are remembered on this PC while a standard theme is in use. In Edit Health, click a chart to choose its type and colour (`ChartEditing` in `src/design/charts.tsx`). On Overview the period control also sets the days of the training grid and its figures and limits the Day and Session steppers to that period; a click on the selected day returns to today. The grid of days and the small trends of Recovery take a type and a colour too (`Pickable` in `src/design/charts.tsx`). Recovery (`src/health/RecoveryPanel.tsx`, rules in `recovery-levels.mjs`) says what each figure means: the level it is at as a status (green, amber or red, with an icon), a bar of the levels from worst at the left to best at the right with a marker and the figure where each level starts, whether the period moved for the better against the days before it, and what to aim for (the next level). Resting heart rate and heart rate variability are read as the mean of a week, VO₂ max as its latest reading. The levels of resting heart rate (a common fitness table) and VO₂ max (The Cooper Institute) depend on age and sex, which the app does not know, so the person button in the panel's header asks for sex and year of birth once and keeps them on this PC only; without them, and always for heart rate variability, the figure is set against the owner's own usual range (the middle three fifths of the last 90 days). Body on Overview draws weight, body fat and lean mass as three lines on one chart: the kilo axis at the left, and body fat on a second axis at the right in its line's colour (`side` on a line layer of `Chart`); the three figures above the chart are its key. A body line always starts at the left edge of the chart (`lineOf`): from where it stood between the last reading before the period and the first one in it, or level from the first reading when there is none before. The iPhone's gym sheet saves a session and its lift as a note in `Personal/Health/Gym log` (the name holds the day and the type, a `- Lift:` line the lift), not as a lift record, so Health reads the newest 80 of those notes for Strength and Records (`noteLifts`, `mergeLifts` in `health-math.mjs`) and counts their types, with the workouts logged here and Apple Health's own names, in the Workout types panel (`workoutTypes`). On the Factory Floor a stuck task says in plain words what happened (`advice` in `src/factory/delivery.ts`): a pull request closed without merging, an expired session, a crash, or an agent that stopped without opening a pull request (the server reports that last one as "Finished"). The task panel shows the actions its state allows at the top, and a row has a right-click menu with the same actions and links to the issue and pull request on GitHub; Cancel task asks first. On Calendar, the top and bottom edge of an event in the day and week views can be pulled to change its start or end, to the quarter hour; a short bar shows on each edge on hover, and letting go saves the new time at once (`saveNow` in `useEventEditor`); the editor opens only when the save fails. In Voice, the row of controls holds Captions (CC, hides or shows the caption text; kept on this PC), mute, the two share buttons of a live session and End. Tasks shows overdue, the next seven days including today and undated tasks. Choose a group to filter both the list and Next up. Icons and text distinguish Work from Personal. Complete and Reopen update both panes and the counts from a confirmed write. A refresh with the previous version cannot reverse the change. The widget keeps the compact views in `LibraryView.tsx`.
- Navigation: the button left of Back in the title bar switches the left navigation between icons and icons with names; the choice is remembered (`jarvis.windows.nav.wide`).
- Window memory (`src/ui/window-memory.ts`): Jarvis opens the way it was closed, as the widget or the full app, and maximized or not.
- Update button (`electron/update-check.mjs`, `src/chat/WindowTitleBar.tsx`): when `scripts/install-private.ps1` installs a newer build while Jarvis runs, the title bar of the full window shows Update within ten seconds; pressing it restarts Jarvis through the launcher into that build.
- Dropdowns and dates: every dropdown draws its own list (`src/design/components.css`), and a date opens the app's own month (`src/design/DateInput.tsx`); the built-in Windows pickers are not used, and a time is typed.
- Calendar (`src/chat/DesktopCalendar.tsx`, `src/calendar`): Day, Week, Month and Agenda, a zoom for the hour grid of Day and Week that is remembered, a drag over empty hours that opens a new event for that span, a drag on the top or bottom edge of an event that changes its start or end, a small month to jump around, the selected day at the right, and the event editor as a dialog over the calendar. Dragging an event to another time or day saves it at once, like dragging its edge; a failed save shows in the editor.
- Factory (`src/chat/DesktopFactory.tsx`, `src/factory`): Floor (each active task through the delivery steps), Board, Tasks, Releases and Clean-up. Copy takes the open issues on Home, the matches in one Board column or every page of filtered Tasks. Each line includes the complete title and GitHub labels. Tasks prefer the linked issue labels and fall back to the same project's board. Closed issues leave the board after 14 days. Unavailable labels are distinct from a confirmed empty list. Clean-up (`CleanupView.tsx`, `GET /factory/cleanup`) lists the stopped tasks of the project that left an open issue, an open pull request or a branch on GitHub, and says plainly when the list is not complete. A task (in its panel and in Clean-up) offers only the GitHub actions the server lists for it (`GitHubActions.tsx`, `POST /factory/tasks/:id/github-actions`): close or reopen the issue, close or reopen the pull request, delete the branch. Each asks first and names the issue, pull request or branch; an action that was already done on GitHub counts as done, and a refusal shows the server's own words. Cancel task asks first and says that it stops the agent only. Start again shows only when the server's report allows it, and the paid run starts only after the owner confirms the server's question. What happened to a task is the server's headline; the app's own words (`advice` in `delivery.ts`) are used only when the report could not be read. Clean-up can tick several tasks and run one action on all of them (delete branches, close issues, close pull requests): one question names every target, the single-task request is then sent for each in turn, and a refusal for being too fast ends the run. Home's Activity widget draws Active, Budget and Deficit with a trend like Steps and Sleep: active energy against the average of the days before, energy eaten per logged day against today's allowance, and the deficit each full logged day reached against the target. Each of those tiles is drawn the way that suits its measure (the widget's chart type `auto`, "Best for each": bars for counts and totals, an area for sleep and active energy, a line for resting pulse), with the period before as a dashed line and, on Steps, Sleep and Resting HR, the change against it beside the label.
- Charts (`src/design/charts.tsx`): `compare` draws the same measure of the period before as a dashed neutral line, and `legend` a key per series whose figure is the latest value, or the one under the pointer. Bars rise from left to right and move to a new height when the period changes; a line is drawn from left to right. The motion setting scales all of it and reduced motion removes it.
- Home (Free), Health, Usage, Proactive and Factory (Floor and Releases) share the same 24-column grid and half-height steps. `src/design/panel-layout.mjs` converts older placements and named layouts on read, including the space between widgets. The `columns` field prevents a second conversion. `LayoutHandles.tsx` supports dragging the grip, resizing from any corner and nudging with the arrow keys. Use Remove and Add to change what is visible. Save layout keeps the changes on this PC. Cancel or Escape discards the draft.
- `src/design/PanelLayout.tsx` keeps the default arrangement responsive until a panel is changed. Reset restores the default for the current tab. `LayoutsMenu.tsx` and `saved-layouts.mjs` keep up to twelve named arrangements per page. A named layout includes every tab of that page.
- Density (`src/design/density.mjs`): Compact, Cosy (the default), Standard and Spacious scale row height and padding. It is set in Appearance or in any table's column menu. The step is saved to the account (`appearance.density`) at once and every device follows it; this PC keeps a copy (`jarvis.windows.density.v1`) so the first page is drawn at the right size. An account that holds the older comfortable keeps this PC's finer step, and an account with no step yet takes this PC's.
- Home's Tasks and Notes widgets can leave out parts of a row (priority, list and due; changed, text and folder) from the widget's menu; the title always stays.
- Tables (`src/design/Columns.tsx`, `table-columns.mjs`): every table with a header row is wrapped in `<Columns id>`. The owner drags a header's right edge to resize, drags a header onto another to move the column, and picks the columns to show from the menu that appears at the right end of the header row; Reset columns undoes it. The choice is kept per table on this PC (`jarvis.windows.table-columns.v1`). `Columns` reads the table's own `<tr>` and cells, so rows are written inline (a row from a component makes the table show unchanged); a row with one cell across the table stays as it is.
- Health (`src/chat/DesktopHealth.tsx`, `src/health`): Overview, Training, Steps, Sleep, Nutrition and Body, with charts in `src/health/health-charts.tsx`. The training log is the server's: workouts with the muscle groups trained (`GET /health/workouts`, tapped as chips in Log workout, at least one of the twelve fixed groups, Cardio among them), max lifts with the server's Best mark (`daily.health.lifts`, written through `/health/max-lifts`) and the write-in exercise list (`GET /health/exercises`) that fills the exercise field and the repeat chips of Log lift. Workout types counts logged workouts per muscle group, and sessions per kind of activity together with Apple Health. Health reads no Gym log notes; the Gym notes panel only lists and opens them. A muscle group in Workout types is a button that shows that group alone in the Workout log (from Overview it opens Training first). In Sessions a lift's name opens the lift and the pencil opens a workout logged by hand. Log lift shows the eight exercises used most recently, with the rest behind Show all. Status colours say where a figure stands and are used on status marks only, never on a chart, whose colours name its series: green on target, amber close, red behind (`src/design/standing.mjs`). The marks are the bar under a figure, the dot before a figure's label, the change arrow where one direction is the better one, and a status chip. A day or a week that is still running is judged against what is due by now, not against its whole target, so a morning is not red; energy, carbohydrates and fat are limits to stay under and protein is a floor to reach. The same marks are on the Home activity tiles. A body reading that stands far from the readings around it is left out of every figure and chart by a general rule (`withoutOutliers` in `src/health/health-math.mjs`: more than 12% from the middle of up to three readings on each side within 60 days, 30% for body fat, the worst one first), and the panel's foot says how many were left out and on which days. Nothing is deleted.
- Usage and Service status (`src/chat/DesktopUsage.tsx`, `DesktopStatus.tsx`, `src/usage`): recorded cost per interval grouped by source, model, role, agent or project; one line per service check in groups (Core, Models, Vault, Connections) with a plain-words summary, and everything the chosen check reports beside the list.
- Settings and Appearance (`src/ui/DesktopSettings.tsx`, `AppearanceView.tsx`, `src/settings`): categories grouped as Jarvis, Models, Factory, Health and This PC at the left, the selected category at the right with a fixed footer for Save and Discard.

## Chat and full view

- Press Enter to send and Shift+Enter for a new line. During a turn, type to steer or use Stop.
- During a voice call, Home and the folded Mini bar show the call controls in place of the composer. Open voice returns to the call. End restores typing. Opening Chat beside Home keeps a single conversation and hides the duplicate controls.
- The shared composer matches iOS in both views: plus at the left, dictation and
  Voice at the right. Typing changes Voice to Send in the same slot; working shows Stop.
  Hover and focus animate the icons without adding background tiles.
- The composer's light (`src/chat/ComposerDock.tsx`, `src/chat/composer-lights.mjs`): two lights on its edge in the
  theme's accent and second accent. Idle they travel the whole edge; with the field in use they sit at the caret, each
  key sends ripples along the edge, and a new line sends them back to the left; while Jarvis works they lap the edge as
  one band that splits and rejoins. Where they overlap a pale tint of the accent covers the overlap, so the two colours
  never mix into a third. The trailing button is always an outlined ring: the accent for Voice (its bars move slowly)
  and Send, and the stop red, which is the same in every theme, for Stop. With motion off the lights rest.
- Status icons in the chat (`src/design/LiveIcon.tsx`) change in a loop of their own instead of fading in and out: a
  level meter for Replying and Speaking, an orbit for Thinking, rings for Listening, a growing arc for Connecting.
  The wrench that works while a tool runs is unchanged.
- The microphone button starts Windows dictation in the same input. Press it again
  to accept the partial transcript; Cancel keeps the original draft.
- Voice shows the orb above an expanded transcript view. Mute and end control the live microphone session.
- Minimize and expand sit at the ends of the main header. Collapsing while a
  reply is pending keeps thinking/working feedback and the reply visible near
  the resting orb as up to three individual rows, with yellow text on dark translucent glass. New replies shift older previews upward within the same space. Open chat returns
  to the same conversation; Stop and Dismiss act on that feedback directly.
- Expanding carries the active view and draft into the larger window. Its draggable
  Windows title bar has native minimize, maximize/restore, close and application
  menus. Full mode is resizable with normal z-order; Back to widget restores the
  dock and always-on-top behavior. Native Close exits Jarvis.
- Ctrl+K (or Ctrl+Shift+P) opens the command palette: go to a page, find a task or note by name, or start a note,
  task or browser tab. Ctrl+N starts a note, Ctrl+Shift+N a task and Ctrl+T an embedded browser tab.
  Alt+Left/Right navigate pages.
- Ctrl with + or - and Ctrl with the mouse wheel zoom the desktop window between 50% and 200%; Ctrl+0 returns to
  100%. The zoom is remembered on this PC (`electron/app-zoom.mjs`). The widget always shows at 100%.
- In the browser, minimize/close return to the widget and maximize fills the
  preview stage. Native Edit is disabled there; ordinary text shortcuts work.
  Drafts and messages are session-only. Dock placement, expanded size and display mode persist.

Motion honors the system's reduced-motion preference; the browser additionally
exposes review toggles. The native transparent margins are configured to pass
pointer input through to other apps. Windows desktop blur is not provided:
the dark glass fill preserves legibility over other windows.

## Browser pane

Each new tab focuses the address field. Unfinished addresses stay in the tab until navigation or Escape. Split panes stack when two columns would crowd the controls. The app remembers their sizes on this PC. Sharing shows permission. Opening, Reading and Interacting show actual browser operations in the relevant tab.

The panel next to Chat browses with Microsoft Edge WebView2, not with Electron, so sites such as Google accept a
sign-in. `browser-host/` is a small .NET program that Jarvis starts when the first tab opens and stops two minutes after
the last one closes. Each tab is a child window of the Jarvis window, placed over the pane in physical pixels (Electron's
scale, which includes the Windows text size, times the app zoom). Jarvis and the helper talk in JSON lines; the
messages are listed at the top of `browser-host/Program.cs`, and `electron/panel-browser.mjs` is the Jarvis side.

- Each signed-in account has its own browsing profile in the app data folder (`browser/<key>`): sign-ins, saved
  passwords and form entries stay between runs. Without an account the pane browses InPrivate and keeps nothing.
  Signing out deletes the account's browsing data; closing Jarvis keeps it. Sign-ins made in the earlier Electron
  browser are not carried over, so each site needs one new sign-in. That old data stays in `Partitions/` of the
  app data folder until it is deleted by hand.
- Only http and https addresses open. A new window that a click asks for, such as a sign-in popup, opens as a tab and
  stays connected to the page that opened it (`window.opener`), so the sign-in can finish; popups without a click are
  blocked. Permission requests, downloads, screen capture and links that open other apps are refused.
- If the helper stops, its tabs say so and the next address starts it again; after three crashes within a minute it
  waits a minute. If the .NET 10 Desktop Runtime or the WebView2 Runtime is missing, the tab says which to install.
- Browser commands from the server (`electron/browser-reasons.mjs`, `panel-browser.mjs`): the commands of one tab run one at a time in the order they came, so a read waits for the load before it; a newer `open` takes the tab from one still loading. `open` with `create` is refused at once in the widget and at the tab limit, and clears an earlier load error. Every command gets a receipt, an expired or cancelled one too; a failure carries a fixed reason code in `result.reason` (such as `sharing_ended`, `widget_mode`, `superseded`, `expired`, `confirmation_required`, `covered`, `blocked`), never a page's own words.
- Jarvis reads a shared tab through the WebView2 DevTools protocol, in an isolated script world the page cannot see. While a tab is shared, the page has a thin frame in the primary colour and the share button reads "Sharing" with a stop mark.
- What Jarvis may do in the pane (`electron/panel-reading.mjs`, `browser-input.mjs`; the owner's decision of 2026-12-10). In any tab: read the page, scroll, wait and follow a link by its address. Only in a tab the owner shared: click a control (buttons, checkboxes, radio buttons, tabs, menu items, text fields and other elements a page made clickable), type into a text field (the text replaces what the field holds), choose in a list, press keys (Enter, Tab, Escape, Space, Backspace, Delete, Home, End, Page Up and Down, the arrows, each also with Shift; one printable character as a page's own shortcut; Ctrl+A and Ctrl+Enter) and type at the focus. The click, the text and the keys are real input: the browser helper sends them as the page's own mouse, text and key events (`input` in `browser-host/Program.cs`), so sites that ignore scripted changes work. The limits hold in a shared tab too: a form with a password field or payment card fields is never listed, clicked or typed into; keys and text are refused while the focus is in such a field or inside a frame; a value that looks like a code of 4 to 8 digits or a card number is never typed; a control or key that cannot be taken back (send, delete, pay, post and the like, in English and in Danish such as slet, betal, køb, bestil; the Delete key, Ctrl+Enter) is refused with `confirmation_required` until the command carries `confirmed: true`; a control with something on top of it (a cookie banner, a dialog) is refused with `covered`. Browser and Windows shortcuts (Alt, the Windows key, the clipboard, F keys) are not offered. Enter and Space press things, so the focus is looked at before every key of a sequence and what the key would press is judged as a click on it would be: a focused button, link or other control by its own words and those of its form or dialog; Enter in a one-line field by its form's submit button, and it passes freely only in a search (outside a search, a field with no form or a form whose button has no name is taken as a send); Enter in a text area or an editor is taken as a send, while Shift+Enter there is a new line; with nothing focused, Enter is held back when an open dialog has such words. A click on a text field only puts the cursor there and is never held back. When a later key of a sequence may not be pressed, the sequence stops and the receipt says `failed`, because part of it was done.

## Boundaries and checks

The main process handles window placement, pointer hit testing, caption actions
and native menus. The sandboxed renderer has a small context-isolated preload bridge;
main owns authenticated network calls and grants time-limited microphone and camera access.
Tabs shrink to fit the panel and keep the selected tab's close button visible. They use the site icon supplied by Edge when available. Use the arrow keys, Home and End on the tab strip or middle-click to close a tab. Browser progress stays out of the results and tab strip. Chat shows the tool outcome.
Browser tasks use the originating Windows tab. Any tab supports reading, following links and scrolling
through the server Decision provider; an explicitly shared tab also supports clicking, typing and keys.
Native dock placement is remembered in the app's local settings, with primary-monitor fallback if its previous monitor is missing. The display-mode preference is saved in renderer
local storage; unavailable storage leaves the choice active for this session
and shows a notice in the mode menu.

```powershell
npm test
npm run build
```

The Electron scripts in `scripts/` need a preview, a build or the backend source. The [parity inventory](desktop-parity.md#checks) lists each one with its setup.

The orb is the filament orb of the Jarvis design system; see [the orb](src/orb/README.md). Geometry tests include
negative monitor coordinates and narrow work areas; physical multi-monitor and
mixed-DPI drag behavior still require hands-on acceptance.

The resting rim and attachment form one continuous surface. The translucent row
matches the orb rim's full height and places it in the center, with two options
on each side. The orb slides inward while the row springs outward, then the
attachment retracts to leave a closed floating frame. Collapsing restores the attachment. Surface
alpha lets the desktop show through; a local readability layer supports the
opaque labels and icons. Solid glass removes transparency.
Corner clearance keeps the taper inside the monitor work area. See
[motion rationale](design/motion.md) for sources and tuning.

In Chat, choose **+ → Share window or screen**, select the source and press
**Preview**. Alternatively choose **Live camera**. The preview stays local
until Send samples one frame for the current turn. **Stop sharing** releases
the stream. Windows can display its capture indicator during a preview.
Use renderer screenshots and simulated devices for automated checks.

The attachment retracts once the row expands, leaving a closed floating frame. Thin orange border fronts travel from both sides of the orb and meet opposite the header (at the top for bottom docking), then fade completely. Opening or changing views replays this finite cue; reduced motion draws the fronts at once instead of travelling. The selected option uses label weight without a filled tile. Collapsing in Orb only mode restores the resting attachment; Mini bar retains its floating header at the dock.

Resize an expanded view by dragging its free edges or corners. The docked side stays anchored; top/bottom docks grow symmetrically around the orb. A focused resize edge also accepts arrow keys (Shift for larger steps), and Escape cancels a pointer resize. The app remembers the expanded size locally, retaining drafts and conversation when resized or collapsed. Resting Orb/Mini sizes are unchanged.

Collapsed replies fade away after five seconds once work finishes. Hover or keyboard focus pauses that countdown. Open Chat whenever you want the full conversation; hiding a preview never deletes a message.
