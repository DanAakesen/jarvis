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

- In **Orb only** mode, click the resting orb to open Chat. Enter and Space
  activate a focused orb. Click again to close it. Crossing the edge or focusing
  the orb leaves it docked.
- Hover or keyboard-focus an option for its pencil, check or dot animation.
  The effect plays once and settles; reduced motion uses static feedback.
- Select Notes, Tasks or Chat to unfold its shell. Select the same option again
  to fold it. Switching sections retains the header and crossfades the body.
- Moving away, clicking elsewhere and switching apps leave the widget open.
  Escape closes More, then the shell, then the row
  in Orb only mode. Mini bar keeps the header visible.
- Drag the orb to snap to the nearest edge of the current monitor's work area.
  Moving it preserves its open view, conversation and unsent draft.
  The orb stays centered between Notes/Tasks and Chat/More on all four edges.
  Top/bottom rows spread to both sides after the orb moves forward. Bottom-docked panels open upward. Its thin border traces once and fades away.
- Right-click the native orb (or Shift+F10 while focused) for docking and Quit.
  Ctrl+Alt+J reveals the native widget when the shortcut is available. Alt+F4
  closes Jarvis. Tab and arrow keys navigate the header.
- **More (three dots) → Widget mode** offers **Orb only** and **Mini bar**.
  Mini bar keeps just the header visible and never opens Chat automatically.
  Click a view or the orb to open a shell; dismissing it returns to the bar.
  Both modes snap to all four edges, and Mini stays a bar during dragging.
  The selected mode is saved locally across launches. Arrow keys navigate the
  mode choices; Enter or Space selects one.

## Notes and Tasks

Use the separate + beside Search to create a record. Enter a title and select
Save (Ctrl+Enter also works). Click a note or task row to unfold its fields in
the list. Change existing entries inline and save changes with Ctrl+Enter or the save action. Collapse with the chevron. Folder, pin, date and completion
changes take their new positions in the list when the row closes. The task’s
source link opens its note. Work and Personal filters follow the source note.
Closing the panel, switching tabs and expanding the window preserve a draft.

Use `src/ui/Controls.tsx` for buttons, icon actions, pills, rows, dropdowns and search docks.
The `--control-*` tokens and variant styles live in `src/ui/controls.css` and
apply across all three views. View styles handle layout and specialized motion.

## Home and the design system

Home (`src/home`) is the first page built from the Jarvis design system. Later pages reuse the same parts:

- `src/design/tokens.css` holds the colour, spacing, radius and type tokens for the four accent themes in light and dark. `src/design/components.css` holds the components (panel, button, segmented control, chip, table, KPI tile, timeline, menu, composer dock and more).
- Everything is scoped to the `.jv` class, because some token names (`--page`, `--surface`, `--focus`) also exist in the older stylesheets with other values. A page opts in by putting `jv` on its root element; pages without it are unchanged.
- The page follows Appearance: light or dark, the gradient, frost and glass sliders, card glow, background motion, reduced motion and solid glass. The accent picks the nearest of the four design themes (`src/design/theme.mjs`).
- Geist and Geist Mono are bundled with `@fontsource-variable`, because the content security policy allows no remote fonts.
- `src/design/Widget.tsx`, `Menu.tsx` and `charts.tsx` are the React parts: the widget frame with its loading, empty and error states, the popup menu, and the small charts.
- The Home layout is stored on this PC under `jarvis.windows.home.v1`. `src/home/home-layout.mjs` repairs whatever it reads.

## Chat and full view

- Press Enter to send and Shift+Enter for a new line. During a turn, type to steer or use Stop.
- The shared composer matches iOS in both views: plus at the left, dictation and
  Voice at the right. Typing changes Voice to Send in the same slot; working shows Stop.
  Hover and focus animate the icons without adding background tiles.
- The microphone button starts Windows dictation in the same input. Press it again
  to accept the partial transcript; Cancel keeps the original draft.
- Voice moves the shared orb into an expanded transcript view. Mute and end control the live microphone session.
- Minimize and expand sit at the ends of the main header. Collapsing while a
  reply is pending keeps thinking/working feedback and the reply visible near
  the resting orb as up to three individual rows, with yellow text on dark translucent glass. New replies shift older previews upward within the same space. Open chat returns
  to the same conversation; Stop and Dismiss act on that feedback directly.
- Expanding carries the active view and draft into the larger window. Its draggable
  Windows title bar has native minimize, maximize/restore, close and application
  menus. Full mode is resizable with normal z-order; Back to widget restores the
  dock and always-on-top behavior. Native Close exits Jarvis.
- Ctrl+Shift+P opens quick actions. Ctrl+N starts a note, Ctrl+Shift+N a task,
  Ctrl+T an embedded browser tab and Ctrl+K a search. Alt+Left/Right navigate pages.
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
npm run check:orb
npm run build
```

The Electron scripts in `scripts/` need a preview, a build or the backend source. The [parity inventory](desktop-parity.md#checks) lists each one with its setup.

The orb uses unchanged copies of four existing web renderer modules, verified
by `check:orb`. See [orb provenance](src/orb/README.md). Geometry tests include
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
