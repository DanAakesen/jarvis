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

Use `src/ui/Controls.tsx` for buttons, icon actions, pills, rows, dropdowns and search docks.
The `--control-*` tokens and variant styles live in `src/ui/controls.css` and
apply across all three views. View styles handle layout and specialized motion.

## Home and the design system

Every page of the desktop window is built from the Jarvis design system. They share these parts:

- `src/design/tokens.css` holds the colour, spacing, radius and type tokens for the four accent themes in light and dark. `src/design/components.css` holds the components (panel, button, segmented control, chip, table, KPI tile, timeline, menu, composer dock and more).
- Everything is scoped to the `.jv` class, because some token names (`--page`, `--surface`, `--focus`) also exist in the older stylesheets with other values. A page opts in by putting `jv` on its root element; pages without it are unchanged.
- The page follows Appearance: light or dark, the gradient, frost and glass sliders, card glow, background motion, reduced motion and solid glass. The accent picks the nearest of the four design themes (`src/design/theme.mjs`).
- Geist and Geist Mono are bundled with `@fontsource-variable`, because the content security policy allows no remote fonts.
- `src/design/Widget.tsx`, `Menu.tsx` and `charts.tsx` are the React parts: the widget frame with its loading, empty and error states, the popup menu, and the small charts.
- The Home layout is stored on this PC under `jarvis.windows.home.v1`. `src/home/home-layout.mjs` repairs whatever it reads.
- `src/design/shell.css` is the window frame every desktop page sits in: the title bar, the icon rail (`src/chat/DesktopNavigation.tsx`), the page backdrop with its dot grid, the slim page header and the command palette (`src/chat/DesktopCommands.tsx`). The rail shows icons only, with the page name as a tooltip, and marks the current page with a filled background. Only these frame parts carry `jv`; a page that is not rebuilt yet holds no `jv` element, so its own styles are unchanged.
- `src/design/chat.css` styles the desktop Chat: a thread at most 720px wide with day and session dividers, user messages as bubbles and replies as plain text, a Tool activity line that opens into the steps, and the same floating composer as Home. The page header holds the conversation search (`src/chat/ChatSearch.tsx`): a hit that is loaded scrolls into view, an older one opens in place. The side panel next to Chat shows its tabs in one row.
- `src/design/search.css` and `src/search` are the Search page: the vault as one graph of notes and open tasks, grouped by top folder, with the search field over it. A query lights the matches, moves the view to them and lists them at the left; the selected one is previewed at the right, where a task can be completed and a note or task edited in place. List shows the same results without the graph. `src/search/brain-layout.mjs` computes the positions once per vault snapshot, so the picture is the same every time; `BrainCanvas.tsx` draws it on a canvas and honours reduced motion and the background-motion setting.
- Every page has the same frame: a root `<div class="jv jv-page jv-<name>-page">` whose first child is its own `jv-pagehead` header. The shell draws no page heading; it lays its actions (sync state, Activity) over the right end of that header. Each page has one stylesheet in `src/design` (`library.css`, `calendar.css`, `factory.css`, `health.css`, `usage.css`, `status.css`, `settings.css`).
- Notes and Tasks (`src/library/NotesDesktop.tsx`, `TasksDesktop.tsx`): Notes has three columns (folders, the notes in the folder, the open note) that opens for writing with a formatting toolbar (headings, bold, lists, tasks, quote, code, table, links) and an Edit / Read switch; Tasks has a strip of Overdue and the seven days from today that filters the list, and the selected task opens beside it. The widget keeps the compact views in `LibraryView.tsx`.
- Navigation: the button left of Back in the title bar switches the left navigation between icons and icons with names; the choice is remembered (`jarvis.windows.nav.wide`).
- Window memory (`src/ui/window-memory.ts`): Jarvis opens the way it was closed, as the widget or the full app, and maximized or not.
- Update button (`electron/update-check.mjs`, `src/chat/WindowTitleBar.tsx`): when `scripts/install-private.ps1` installs a newer build while Jarvis runs, the title bar of the full window shows Update within ten seconds; pressing it restarts Jarvis through the launcher into that build.
- Dropdowns and dates: every dropdown draws its own list (`src/design/components.css`), and a date opens the app's own month (`src/design/DateInput.tsx`); the built-in Windows pickers are not used, and a time is typed.
- Calendar (`src/chat/DesktopCalendar.tsx`, `src/calendar`): Day, Week, Month and Agenda, a zoom for the hour grid of Day and Week that is remembered, a drag over empty hours that opens a new event for that span, a drag on the top or bottom edge of an event that changes its start or end, a small month to jump around, the selected day at the right, and the event editor as a dialog over the calendar.
- Factory (`src/chat/DesktopFactory.tsx`, `src/factory`): Floor (each active task through the delivery steps), Board, Tasks and Releases.
- Health (`src/chat/DesktopHealth.tsx`, `src/health`): Overview, Training, Steps, Sleep, Nutrition and Body, with charts in `src/health/health-charts.tsx`.
- Usage and Service status (`src/chat/DesktopUsage.tsx`, `DesktopStatus.tsx`, `src/usage`): recorded cost per interval grouped by source, model, role, agent or project; one line per service check in groups (Core, Models, Vault, Connections) with a plain-words summary, and everything the chosen check reports beside the list.
- Settings and Appearance (`src/ui/DesktopSettings.tsx`, `AppearanceView.tsx`, `src/settings`): categories grouped as Jarvis, Models, Factory, Health and This PC at the left, the selected category at the right with a fixed footer for Save and Discard.

## Chat and full view

- Press Enter to send and Shift+Enter for a new line. During a turn, type to steer or use Stop.
- The shared composer matches iOS in both views: plus at the left, dictation and
  Voice at the right. Typing changes Voice to Send in the same slot; working shows Stop.
  Hover and focus animate the icons without adding background tiles.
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
- In the browser, minimize/close return to the widget and maximize fills the
  preview stage. Native Edit is disabled there; ordinary text shortcuts work.
  Drafts and messages are session-only. Dock placement, expanded size and display mode persist.

Motion honors the system's reduced-motion preference; the browser additionally
exposes review toggles. The native transparent margins are configured to pass
pointer input through to other apps. Windows desktop blur is not provided:
the dark glass fill preserves legibility over other windows.

## Boundaries and checks

The main process handles window placement, pointer hit testing, caption actions
and native menus. The sandboxed renderer has a small context-isolated preload bridge;
main owns authenticated network calls and grants time-limited microphone and camera access.
The separate browsing profile has no access to the Jarvis preload. Browser tasks
use the originating Windows tab. An explicitly shared tab supports reading, following
links and scrolling through the server Decision provider.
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
