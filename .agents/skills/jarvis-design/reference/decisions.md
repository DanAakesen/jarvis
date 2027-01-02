# Jarvis design system: handoff notes

Written 2026-12-07 for the session that will build this. This folder is working material and is **not committed** (repo rule: design handoffs stay out of Git).

## Where things are

| Thing | Location |
|---|---|
| Published design system (private to Dan) | https://claude.ai/artifact/8q1XabMXUUaJ4dwnzfX2R4 (slug `3f63ff1a-4f9b-48ea-bb26-d473e2bce287`) |
| Published files, as last sent | `design-system-build/project/` (README, `tokens.json`, `components/bundle.css`, one folder per component and screen) |
| Build sources | `design-system-build/source/` (`build.py`, `charts.js`, `parts/*.txt`, `viewer.html`, `shot.sh`, `val.sh`) |
| Brand book and rules | `project/README.md` |
| Home screen spec | `project/components/ScreenHomeDesktop/` |
| Widget spec | `project/components/Widget/` |

To rebuild: `python -I source/build.py --index` writes `source/project/`. To view locally: serve `source/` with `python -I -m http.server 8765 --bind 127.0.0.1` and open `viewer.html` (it reads `test/*.html`, which the build writes).

## Scope and order Dan agreed

1. Design system first, Windows desktop app in focus. Web app is out of scope.
2. Then each Windows screen, one at a time. Home is the one in progress.
3. iPhone and Apple Watch after the system is complete.
4. The orb (signature element) last. It is deliberately absent from the system now.

## Dan's original brief and interview (start of the work; added to this file on 2026-12-09 after an audit found it missing)

His first message: "Clean, minimalistic, very visual focus. As little text as possibbe, only where its needed. Lots advanced ui components. It should support the existing themes and apearance settings." About the app as it is: "Its really bad, i did not spend time on the UI, mostly the backend and API layer. And i dont want it to look like it does." So the current app is a source for functions and data, never for looks.

His answers in the interview (he picked from choices; the free text is quoted):
- Identity: start over.
- Visual focus: rich data graphics, icons and shapes, ambient motion and depth. Not imagery.
- Platforms: one identity, native feel on each.
- Appearance settings: "All of it, but in and easier way to adjust and to know what each toggle is and does. I love high flexibility in the style."
- Mood: deep and luminous. Density: balanced dashboard. Colour: the theme tints everything. Type: one custom typeface. Light mode: equal quality.
- **Motion: expressive.**
- Orb: a new signature element.
- First screens: Home, Health, Chat and Voice.

Later corrections narrowed some of these and win where they differ: "Colour: theme tints everything" became neutral surfaces with colour for data (the hard rules below); "deep and luminous" became small, refined, flat.

After the first version: "Components are good looking but not detailed or advanced enough. Im a tech guy, professional ... so maybe you can guesss the type of data detail and chart detail i want." This is the reason for the engineering-grade charts rule below.

## Dan's hard rules

- No purple or violet, no cyan. Anywhere.
- No large gradients. Gradients only in small places with a job (chart fade, primary button, small card glow).
- Small, refined, professional. The first version was rejected as "AI slop".
- Data-heavy screens. Show all the data Jarvis has, including data that is synced but not shown today (resting heart rate, HRV, VO2 max).
- Detailed, engineering-grade charts and tables: axes, units, gridlines, deltas, legends, freshness.
- He likes card glow and background motion. Keep both, small.
- **No one-sided colour borders** (added 2026-12-08). No coloured stripe on only the left, top, right or bottom edge of a card, row, tile, event or column. Show state with a full outline, a tinted fill, a dot or a labelled status instead. Removed on 2026-12-08 from: Board cards and column heads, selected rows (Factory floor, Tasks, Notes, Search results), calendar events (week, month, Home day list), Service status tiles, today's column mark. Still there and not yet ruled on by Dan: the 2px mark beside the active item in the left rail, and the underline under the active tab.
- His appearance defaults: gradient 85, glass 48, frost 60, corners 24, motion 110, density 90.

## Decided in the design system

- **Themes:** Orange (default), Red, Teal, Blue, plus Custom. Each is a primary and a secondary colour; everything else is derived. Each has dark and light. Blue replaces the old Violet. Values are in `tokens.json`.
- **Chart colours:** a validated set per theme (`data-1` to `data-6`), separate from status colours (`positive`, `caution`, `critical`).
- **Glass and Frost** apply to floating layers only: menus, command palette, tooltips, sticky table headers, the iPhone tab bar, the Home composer.
- **Card glow:** a corner light and a short top-edge line on panels; off, primary or secondary.
- **Background motion:** a faint drifting dot grid.
- **Type:** Geist and Geist Mono. **Icons:** Phosphor on Windows, SF Symbols on Apple (the previews use stand-ins).

## Home screen (Windows): what Dan asked for

All of this is drawn in `ScreenHomeDesktop`. Dan reviewed it from pictures on 2026-12-07 and approved the direction ("looks good and clean"). The preview is mostly static; the section "Behaviour the pictures do not show" lists what must be built.

1. **Chat composer on Home, bottom centre, floating, slightly see-through.** The page scrolls behind it. It must have focus when the app opens, so chat is reachable at once; typing anywhere on Home goes to it. It is one row: plus, the text field, dictation (microphone), and one trailing button. Plus opens the menu the app already has in `apps/windows/src/chat/ChatComposer.tsx`: Photos, Camera, Files, Share window or screen, Live camera. The trailing button is Voice while the field is empty, Send once there is text, Stop while a reply runs (the existing `slot` logic). Dan rejected quick-action chips (New task, New note, Log workout, Log meal): do not add them.
2. **Widget sections:** Activity, Calendar, Tasks, Notes, Factory, Usage. There is no separate Agenda widget (Dan removed the duplicate): the agenda is the Calendar's default view. Other widgets can be added: Energy budget, Sleep stages, Workouts and lifts, Body, Services, Releases.
3. **Editable titles.** A small pencil appears next to the title on hover; double-click also renames. Enter saves, Esc cancels.
4. **"Edit Home" mode.** One button turns on editing for the whole screen:
   - drag a widget by its grip to move it,
   - drag the corner to resize it,
   - remove it, or add one from the list,
   - choose a grid: 2, 3 or 4 equal columns, or Free (12 columns, a widget spans 3 to 12),
   - heights snap to rows; each widget shows its size as columns × rows,
   - **Save layout** keeps the change, **Cancel** drops it, **Reset** returns to the default.
5. **Chart type per widget.** The widget's options menu lists the chart types that fit its data (bars, stacked bars, line, area, numbers only, table). The choice is saved with the widget.

6. **Calendar widget has three views** with a toggle in its header. Agenda is the default: today's brief, the day timeline and the list of next events. Week is an hour grid (08 to 20) with horizontal hour lines, events placed by start time and length, and a line for now. Month is the month grid with a bar per day for how busy it is, plus the coming days. The chosen view is saved with the widget.
7. **Every widget has its own options menu (⋯) at the top right, always visible**, so chart type, rename, resize and remove are set per widget.

8. **Activity tiles show every target, with a progress bar toward each:**
   - Gym sessions this week against `gymTargetWeekly`, runs this week against `runTargetWeekly` (coach profile, `apps/backend/src/health/coach-store.ts`).
   - Steps today against `stepsTarget`, last night's sleep against `sleepTargetHours`.
   - Active: live total active kcal burned today, updating as health data syncs.
   - Budget: kcal left, with eaten of allowance. Allowance = resting burn target + active burned so far − daily deficit target (`apps/backend/src/health/nutrition/budget.ts`).
   - Deficit: the daily deficit target. The drawn "7-day avg" of the actual deficit is **not computed anywhere today**; it needs a new derived figure or must be dropped.
   - Resting HR with HRV.

## Behaviour the pictures do not show

Everything here was asked for or agreed by Dan but cannot be seen in a still picture.

**Composer**
- It has keyboard focus when the app opens. Reaching chat fast after opening the app is Dan's top priority for Home.
- Typing a plain character anywhere on Home (outside another field) moves focus to the composer and starts the message.
- The trailing button changes with state: Voice when the field is empty, Send as soon as there is text, Stop while a reply is running. This is the existing `slot` logic in `ChatComposer.tsx`; keep it.
- Plus toggles the menu and turns into a cross while it is open. Clicking outside or choosing an item closes it. The five actions behave as they do today.
- The composer stays in place while the page scrolls behind it. The page has bottom padding so the last widget can scroll clear of it.
- It is see-through: about 70% opaque at Glass 48, with the Frost blur behind it. It follows the Glass and Frost settings.
- The plus menu is kept almost solid on purpose so it stays readable over tables. Build note: a blurred menu nested inside a blurred composer does not blur in Chromium, so render the menu outside the composer if it should be glass.

**Widgets**
- At rest a widget shows only its title, its data and the options menu (⋯). The pencil and the move grip appear on hover and on keyboard focus.
- Rename: pencil, double-click on the title, or "Rename" in the menu. Enter saves, Esc cancels, an empty title falls back to the default name.
- The options menu is per widget: chart type, rename, resize and move, remove from Home.
- Changing the chart type redraws that widget at once and is remembered.
- The Calendar view toggle (Agenda, Week, Month) and the Activity period toggle (Day, Week, Month) are remembered per widget.
- Every widget keeps a freshness mark in its header (source and time; partial or stale data says so in words).
- Active kcal is live: it updates as health data syncs, without a manual refresh. The Budget tile follows it, because the allowance depends on active kcal burned.

**Edit Home**
- Nothing is saved until "Save layout". "Cancel" restores the layout from before editing. "Reset" restores the default layout and default titles.
- Switching between 2, 3 or 4 columns reflows the widgets into equal columns; Free keeps each widget's own width.
- Widgets snap to the grid while dragged and resized; the size badge (columns × rows) updates live.
- Removed widgets go to the "Add widget" list and keep their settings if added back.
- The composer stays usable in edit mode.

**What works in the preview today**
- Works: renaming a title, entering and leaving edit mode, the Calendar view toggle, Voice to Send on typing, opening the plus menu and the Activity options menu.
- Drawn only: dragging, resizing, grid switching, saving, adding and removing widgets, switching chart type, live data.

## Chat screen (Windows): first draft, approved by Dan on 2026-12-07 ("let's go with that")

Drawn in `ScreenChatDesktop`. It follows what the app has today (`apps/windows/src/chat/ChatView.tsx`, `ChatSidePanel.tsx`, `ToolActivity.tsx`, `InlineResults.tsx`, `ConversationSearch.tsx`).

- One continuous conversation, no conversation list. Sessions and days are dividers in the thread. "Earlier messages" loads older ones. The header search covers the whole conversation (filters: source, date).
- The composer is the Home composer, in the same place: bottom centre of the thread, floating, the thread scrolls behind it. While a reply runs the trailing button is Stop; typing during a reply turns it into Send, which steers the reply.
- A reply shows a collapsed "Tool activity" line (count, tools, outcome) that expands to the list; a running reply shows its tool lines live and a "Replying" mark.
- Result blocks (charts, tables, maps, generated results) are inline with source and completeness. "Open in panel" moves one to the context panel on the right.
- Context panel: tabs for opened results and browser tabs, new browser tab, close; resizable; when closed the thread centres in the window.
- No model, token, latency or cost on messages, because the data does not carry it.
- Voice mode and transcript are not drawn; they wait for the orb.

### Home to Chat animation (Dan asked for this)

If Dan starts a chat from Home, the page should animate nicely into the Chat page while the session starts. Drawn as three frames (`?dock=typed`, `?go=1` on Home, `?fresh=1` on Chat):

1. Dan types in the Home composer and sends.
2. The widgets and the page header fade and sink slightly (about 200 ms × motion setting). The composer does not move: it is the shared element between the two screens. The sent message leaves the composer as a bubble and rises to its place in the thread. The navigation rail moves its selection from Home to Chat.
3. The Chat page is in place: header "Chat · New session", the message at the top of the thread, and "Starting session" as the first live tool line until the reply begins. The context panel is closed on arrival, so the composer keeps its exact position and width.

Rules: the animation must never delay sending; the session starts at once and the animation runs in parallel. With Reduce Motion or motion set to 0 it is a plain crossfade. Going back to Home restores the scroll position.

## Voice mode in Chat and the new orb (Windows): version 2, drawn 2026-12-08; Dan: "Yes, right direction"

**Status:** Dan confirmed on 2026-12-08 that the new orb and this voice screen are the right direction. That is a go-ahead for the direction, not a sign-off on every detail; the guesses listed below are still guesses.

**Version 1 was rejected by Dan on 2026-12-08** (a voice bar in the composer's place, a placeholder orb, a "dock variant"). Do not build it. Its previews are deleted. What follows is version 2, drawn from what he then asked for.

Previews, generated by `source/gen_voice.py` from `source/orb.js` (the orb) and `source/voice.js` (the screen's behaviour); CSS group "Voice mode" in `parts/01-css.txt`:

| Preview | What it shows |
|---|---|
| `ScreenChatVoiceDesktop` | The voice screen, live. Without parameters it plays a short conversation in a loop |
| `ScreenChatVoiceStatesDesktop` | The orb held in each state, live |

Parameters on the voice screen: `?v=chat` starts in Chat (press the Voice button to see the move into voice), `?s=listening|thinking|acting|speaking|muted`, `?w=1|2` windows open, `?closed=1` (windows closed, listed under plus), `?cc=0`, `?plus=1`. The small "Review" row in the header forces a state; it is only for the review and is not part of the design. Pictures: `shots/ScreenChatVoice-*.png` and `shots/ScreenOrbStates-orange-dark.png`. **The pictures are stills; judge the orb in the live preview.**

### What Dan asked for (2026-12-08, his words in short)

1. The composer must not be on screen during voice. Pressing the Voice button transitions the screen into voice mode.
2. The voice screen is driven by the orb. It must be "very much alive", with transitions, animation and motion that change with the state: listening, thinking, speaking, acting.
3. Not the orb the app has today: "something amazing, that fits our design".
4. It should seem "conscious, alive", with **significant movement when speaking, less when acting, and more calm when listening and thinking**.
5. Transcription on screen, with a button to switch it off and on. That button is **CC**.
6. A mute button.
7. A plus button with the same things as the plus in Chat (snap a picture, share video and so on).
8. Jarvis can show windows (for example the weather as a chart). He can close a window and swipe sideways between several. **The windows have no window frame or border; they are seamless and transparent, part of the voice background.**
9. When the windows are closed, the plus button has an option to open them again: only the windows of this voice session, none from earlier.
10. **On the Windows desktop the windows go in the right pane**, and the transcription stays under the orb. Jarvis uses the right pane to show things.
11. **On iPhone** (how it works today and how it should stay): the window comes in front of the orb, with the captions under it if they are on; with captions off it takes about half the screen; swipe sideways between windows; same plus option to reopen. Not drawn yet; this is the brief for the iPhone voice screen.

### The screen

- **Into voice:** the thread fades and sinks, the composer shrinks toward its Voice button and fades, and the orb grows out of that button to the centre while it wakes. The controls and the caption line fade in. End (or Escape) plays it backwards. It must never delay the start of the session. With Reduce Motion it is a crossfade.
- **Layout:** the rail and a slim header stay ("Chat · Voice · started 09:41"). The orb is centred. Under it: a small state line ("Listening", "Thinking", "Acting · weather.forecast", "Speaking", "Microphone muted"), then the captions, then the controls. Nothing else.
- **Captions (CC):** who is talking, and the words as they are heard or spoken, at 20px with a caret; the two lines before are small and fade upward. Before anyone speaks: "Speak when you're ready." CC off removes the captions and the orb grows (440 to 540px).
- **Controls:** four round buttons, no bar: CC (lit when on), mute (caution colour when muted), plus, End. No text field.
- **Plus:** Photos, Camera, Files, Share window or screen, Live camera (the same list as `ChatComposer.tsx`). Below a hairline, only when windows from this voice session are closed: one row, "Windows", that expands to the closed windows; pressing one opens it again (Dan, 2026-12-08: "a windows row, that can be expanded"; an earlier drawing had one row per window).
- **Windows in the right pane:** when Jarvis shows something, the pane slides in from the right (540px) and the orb, the captions and the controls move left to stay centred in the space that is left. A window is content only: a title, a source line, figures, the chart or the rows. No card, no border, no title bar, no background of its own; it sits on the voice background. Under it: previous, dots, next, "2 of 2", and Close. Swipe sideways (touchpad or touch), the arrows or the arrow keys change window. Close closes the window in view; when the last one closes the pane leaves and the orb returns to the centre. A new window from Jarvis is added at the end and scrolled to.
- Two windows are drawn: "Copenhagen · this week" (figures, a high and low line, the days) and "Car service" (the changed event as rows).

### The orb (new design, not the app's lattice)

A body of about 1,500 fine particles inside a thin instrument dial. Drawn on a canvas; the reference is `source/orb.js` (about 90 lines, no library).

- **Colour comes from the theme, nothing is fixed:** particles in the ink colour; highlights, Jarvis's voice and the glow in the primary colour; caution for reconnecting; critical for error. No blue, no cyan, no purple. The only gradient is a small soft glow in the middle.
- **Alive at rest:** it breathes (about 2% in size, slowly), the surface drifts, and the turning speed wanders instead of being constant.
- **Point of attention:** a soft patch of warmer particles on the surface that turns toward what the orb attends to. It faces you when listening and speaking, looks up and away when thinking, faces forward when acting, looks down on an error. This is what makes it read as conscious. **Claude's idea, not asked for in these words.**
- **Every state is a shape, and changing state is a morph:** each particle travels from its place in one shape to its place in the next (about half a second), so there is never a cut.

| State | Shape and motion | Amount of motion | Dial |
|---|---|---|---|
| Waking (from the Voice button) | grows from a point, slight overshoot | – | fades in |
| Listening | sphere, almost no turning, attention faces you; your voice sends small ripples over the surface | calm | inner ticks follow your level, ink colour |
| Thinking | draws in slightly. Seven "sources" sit around the body and come into use a few at a time; fine threads of particles are pulled from each source in use into the centre, and thin lines join the sources in use. Reads as looking things up and connecting them | calm | one arc travels slowly round |
| Acting (a tool runs) | the same sphere as every other state (no rings). The surface is twelve patches; one fires every half second in a fixed order, lifts a little, lights up and sends a short burst of particles outward. Thinking pulls in, acting sends out | some | 36 segments light up in steps |
| Speaking | swells gently with the voice, broad smooth bands rise and fall, turns a little faster; primary colour | most, but soft | outer ticks follow Jarvis's level |
| Opening microphone, connecting | a loose, dim cloud that has not gathered yet; gathers into the sphere when the session is up | calm | one plain arc travels round |
| Reconnecting | the sphere loosens and dims | calm | caution colour, two arcs |
| Error | sags slightly, dims, stops | still | critical colour |

**Dan's corrections on 2026-12-08, all applied. They were said about the old particle orb but are rules for any orb, so they bind `orb2.js` too (how much each state moves, thinking as research, acting as things getting done, mute is not a state):**
- "Speaking is too aggressive": amplitudes roughly halved, slower waves, smooth bands in place of stepped ones, less turning.
- Thinking should look like thinking: "connect docs, researching, finding stuff, pulling info". Hence the sources and threads.
- Acting "stands out from the rest with those circles"; it should feel like "something is getting done, actions are made, things are happening". Hence the firing patches on the same body.
- **Muting is not an orb state.** Dan: "mute should not change it, it's muting my mic". The disc shape is gone. When muted the orb only stops reacting to the voice (`data-mic="off"`), the Mute button is lit and the state line says "Microphone muted".
- Dan saw the new thinking, acting and speaking motion, the mute change, and the starting, reconnecting, error and sharing screens on 2026-12-08: "This is all good". Approved.

- It follows the motion setting; with Reduce Motion it is a still picture of the state.
- Short light trails are left only where there is real movement (most when speaking).
- Sizes drawn: 440px on the voice screen, 540px with captions off, 236px on the states card. Below about 140px it uses fewer particles.

### Voice on iPhone (drawn 2026-12-08; approved by Dan later, see "State for the iOS build")

Previews `ScreenVoicePhone` and `ScreenVoicePhoneStates`; pictures `shots/ScreenVoicePhone-orange-dark.png` and `shots/ScreenVoicePhoneStates-orange-dark.png`; generator `source/gen_voice_phone.py` (run after `gen_voice.py`). Built from Dan's point 11 above. The phones are live: `source/voice.js` now runs one instance per `[data-vx]`, and `data-vparams` on the root fixes a phone's state.

- Same orb, same states, same four buttons as the desktop: CC, Mute, plus, End, at the bottom, 52 points. No composer and no tab bar during voice.
- **Window with captions on:** the window comes in front of the orb and covers its place; the orb stays behind it, dimmed to 16% and slightly blurred, still moving; state line and captions stay below.
- **Window with captions off:** the orb moves up and shrinks (320 to 216 points) and the window takes about half the screen, under the state line.
- Windows have no frame or border. Swipe sideways between them; dots show the position; "Close" closes the one in view.
- **Plus** is a sheet from the bottom: Photos, Camera, Files, Live camera, then one expandable "Windows" row (closed windows of this session only).
- Live camera is a window ("Stop camera", "Camera on" on the state line, a "Flip" button).
- Reconnecting and error as on the desktop; on error the captions are hidden so the message and the button fit.
- **Guesses:** the dimmed orb behind the window (Dan said "in front of the orb"; how much of the orb shows through is Claude's choice); orb on top and window below when captions are off; the plus items (taken from the desktop list minus "Share window or screen"; check against what the iPhone plus has today); hiding the tab bar; the sheet look; "Flip".
- **Not drawn:** the move from Chat into voice on the phone, the Dynamic Island or lock screen presence while voice runs, landscape, the Watch.

### iPhone app: navigation, Home, Chat (Dan's brief 2026-12-08; drawn the same day; approved by Dan later, see "State for the iOS build")

Preview `ScreenPhoneApp` (first phone is live), picture `shots/ScreenPhoneApp-orange-dark.png`, generator `source/gen_phone_app.py` (run after `gen_voice_phone.py`).

**Dan's words, in short:**
- "Don't focus on Watch now, just the iOS app."
- Navigation: redo it as "a new bottom drawer with no background, like GPT's new navigation, with home, chat, and a more that opens big titles for the other pages that can be dragged down to the nav bar". This replaces today's drawer from the right. It is not a tab bar.
- "For the home screen on iPhone, there is also the composer like on desktop, so it's easy to start a chat from there. Then if I type it should animate to the chat page, if I press voice it should animate to the voice page."
- Plus menu in voice (desktop and iPhone): "Show a windows row that can be expanded. Not all windows, as that list can grow too much; should be inside a one row 'windows' label."

**Drawn:**
- Bottom navigation: three icons without labels (Home, Chat, More), with no bar, card or border behind them; current page in ink, others faint; the page fades out behind them. **Dan, 2026-12-08, after seeing a text version: "Nav should be icons only".**
- More: the page blurs and the other pages are a wheel of titles in the lower part of the screen. The middle title is the biggest (30 points); titles above and below shrink to about half and fade; scrolling rolls it one title per step (scroll snap). Dan approved the wheel on 2026-12-08 ("yes this is good with the scrolling list") and asked that it start in the middle of the list. So it opens on Notes with titles above and below. Order: Status, Proactive, Calendar, Notes, Health, Software Factory, Usage, Banking (disabled, "Later"): the daily pages sit in the middle, Status, Usage and Banking at the ends (the exact order is a guess). A short note beside a title when there is news. Settings is not in the wheel: it is a small button at the top right of the sheet beside the grabber. Drag the top part down or tap More to close; tap a title to open the page.
  - Dan's corrections on 2026-12-08, in order: "Nav should be icons only"; "notes, health and calendar should be the first items in the list. Settings we should find a better way to show. Usage and status should be furthest away"; then: make the whole section a bit smaller, the middle items gradually bigger and top and bottom gradually smaller, "a rolling effect where the selected item is bigger".
  - **Pin a page to the bar (Dan, 2026-12-08: "holding an item should lift it up and add a border so it's clear it can be dragged to the nav bar").** Press and hold a title for about 0.4 s: it lifts out of the wheel as a full tile (icon and title) with a border and shadow; as it is dragged toward the bar it shrinks and the title closes up, and at the bar it is just the page's icon in a 44-point circle (Dan, same day: "full with border on long press, and the more you move towards the button it shrinks in size, and at the dock it turns into the icon"). Its place in the wheel dims, a dashed drop zone appears around the navigation icons and a line reads "Drop on the bar to pin it there". Dropped on the bar, the page's icon is added between Chat and More. Dropped elsewhere, it goes back. Guesses: at most two pinned pages and a third replaces the oldest; how to unpin (not drawn; proposal: hold the icon and drag it up into the wheel). This is what Dan meant in his first brief by titles "that can be dragged down to the nav bar"; the earlier reading (drag the sheet down to close) is kept as well.
  - Guesses: the Settings button and its place; which title is in the middle on opening; the scale range.
- Home: the first iPhone Home draft plus the composer floating above the navigation.
- Send from Home: Home content moves up and fades, the thread comes in from below, the composer does not move, navigation switches to Chat.
- Voice from Home or Chat: the composer shrinks away, the orb grows from the Voice button into the voice stage; navigation and composer hide. End returns to Chat.
- Voice plus menu: one "Windows" row with a count and a chevron; it expands to this session's windows (all of them, open or closed; choosing one shows it). Published for desktop and iPhone.
- The iPhone voice plus items now use today's labels: Attach file or photo, Camera, Share screen, Enable video.

**Guesses:** which three icons (house, speech bubble, three dots); the order of the big titles; the notes beside them; Settings as a smaller last title; that Tasks stays inside Notes as today; the contents of iPhone Home are still the first draft, not reviewed against Dan's Windows Home requirements.

**iPhone before the December 2026 redesign.** For current navigation, see the [iPhone screen map](../../../../ui.md#iphone). The old app used a right-side drawer with Proactive, Status, Usage, Banking (disabled, "Later"), Software Factory, Health, Notes, Calendar, Chat, Home, and a gear for Settings. Home (`JarvisTodayScreen.swift`): sync banner, "Up Next", Activity card, "Schedule" (Today / Later), "Pinned notes", composer whose plus offers Task, Note, Log workout, Log lift. Chat: one continuous conversation, bell "Needs you", composer plus with "Test a reply", "Share screen", "Enable video", "Attach file or photo", "Camera". Health is one scrolling page (Training, Steps, Sleep, Nutrition, Body trend) with "Log meal", "Scan meal", "Log lift", "Log workout" and "Sync Apple Health". Notes has segments Notes / Tasks / Graph. Calendar has Day / Week / Month. Settings has segments General / Models / Health / Account. Also: home-screen widgets, Live Activities (Factory task, voice session, car schedule), CarPlay, a Watch app. Voice can minimise to a mini bar (not drawn).

**Drawn 2026-12-08. SUPERSEDED: every page here was redrawn as its own card and approved later; do not build from this card (preview `ScreenPhonePages`, generator `source/gen_phone_pages.py`, run it last; picture `shots/ScreenPhonePages-orange-dark.png`):** Notes showing the Tasks view (segments Notes / Tasks / Graph, filter All / Work / Personal, groups Overdue, Today, Upcoming, round add button); Calendar Day (Day / Week / Month, week strip with event dots, agenda with calendar colour marks, tomorrow below, round add button); Health Overview with tabs as on Windows (Body first, Training last 7 days, Nutrition today, and Log meal / Scan meal / Log lift / Log workout). Health as tabs is Claude's choice: Dan was asked and did not answer. The round add button is a guess.

**Not drawn yet on iPhone:** the Notes and Graph views, Calendar Week and Month and the event editor, the other Health tabs, Software Factory, Proactive, Usage, Status, Settings, the composer's plus menu, the "Needs you" sheet, widgets and Live Activities. The Watch is on hold by Dan's decision.

### What voice is today (from the code; keep the functions)

- A mode inside Chat: `apps/windows/src/chat/ChatView.tsx` shows a voice view over the typing area. Hook `useDesktopVoice.ts`, transport `electron/voice-transport.mjs`.
- Starts from the composer's trailing button when the field is empty (also from the Home composer, which goes to Chat first). Ends with X, Escape, or when the server ends it. No hotkey, no wake word.
- State words today: "Opening microphone…", "Connecting to Jarvis…", "Listening", "Thinking", "Speaking", "Microphone muted", "Reconnecting…" (up to 8 tries, then "Voice could not reconnect."). Orb states in code: listening, thinking, speaking, tool, idle. **"Acting" is Dan's word for the tool state; today the words on screen stay "Thinking" while a tool runs.**
- Today's orb is the shared lattice (`apps/windows/src/orb/`, copied from `apps/web/src/`, with a README that says not to restyle it in the Windows screen). Its colours are fixed cyan, blue and amber (`jarvis-orb-appearance.ts`). **Dan does not want this orb.** Replacing it touches the shared web source and the iPhone orb (`JarvisCore`), so plan it as one change for all three.
- Sharing today: "Share window or screen" and "Live camera", one frame per spoken request, a "Sharing · title" line with "Stop sharing". Result links open workspace result windows.
- Turns are saved as messages with channel "voice"; the thread reloads when voice ends.
- Session limits (10 minutes of silence, 30 minutes in all) and vision limits exist in the backend; the app shows neither.
- Dictation (the microphone in the composer) is separate and is blocked during voice.

### Starting, reconnecting, error and sharing (drawn 2026-12-08, approved by Dan the same day)

Pictures: `shots/ScreenChatVoice-connecting.png`, `-reconnecting.png`, `-error.png`, `-muted.png`, `-pick.png`, `-share.png`, `-cam.png`. Preview parameters: `?s=opening|connecting|reconnecting|error|muted`, `?pick=1`, `?share=1`, `?cam=1`.

- **Opening and connecting:** state line "Opening microphone…" then "Connecting to Jarvis…" with the text shimmer; no captions yet; CC, Mute and plus are dimmed and do not react; End works. The "Connected" mark in the header is hidden until connected.
- **Reconnecting:** "Reconnecting… try 2 of 8" on the state line, a caution message under it ("The connection dropped. Jarvis is trying again." is Claude's wording), captions stay but dimmed.
- **Error:** state line "Voice stopped" (Claude's wording), the app's own error text in a critical message with a "Start voice again" button; End returns to typing.
- **Share window or screen** (plus menu) opens a chooser as a window in the right pane: windows and screens as thumbnails with app name and title. The thumbnails are empty boxes in the mock; the app has real ones.
- **Shared window and live camera** are windows in the pane like any other. They show the last frame Jarvis saw and when ("Last frame 09:43:08 · Jarvis saw it"), "one frame per spoken request" under the title, and "Change" for the shared window. When one is in view, Close reads "Stop sharing" or "Stop camera". The state line under the orb adds "Sharing Visual Studio Code" or "Camera on". These windows are not offered in "reopen from this session" after they are stopped.
- Guesses: the try counter, the two wordings above, hiding "Connected", and showing the camera's name.

### Guesses and proposals, not from Dan

- The whole orb design: particles, the dial, the point of attention, the shape for each state.
- The exact move from the Voice button into voice.
- "Acting · tool name" as the state line.
- Windows are content without any frame; the pager with dots and "2 of 2"; Close as a text button under the window.
- The pane is 540px and the orb moves left when it opens (rather than the pane covering part of the stage).
- Two earlier caption lines stay visible above the live line.
- No elapsed time and no session limit on screen (version 1 had them; left out to keep the screen to the orb).

### Not drawn

- What the thread looks like right after voice ends.
- The Watch voice screen. (The iPhone voice screen is drawn, see above.)
- The orb elsewhere: Home, the header, the widget, the app icon.
- All values are made up.

**Another session published version `1796722488-9a21` of the artifact between two of this session's publishes on 2026-12-08.** This session's voice files were applied on top of it (`1796724415-216a`). If that was the build session, check nothing of its work was lost; only the voice previews and `components/bundle.css` were written.

## Composer light and waiting text shimmer (Dan asked for both)

**Composer animation by state.** Dan wants the composer animated by state: subtle when inactive, a bit more when focused, using the border and motion from behind, and distinctive rather than the rotating glow border other apps have. Drawn as CSS in `bundle.css` (`.jv-dock`, `--jv-lx`, `--jv-la`):
- A small light in the primary colour passes behind the glass along the bottom edge. The border lights up where the light is nearest, and the top edge answers faintly on the opposite side.
- Inactive: dim (about 40% strength), drifting slowly from side to side (about 16 s each way).
- Focused: full strength, and the light sits under the text caret, moving as Dan types. This is the distinctive part.
- Reply running: the light sweeps left to right, about every 2.6 s.
- It follows the theme's primary colour and the motion setting. With Reduce Motion or motion 0 it stands still.
- Dan approved it from frozen frames ("composer is good"); he has not seen it in motion.

**Waiting text shimmer (text only).** The words of a running tool call, and any text that stands in place while waiting for an update ("Starting session", "Replying", "Attaching files…", "Loading context…", "Searching the conversation…"), carry a light in the primary colour that streams through the letters, left to right, about every 1.8 s (`.jv-wait`, and `.jv-tools .is-running span`). It stops the moment the real text or result arrives, and is plain muted text with Reduce Motion. **Dan rejected a light on the whole row or line: the effect is on the text only, never a background.** Dan approved the text-only version on 2026-12-07 ("yes exactly").

## Health screen (Windows): approved by Dan on 2026-12-07 ("This is great. Approved.")

Preview: `project/components/ScreenHealthDesktop/preview.html`. The page is generated by `source/gen_health.py` (run it, then `build.py --index`). Pictures: `shots/ScreenHealthDesktop-orange-dark.png`, `shots/ScreenHealthDesktop-teal-light.png`.

**What Dan said (his words, 2026-12-07):** nutrition is something he logs once in a while, so many periods have no nutrition data, which affects kcal. Gym, steps, active kcal and total kcal are always there. The iOS app gets everything from Apple Health. He logs session type and max lifts by hand. He does not want normal charts; he wants something more, "wow", impressive.

**Widget order as last drawn:** Training year (12 columns); Day (3), Session (9); Strength (6), Energy (6); Steps (3), Deficit (3), Sleep (6); Recovery (3), Body (5), Nutrition (4).

**Layout.** The Overview tab of Health, built from the same editable widgets as Home (rename, resize, move, add, remove, "Edit Health", save layout, chart type per widget). Tabs: Overview, Training, Steps, Sleep, Nutrition, Body. Only Overview is drawn. Period control: 7 days, 30 days, 90 days, Year; it drives the trend widgets (Energy, Steps, Recovery, Sleep, Body). Training year always shows 53 weeks. Header buttons: Log lift, Log workout.

**Dan's review, 2026-12-07 (this overrides anything below that disagrees):**
- He liked Strength ("the max lifts are pretty good"), Steps, Body, Nutrition and Energy.
- **Do not show session type** in the Training year. It is now one colour, stronger for more active energy. No per-type colours, legend or counts.
- **Sessions do not contain exercises.** He logs a lift only when he sets a new record. So the Session widget shows heart rate over the zones, time in zone and a tag for a record logged that day; no exercise blocks, sets or volume. He may log full sessions in the future, not now. Do not build anything that needs exercises per session.
- For a whole year he has only training sessions and what Apple Health holds. Do not design year views around anything else.
- Day, Session, Recovery and Sleep have not been commented on.

**Widgets, in order. STALE where it mentions session-type colours, legends, logged lifts, sets, reps or volume: Dan said "Don't show sessions type" and "The sessions don't have each exercise". Build from his review above and from the card, not from these lines.**
1. **Training year** (full width). One square per day, 53 weeks, Monday to Sunday down. Colour = logged session type (`sessionType`), strength of colour = active energy that day. Today has an outline. A strip under the grid shows each week against the weekly targets (`gymTargetWeekly` 4, `runTargetWeekly` 2): filled in the primary colour when both are met, otherwise a partial grey fill. Under it: sessions, gym a week, runs a week, weeks on target, current run, longest run, training time; then the legend with a count per session type. Hover or focus a day for the date, session type, minutes and active kcal. **Selecting a day drives the Day and Session widgets.**
2. **Day** (24-hour dial, midnight at the top). Outer bars: steps per hour. Wide ring: sleep, stage shown by strength. Thin ring: the workout, in its session-type colour. Inner line: heart rate through the day. Centre: total kcal. Below: steps, sleep, workout, heart-rate range, active energy. Stepper for previous and next day.
3. **Session** (heart rate per minute of one workout). Bands behind the line are heart-rate zones Z1 to Z5. Under the line, the logged lifts as blocks with weight, sets and reps, and a PR tag on a record. Dashed lines mark sets. Below: time in each zone, then duration, average, max, active kcal, sets, volume. Stepper for previous and next session.
4. **Strength**. Per lift: best logged set, estimated 1RM, the same as a multiple of body weight (bar with ticks at 1, 1.5 and 2), twelve months of progress, change over 90 days, date of last record.
5. **Energy**. Per day: resting plus active energy as a stacked bar (always present). Energy eaten is a short line across the bar **only on days with a nutrition log**. A row of dots under the bars shows logged (filled) and not logged (ring). Figures: burned average, active average, "Nutrition logged 9 of 30 days", deficit on logged days.
6. **Steps: week catch-up (Dan asked for this on 2026-12-07).** His words: show the steps for each day, but also sum up the target for the week, so that when he is off for a few days he can still see how far behind the week is and try to catch up. Drawn as: this week Monday to Sunday, one bar per day. The weekly target is 7 × `stepsTarget` (63,000). Days that are over are solid bars. Today and the days to come are dashed outlines at the height each of them needs for the week to be reached: needed a day = (weekly target − steps on finished days) ÷ days left, today included. So a slow day raises all remaining outlines above the daily target line. Figures above: this week so far of the weekly target, behind or ahead (finished days against the daily target × finished days), needed a day. Below: earlier weeks, each with seven small bars, the total and how far over or under 63,000 it ended. Picture of a Thursday after two slow days: `shots/health-steps.png` (right half; the preview shows it with `?wk=1`). Chart type `week` in `charts.js`. Open: whether the week starts Monday (assumed), and whether Dan wants the same weekly catch-up for kcal deficit (he said "deficit for the week" while talking about steps; not asked).
   **Deficit: the same week catch-up for kcal (Dan said yes on 2026-12-07).** Weekly target = 7 × `deficitRate` (300 a day, 2,100 a week). A day's deficit = burned (resting + active) − eaten, and exists **only on days with a nutrition log**. Finished days without a log show a small ring and "not logged"; they are left out of the sum and are never zero. Needed a day = (weekly target − deficit on logged finished days) ÷ days left, today included. Figures: this week of 2,100, needed a day, logged N of finished days. Earlier weeks list how many days were logged and the sum for those days. Picture of a Thursday with one unlogged day: `shots/health-weeks.png` (preview with `?wk=1`). Same chart type `week` with `def: 1`. Not decided: how a day where he ate more than he burned is drawn (a bar below zero is the natural answer; not drawn), and whether an unlogged finished day should count as a missed day for the catch-up figure (drawn as: it does not).
   **Recovery** (resting heart rate, heart-rate variability, VO2 max, each with its 30-day range), **Sleep** by stage against `sleepTargetHours`.
   **Body: weight, body fat and lean mass (Dan, 2026-12-07: body fat and lean muscle mass are important to him).** Three equal columns, each with the latest value, the change over 90 days and a 90-day line. Body fat change is in percentage points. Check that the iOS app syncs body fat percentage and lean body mass from Apple Health; if only body fat is synced, lean mass = weight × (1 − body fat) and must be labelled as calculated.
7. **Nutrition**. A 12-week grid of logged days, "24 of 84 days", last log date, and averages for energy, protein, carbs and fat. A status says "Not logging now" when there has been no log for some days (threshold not decided).

**Rules that are not visible in the picture:**
- A day without a nutrition log is empty. It is never shown or averaged as zero. Deficit, budget and macro averages cover logged days only, and every such figure says so.
- When nutrition is not being logged, the Nutrition widget stays but shrinks to the logged-days grid and the last log; it must not show an empty chart. Energy keeps working because resting and active energy are always there.
- Colours for session types are fixed per type, not by rank: chest data-1, back data-2, arms data-3, legs data-5, cardio the ink colour (white on dark, near black on light), other data-6. "Other" is not drawn in the sample.
- Heart rate is drawn in the primary colour in Day and Session.
- New chart types in `source/charts.js`: `year`, `dial`, `session`, `energy`. All sample data is generated; nothing is real.

**Needs a calculation or data the app does not have today (check before building):**
- Estimated 1RM = weight × (1 + reps ÷ 30) from the best logged set. Labelled as calculated.
- Multiple of body weight needs the latest body weight.
- Training volume = sum of weight × reps × sets.
- Weeks on target, current run, longest run: from workouts per week against the two weekly targets.
- Time in heart-rate zone and the zone limits (drawn as 50 to 100% of a max heart rate of 188; the real source of max heart rate is not decided).
- **Placing lifts on the heart-rate line needs a time per lift.** `Lift` has `performedAt` only. Either log a start time per lift, or detect sets from heart-rate peaks. If neither, show the lifts as a list beside the line instead. Dan has not been asked.
- Per-minute heart rate for a workout, hourly steps and sleep stages per night must be synced from Apple Health at that detail; confirm what the iOS app sends.
- "Personal record" detection per lift (highest estimated 1RM or highest weight; not decided).

## Health tabs: Training, Steps, Sleep, Nutrition, Body (Windows): drawn 2026-12-08, sent to Dan, NOT yet approved

Components `ScreenHealthTrainingDesktop`, `ScreenHealthStepsDesktop`, `ScreenHealthSleepDesktop`, `ScreenHealthNutritionDesktop`, `ScreenHealthBodyDesktop`. Generator `source/gen_health_tabs.py` (it imports the Overview widgets from `gen_health.py`). Pictures `shots/ScreenHealth<Tab>Desktop-orange-dark.png`, plus `ScreenHealthSleepDesktop-teal-light.png`.

Every tab keeps the Health header (Apple Health freshness, period 7 / 30 / 90 days / Year), the tab row, and the same widget frames as Overview. The rules from the Health section above still hold: no session types, no exercises inside a session, nutrition only on logged days and never as zero.

**Training** (header also has Log lift and Log workout)
- Training time: minutes per week for 26 weeks, gym and runs stacked; above it sessions this year, gym a week, runs a week, training time, weeks on target, current run.
- Weeks against target: one line per week with 4 dots for gym and 2 for runs, "On target" or "n short", and minutes.
- Sessions: table of every workout (date, gym or run, start, duration, average and max heart rate, active kcal, minutes in zone 4 to 5, record logged that day). Filter All / Gym / Run. The selected row drives the Session widget beside it (the same heart-rate-over-zones chart as Overview).
- Time in zone: minutes in Z1 to Z5 per week for 12 weeks, one colour in five strengths.
- Runs: pace of the last 20 runs; distance in 30 days, longest, average pace, average heart rate.
- Strength (same as Overview) and Records: every logged lift with set, estimated 1RM and gain.

**Steps**
- This week: the week catch-up from Overview, larger.
- Every day: steps per day for the period against the daily target; average, days on target, best day, days in a row, longest run.
- When you walk: weekday by hour grid of average steps; busiest hour, lunch walk, quietest day.
- Earlier weeks: ten weeks, each with seven small bars, the total and how far over or under 63,000.
- By month: daily average per month. Distance and floors: walking and running distance, flights climbed, walking pace.

**Sleep**
- Last night: stages as blocks on four lines (Awake, REM, Core, Deep) across the night; asleep, in bed, time to fall asleep, times woken; stepper for earlier nights.
- During the night: lowest and average heart rate, heart-rate variability, breathing rate, wrist temperature, blood oxygen, and one line comparing with the 30-day range.
- Every night: 30 nights by stage against the target (same as Overview).
- Bedtime and wake: one bar per night from bedtime to wake, target window behind; average bedtime, wake and how much it varies.
- By weekday: average sleep per weekday. Trend: 7-night average for 90 days; nights on target, sleep owed this week, deep and REM averages.

**Nutrition**
- Logged days: one square per day for 53 weeks; logged days, number of stretches, longest stretch, last log, days logged this week; "Not logging now" status.
- Days you logged: table of logged days only (eaten, burned, deficit, protein, carbs, fat).
- On the days you logged: energy and protein against targets, carbs, fat, share of energy by macro, protein per kg, average deficit, days within budget.
- Energy and Deficit: the Overview widgets.

**Body**
- Weight, Body fat, Lean mass: one chart each for the period, with value now, change, pace per week and a dashed goal line.
- What the weight is made of: lean mass and fat mass per month.
- Since the start of the period: change split into fat and lean mass, pace, time to goal at this pace.
- Measurements: every weigh-in (weight, body fat, lean mass, time, source).
- Strength for your weight: estimated 1RM divided by body weight per lift, with change over 90 days.

**Decided by Dan on 2026-12-08: weight and body-fat goals are wanted.** They are set in Settings and stored in the backend with the other health targets; the Health screens only read them. 82 kg and 15% are fine as the first values. The app has no such fields today, so they must be added to the settings model.

**Check against what the iOS app really syncs before building** (none of this was verified): run distance and pace; hourly steps; walking distance, flights and walking pace; sleep stages per night with bed and wake times; overnight heart rate, HRV, breathing rate, wrist temperature, blood oxygen; body fat and lean mass per weigh-in; the source of a measurement. Drop any figure that is not synced; do not show it empty.

**Calculated, not stored:** time in zone, weeks on target, runs of days, sleep owed (target × nights − slept, this week), bedtime variation, fat mass and lean mass, split of weight change, time to goal, strength ÷ body weight, protein per kg, days within budget.

**Guesses, not from Dan:** which widgets each tab has and their order; the sleep target window 23:00 to 06:30; the "compared with your 30-day range" sentence; "When you walk"; Runs as its own widget; that the tabs are editable like Overview.

## Factory screen (Windows): first draft, sent to Dan 2026-12-07, not yet approved

Preview: `project/components/ScreenFactoryDesktop/preview.html`, generated by `source/gen_factory.py`. Pictures: `shots/ScreenFactoryDesktop-orange-dark.png`, `shots/ScreenFactoryDesktop-teal-light.png`; motion clip `shots/factory-motion.gif`.

**What Dan said (2026-12-07):** a detailed active task section is the important part, with the steps he has now from start to merged, shown in a nice way. Not a normal kanban: think big, agent factory, software factory, many moving tasks. All data comes from GitHub and the factory in Foundry / hosted agents. He wants motion and a next-generation UI.

**Local agents and filters (Dan, 2026-12-07; he called the draft "very good"):**
- The floor must include **local agents** as well as the hosted ones. Local agents come from exactly four apps: **Claude, Codex, GitHub Copilot app, T3. No others.**
- Every task and every agent carries a **tag** saying where it runs: `Foundry` (filled tag, server icon) or one of `Claude`, `Codex`, `Copilot app`, `T3` (outlined tag, desktop icon, "this PC").
- **Filters** above the task rows: "Runs in" (All, Foundry, Claude, Codex, Copilot app, T3) and "Project" (All, then each project), each with a count. The project selector in the page header was removed in favour of this filter. Drawn as single-choice chips; whether several can be chosen at once is not decided.
- The Agents panel lists Foundry sessions first, then local sessions.
- Cost is shown for Foundry only; local agents are marked "not metered".
- **Decided by Dan (2026-12-07): local tasks show from the moment the agent starts**, not from the first push. So the Windows app must watch the local session stores of the four apps.
- **Where each app keeps its sessions on Dan's PC** (found by listing folder names on 2026-12-07; no session content was read, and the file formats are not verified). `%USERPROFILE%` is `C:\Users\<user>`:

  | App | Session store | Worktrees |
  |---|---|---|
  | Claude (Claude Code) | `%USERPROFILE%\.claude\projects\<folder-slug>\<session-id>.jsonl` (one folder per working directory, e.g. `C--Repo-Jarvis`); running sessions in `%USERPROFILE%\.claude\sessions\<pid>.json` | set per session |
  | Codex | `%USERPROFILE%\.codex\sessions\<yyyy>\<mm>\<dd>\rollout-<timestamp>-<id>.jsonl`; index `%USERPROFILE%\.codex\session_index.jsonl`; state in `state_5.sqlite` | `%USERPROFILE%\.codex\worktrees` |
  | GitHub Copilot app | `%USERPROFILE%\.copilot\session-state\<session-id>\`; `%USERPROFILE%\.copilot\session-store.db`; `open-sessions-state.json` | `C:\Repo\copilot-worktrees\<project>` on Dan's PC (a junction) |
  | T3 (T3 Code) | `%USERPROFILE%\.t3\userdata\` (SQLite files and `logs`; which file holds sessions is not verified); also `%APPDATA%\t3code-v2` | `%USERPROFILE%\.t3\worktrees\<project>` |

- **These locations must be settings, not hard-coded (Dan asked for this so it works on other PCs).** New section in Settings, "Local agents": one row per app (Claude, Codex, Copilot app, T3) with an on/off switch, the session folder, the worktree folder, a "Detect" button that fills in the default above for the current user, and a status line ("Found 3 sessions", "Folder not found"). Defaults use `%USERPROFILE%` and `%APPDATA%`, never a fixed user name. Stored per device, not synced, because paths differ per PC. Not drawn yet.
- **How a local session maps to a floor row (proposal, not confirmed):** a session's working directory gives the repository and branch (via the worktree's git data); the branch links it to the GitHub pull request once one exists; before that the row sits at "Coding". "Started" is the session file's creation, the activity text is the latest entry, and "last sign of life" is the file's last write time. Each app's file format needs its own small reader, and these formats can change with app updates, so a reader that fails must show "cannot read sessions" for that app and never break the floor. Issue number may be missing for a local task until a PR links one; then show the branch name instead of `#`.
- Reading these files is local only. Nothing from them should be sent to the backend beyond what the floor shows (title, branch, state, activity line), and **Dan decided on 2026-12-07 that local-agent rows stay on the PC for now: do not sync them to the backend.** He may revisit it.

**The Floor tab (new, first tab; Board, Tasks and Releases stay as tabs).**
- **Active tasks.** One row per task, one line per row through the real steps of `FactoryFlowStep`: Queued, Coding, PR open, Checks, Review, Merge queue, Merged. A step the task does not need (Review, Merge queue) has no stop on its line. Rows are sorted furthest along first, so the tokens form a diagonal. Station header shows the count per step. Left: issue number, title, agent, sandbox size, attempt. Right: the headline from `describePullRequest` or the worker state, and under it the activity or the wait.
- **Token colour says who has the ball:** primary colour = an agent is working; grey = waiting on GitHub (CI, merge queue, draft); caution = needs Dan (ready to merge); critical diamond = blocked (failed checks, needs attention); green = merged.
- **Selected task** (click a row): agent, running time, branch, tokens, cost, the live event stream (`events[]`), a steer field, Pause, Cancel. Other controls from today's task detail (resume, recover, retry, merge, rerun failed checks, view diff, reviews, failed check log, open PR) are not drawn yet and must stay available.
- **Agents:** the hosted agent sessions, one per running task, up to the project's `max_parallel_tasks` (drawn as 6). Each shows agent, sandbox size, `sessionStatus` (Starting, Active, Idle), the task, its activity, and seconds since the last heartbeat.
- **Shipped:** merged pull requests with deployment status (Deploying, Deployed, Deploy failed).
- **Top strip:** tasks on the line, agents running of the limit, needs you, merged today, cost today.

**Motion (Dan asked for it; all follows the motion setting, stops with Reduce Motion):**
- A short light runs along the finished part of every line, staggered per row (`jv-run`, about 3 s).
- The stretch after a working token flows as moving dashes (`jv-flow`).
- Tokens of working and needs-you tasks pulse with a ring (`jv-token`).
- The station header has a slow moving belt (`jv-belt`).
- Agent heartbeats ripple across ten ticks (`jv-beat`); still when idle or starting.
- Activity text uses the approved text shimmer (`.jv-wait`).
- Not drawn but intended: when a task changes step, its token slides to the new station and the row moves to its new place in the order.

**Where the data comes from:** steps, PR state, checks, review, merge queue, merge and deployment from GitHub. Agent, sandbox, session state, heartbeat, activity, attempts, tokens and cost from the Factory runtime.

**Does not exist today and needs adding (check before building):** count per step, "needs you" count, merged today and cost today are simple sums but no endpoint returns them. There are no per-step timestamps, so "18 min waiting" style figures need them (only `createdAt`, `startedAt`, `finishedAt` exist). Merge queue position, "x of y checks" and seconds since heartbeat must be confirmed as available to the client. Live agent capacity is only the configured limit; sandbox pool or quota usage is not available to the app. No throughput or cycle-time figures are shown because none exist.

## Factory Board, Tasks and Releases tabs (Windows): drawn 2026-12-07 evening, sent to Dan, NOT yet approved

Components `ScreenFactoryBoardDesktop`, `ScreenFactoryTasksDesktop`, `ScreenFactoryReleasesDesktop`. Generator `source/gen_factory_tabs.py`. They only use data the app has today (checked in `apps/windows/src/chat/DesktopFactory.tsx`, `factory-data.ts`, `apps/backend/src/factory/board.ts`, `apps/backend/src/database/release-view-store.ts`).

**Board**
- Same six columns and rules as today: Backlog, Needs you, In progress, In review, Ready, Done. The column comes from the GitHub issue: closed (last 14 days) = Done; linked non-draft PR = In review; worker label or draft PR = In progress; `needs-decision` label = Needs you; `deferred` label or blocked = Backlog; else Ready. No drag and drop, because GitHub decides.
- Card: issue number, where it runs (same tag as the Floor), title, activity line when an agent is working (`task.activity`, in the data today but not shown), PR with its checks, "Blocked by", labels.
- Edge colour on a card: primary = agent working, caution = needs Dan, critical = failing checks. Column top edge: caution for Needs you, primary for In progress, green for Done.
- New, not from Dan: project filter chips (same as the Floor); the activity line; the edge colours.

**Tasks**
- Dense table instead of today's two-line rows. Columns: issue, title, state, runs in, agent, activity, branch, attempt, pull request, checks, created. All exist on the task today.
- Filters: State (Ready, Running, Pause requested, Paused, Needs attention, Done, Cancelled) and Agent as today; "Runs in" and "Project" are new. Counts on the filter chips do not exist today and need an endpoint, or drop them.
- Newest first, 50 per page, Previous / Next, as today. A row opens the task detail.

**Releases**
- Today's four stacked sections side by side: Releases (timeline), Commits (line), Pull requests, Workflow runs.
- Release: version, short sha, status (building, deploying, released, failed), time. Open one to see deployments (environment, status, time) and workflow runs.
- Commits: dot = result of the run on that commit; the PR and the release built from it sit on the row (matched by sha, as today).
- No deploy, retry, rollback, release notes or duration exist, so none are drawn. Version numbers in the picture are made up.

## Usage screen (Windows): Azure focus, redrawn 2026-12-07 after Dan's note; sent to him, NOT yet approved

Component `ScreenUsageDesktop`, generator `source/gen_usage.py` (the earlier draft by source/agent/task is kept as `source/gen_usage_old.bak` and lives on as the "Tasks and agents" view). Pictures `shots/ScreenUsageDesktop-orange-dark.png`, `-teal-light.png`.

**Dan's note:** Usage is Azure focused, broken down in as much detail as possible. Get GitHub usage if possible; it is not in the app today.

**What is drawn** (window 1676 px tall, same editable widgets as Home):
- Header: view switch Azure / GitHub / Tasks and agents; currency; period. Freshness says how far the Azure bill goes ("billed through Sun 6 Dec"), because Azure cost data is up to a day late.
- Top strip: December so far, forecast for December against the budget (caution colour when over), last 30 days, Foundry models, everything else, Jarvis's own estimate and its gap to the bill, GitHub.
- **Where the Azure money went:** three-column flow, service → resource → meter. Band width = cost.
- **Budget and forecast:** running total for the month, forecast dashed to month end, last month dashed grey, the budget line, and budget / used / alert at / date the budget is reached.
- **Cost per day:** stacked by service; can regroup by resource or meter.
- **Bill against Jarvis's count:** per area, what Jarvis counted from its own logs against what Azure billed; then the costs Jarvis does not count at all (database, logs, registry, storage, vault).
- **Resources:** every resource in the resource group: type, 30-day cost, share, trend, change against the period before, forecast.
- **Foundry models:** per deployment: input, cached and output tokens (millions), calls, billed cost, Jarvis's count.
- **Meters:** top meters with quantity, unit price and cost.
- **GitHub:** Copilot premium requests (used of included, split coding agent / chat and review), Actions minutes (used of included, per runner type), storage. Shows "Not connected yet" until it has access.

**Where the data would come from (none of this is in the Usage page today):**
- Azure: the backend already calls the Cost Management query API for the monthly budget alert (`apps/backend/src/operations/budget-alert.ts`: budget amount, current spend, daily ActualCost for the resource group). The same API with `grouping` on ServiceName, ResourceId, MeterCategory / Meter gives the breakdowns, and the forecast API gives the forecast. It needs a new backend endpoint and caching (the API is rate limited and the data only changes a few times a day).
- Token counts per deployment: Azure Monitor metrics on the Foundry account, or Jarvis's own token log (already used for the estimate in `apps/backend/src/core/usage-pricing.ts`).
- GitHub: the billing usage REST API for the account (Actions minutes, storage, Copilot premium requests). It needs a token with billing read access; whether Dan's plan exposes it must be checked. Dan said "if possible".
- All numbers, resource names and unit prices in the picture are made up. Model names follow the pricing file.

**Guesses, not from Dan:** the choice and order of widgets; the "bill against Jarvis's count" idea; keeping the old view as a third tab; forecast and "reached on" date; change against the previous period.

## Settings screen (Windows): drawn overnight 2026-12-07, NOT yet seen or approved by Dan

Preview: `project/components/ScreenSettingsDesktop/preview.html`, generated by `source/gen_settings.py`. Picture: `shots/ScreenSettingsDesktop-orange-dark.png`.

- Keeps today's structure: category list on the left with "Find a setting", content on the right, drafted changes saved together ("N unsaved changes", Discard, Save changes), refresh button.
- **Claude's proposal, not asked:** the categories are grouped under headings: Jarvis (Instructions, Voice, Research, Memory, Proactive, Saved memories, Routines), Models (Models, Role models, Model deployments, Limits), Factory (Project defaults, Local agents), Health (Training targets, Nutrition targets, Chart goals), This PC (Windows, Appearance, Location, Account). A category with unsaved changes shows a count.
- **Local agents (new category, the one drawn):** one card per app: Claude, Codex, Copilot app, T3. Each has the source tag, a status line ("Found 2 running sessions · last change 5 s ago", "Folder not found", "Off"), a Detect button (fills in the default path for the current user), an on/off switch, a session folder and a worktree folder, each with Browse. A changed field has a caution border until saved. An app that is off is dimmed and its sessions are not shown on the Factory floor. A last card says Foundry needs no setup and links to Project defaults. Text on the page says the paths are stored for this PC only and nothing leaves the PC.
- Only this one category is drawn. The other categories keep today's fields and need restyling with the same pieces (field, toggle, select, slider). Appearance must also carry the design system's own controls (theme, mode, card glow, gradient, glass, frost, corners, motion, density, background motion) with Dan's defaults: gradient 85, glass 48, frost 60, corners 24, motion 110, density 90. Note the app today has a violet orb theme preset; Dan has banned purple, so ask before keeping it.

## Settings: all other categories (Windows): drawn 2026-12-08, sent to Dan, NOT yet approved

The line above ("Only this one category is drawn") is no longer true. Every category except Appearance is now drawn. Previews: `project/components/ScreenSettings<Key>Desktop/preview.html`, one per category, generated by `source/gen_settings2.py` (the CSS group "Settings categories" was added by `source/patch_settings_css.py`). Pictures: `shots/ScreenSettings<Key>Desktop-orange-dark.png`. Keys: Instructions, Voice, Research, Memory, Proactive, SavedMemories, Routines, Models, RoleModels, Deployments, Limits, ProjectDefaults, Training, Nutrition, Body, ChartGoals, Windows, Location, Account.

**All values in the pictures are made up** (model names, dates, memories, routines, feeds, devices, expiry dates). The fields, ranges and limits come from the code (`apps/windows/src/ui/DesktopSettings.tsx`, `settings-fields.ts`, `ProactiveSettings.tsx`, `HealthTargets.tsx`, `ChartGoals.tsx`, `SavedKnowledge.tsx`, `ModelDeployments.tsx`, `AccountAccess.tsx`, `WindowsSettings.tsx`); check each range against the code before building.

**The shared pieces**
- A page has a title, a tag that says where it is stored ("Synced" or "This PC only"), one line of plain text, then one or more lists. A list is one raised surface with a full 1px ring and rows split by hairlines. No coloured side stripes.
- A row has the label and a short help line on the left and one control on the right: switch, number field with its unit outside the field, text field, dropdown, segmented choice or slider with the value beside it. A long text is a "stack" row: label, help and character count above a text box.
- A changed field shows a small caution dot after its label. The footer shows "N unsaved changes", the names of the changed fields, Discard and the save button. With nothing changed the footer says "No unsaved changes" and both buttons are disabled.
- A conflict is a card above the lists: "Tool timeout changed elsewhere · Shared: 45 seconds · Yours: 30 seconds", with "Use shared" and "Keep mine". It has a full ring in the caution colour. Drawn on Limits. The footer says to resolve it first.

**How each category saves (from today's code, kept)**
- Shared draft, saved together with "Save changes": Instructions, Voice, Research, Memory, Models, Role models, Limits, Project defaults.
- Own draft and own button: Training targets and Nutrition targets ("Save targets"), Body goals ("Save goals"), Proactive (own form, saved with a revision number).
- Saved at once on this PC, no button: Windows, Chart goals, Local agents paths.
- Saved one item at a time: Saved memories, Routines.
- Requests, approved in Activity before anything happens in Azure: Model deployments.
- Read only: Location. Account has actions but nothing to save.

**What is on each page**
- Instructions: Jarvis Soul and About me (text, 3,000 characters each), Response length (Concise, Balanced, Detailed), Show work in Chat, the three Presence texts (When present, When away, On the move; 2,000 each), Daily brief instructions and Daily brief lines (1 to 6), then "History and undo" with the latest changes to Soul and About me and a Restore button on each older one. Restore is off while there are unsaved changes.
- Voice: one switch today (minimise windows when voice starts). Devices are under Windows.
- Research: depth, source limit, time limit.
- Memory: capture automatically, capture health and finance, search results (1 to 8), similarity threshold and graph similarity threshold (sliders, 0 to 1).
- Proactive: a status block (Active, next check, last digest, last outreach, About me reviewed, spend this month against the budget, turns today, "Recent checks", "Check now"), pause switch, Suggestions scope (Personal and work, Personal, Work), monthly budget (0 to 100 DKK), background turns per day (1 to 30), 13 source switches, 9 topic switches, news feeds (at most 10, one HTTPS address per line), brain instructions (16,000 characters, cannot be empty).
- Saved memories: search, paging ("1 – 50 of 212"), a list; the open memory has its text box, History, Read source message, Forget and Save changes.
- Routines: same list pattern; the open routine has a name field (80 characters), the steps as a numbered read-only list, Delete and Save changes.
- Models: chat model, reasoning effort (the choices depend on the model and reset when the model changes), decision provider, Codex model and effort, Copilot model.
- Role models: one row per role (Chat, Vision, Research, Image, Voice, Embedding, Codex, Copilot) with a model dropdown and a reasoning dropdown; roles without reasoning say "No reasoning setting".
- Model deployments: the list with name, model, version, SKU, capacity and what it can do, "Request removal" on each, and a "New deployment" form (model, version, SKU, capacity 1 to 100,000, "Request deployment").
- Limits: parallel tasks, check attempts, screen frames per day, daily vision budget, conversation summaries per day, tool timeout, long tool timeout, HTTP timeout.
- Project defaults: repository owner, templates repository, default branch, visibility, agent (Codex or Copilot), delivery (pull request or complete without deployment), parallel tasks per project.
- Training targets: gym sessions a week, run sessions a week, steps a day, and **Sleep hours a night (new here, see below)**.
- Nutrition targets: resting energy, daily deficit, protein.
- Body goals: **new**, see below.
- Chart goals: Sleep, Energy, Carbohydrates, Fat. This PC only, saved on leaving the field or Enter; Escape restores.
- Windows: reduce transparency, reduce motion, keep Jarvis in the system tray, microphone, speaker, camera (with "The saved device is not connected"), dictation language.
- Location: read only, what the iPhone last shared.
- Account: who is signed in and "Change account", one row per credential with state and expiry (Jarvis sign-in, GitHub, Google, Codex login with Renew when it expires soon, Health uploads), "Sign out of this device", and "Sign out everywhere" as a danger action that asks once.

**New things the backend must get (Dan decided on 2026-12-08)**
- **Body goals: goal weight (kg) and goal body fat (%).** Dan: "those should be set in settings in the backend, this will just consume it. both goals are fine for now." Neither exists anywhere today. Add both to the backend settings beside the health targets (`apps/backend/src/health/training/targets.ts` and `nutrition/targets.ts` are the models to copy). Empty means no goal. The Health Body tab only reads them, draws them as goal lines and works out the distance. The page also shows, read only, weight now, body fat now and "at the pace of the last 90 days: about 13 weeks"; that pace line is **Claude's guess**, not asked for.
- **Sleep target in Training targets is Claude's proposal.** Today the sleep target lives only in the coach profile (`apps/backend/src/health/coach-store.ts`, `sleepTargetHours`) and can only be changed by telling Jarvis. The coach profile also repeats the gym, run and step targets (`gymTargetWeekly`, `runTargetWeekly`, `stepsTarget`). Recommend one source of truth: the targets in Settings, with the coach reading them. Not decided by Dan.

**Guesses and proposals, not from Dan**
- The grouping of categories under Jarvis, Models, Factory, Health and This PC (today the list is flat, in another order).
- Moving the Proactive status into a block at the top; the counts in the section headings ("Sources · 12 of 13 on").
- Showing "Where you are" on Body goals.
- Putting the character count on the right above each text box.
- The "New" tag on Body goals is only for the review and should not ship.

**Not drawn**
- **Appearance.** It is a separate destination today (`AppearanceView.tsx`) and it has a Violet preset and a cyan default for the secondary colour (#52DCFA). Both are colours Dan has banned. It must be redrawn with the design system's own controls (see the Local agents section above) and the presets are Orange, Red, Teal and Blue plus Custom. In Custom any colour is allowed (Dan, 2026-12-09: "all colours"). Appearance must also meet his interview answer: easier to adjust, and each control says what it does.
- Three synced settings have no control in the Windows app today and none here: `aboutMe.interview`, `xWatchlist`, and (now drawn under Memory) `memory.captureHealthAndFinance`. Check whether the first two need a place.
- Empty, loading, error and offline states for each page; the confirm dialogs for Forget, Delete, Sign out everywhere and Request removal; the open state of the dropdowns.

## Tasks and Notes screens (Windows): drawn overnight 2026-12-07, NOT yet seen or approved by Dan

Previews: `ScreenTasksDesktop`, `ScreenNotesDesktop`, generated by `source/gen_tasks_notes.py`. Pictures in `shots/`. Dan gave no instructions; this is Claude's proposal built on what the app has today.

**Tasks**
- Keeps today's groups (Pinned, Overdue, Today, Upcoming, No date, Completed), scope filter (All, Work, Personal), sort (Due, Priority), search and New task.
- New: a strip across the top with one tile for Overdue and one per day of the week, each with the count of open tasks; today is underlined. Selecting a tile filters the list. Counts come from due dates, nothing new is stored.
- Row: priority bar, tick box, title, pin, the source note, scope, due (with a bell when a reminder is set; red when late).
- The selected task opens beside the list instead of replacing it, with today's fields: title, Pin, Complete, Delete, scope, source note with "Open source note", due date, time, priority, reminder, task notes, Discard changes, Save changes. The reminder control is only available for high priority with a date and time (today's rule; not shown as text).
- New, a guess: the add field at the bottom accepts a sentence ("call the bank tomorrow 10:00, high") and fills in date, time and priority. Needs parsing that does not exist today. If dropped, it is a plain title field.
- Not present today and not drawn: subtasks, tags, repeats, projects, drag and drop. Manual "Pinned order" with up and down buttons is not drawn; it must stay reachable.

**Notes**
- Three columns: folders (Unsaved changes, Pinned, then the vault tree), the notes in the selected folder (sort: Updated, Title, Manual), and the open note.
- The note opens in a reading view of its markdown with a Read / Markdown switch for editing the raw text. Today there is only the markdown editor, so the reading view is new. Wiki-links open notes.
- New, a guess: task lines inside a note show as tick boxes with their due date and can be ticked in place. The link between tasks and notes exists (`noteId`); ticking from the note view is new.
- Footer: Properties (frontmatter), word count, edited time, open task count, Discard, Save. Header: path, unsaved state, Unpin, Move (the Folder select), Delete.
- Word counts and "open tasks" per note in the list are derived and not stored today.
- Not drawn: the conflict card ("Keep my edits as a new note"), gym note fields, folder and pinned ordering controls, search results state. All must stay.

## Calendar screens (Windows): full calendar, redrawn 2026-12-07 after Dan's note; sent to him, NOT yet approved

Components `ScreenCalendarDesktop` (week) and `ScreenCalendarMonthDesktop` (month). Generator `source/gen_calendar.py`. Pictures `shots/ScreenCalendarDesktop-*.png`, `shots/ScreenCalendarMonthDesktop-*.png`.

**Dan's note:** the calendar must be a full, fully working calendar. It will replace his Gmail (Google) calendar.

**What is drawn**
- Header: previous / next, the range, Today, views **Day, Week, Month, Agenda**, search, + Task, + Event.
- Left: a field to add an event by writing it ("Lunch with Jonas Friday 12:00"), a small month to jump around, and the list of **calendars** with a coloured tick each (Personal, Work, Family (shared), Training, Tasks, Birthdays, Holidays in Denmark) and the Google sync state.
- **Week:** hour grid 07 to 21, scrolls for the rest. Events take their calendar's colour. Overlapping events share the column side by side. Past events are dimmed, the selected one is outlined, an invitation not yet answered is dashed and not filled. Red now-line with the time. Row on top for all-day and multi-day events, tasks due and birthdays.
- **Create by dragging** on the grid: a dashed block appears and a small box asks for title, calendar, reminder, repeat, with Guests, Location, More options and Save.
- **Right: the selected event:** calendar, title, "now, ends in 49 min", date and time (no time zone, dropped 2026-12-09), repeat rule, place, reminder, Join meeting button, guests with their answers, notes, linked Jarvis note and task, and Going? Yes / Maybe / No. Under it: invitations waiting for an answer, with a warning when one overlaps.
- **Month:** five or six weeks with week numbers. Each day lists events (colour dot, time, title) and "n more"; multi-day events run as one bar; birthdays and public holidays are grey bars. The selected day opens on the right with events, tasks due and free time.
- Day, Agenda and the event editor were drawn on 2026-12-08, see the next section.

**Not drawn but needed for a real replacement:** drag to move and resize; ~~time zones~~ (Dan, 2026-12-09: "I do not need time zones"; leave them out on desktop too); working hours; notifications; settings for week start and default duration; offline changes.

**Data: today the app only reads events with title, start, end, all-day and location.** There are no separate calendars, guests, answers, repeats, reminders or meeting links, and the app cannot create or edit events. A real replacement needs two-way sync with Google Calendar (events, calendars list, attendees, recurrence, reminders, conference data, RSVP) or its own store.

**Guesses, not from Dan:** everything about layout; the calendars named; write-to-add; linking notes and tasks to an event; "leave at" travel hint; free-time line; colour per calendar (four hues from the data palette plus grey, no purple or cyan).

## Calendar: Dan's rules (2026-12-08) and the Day, Agenda and editor screens

Components `ScreenCalendarDesktop` (week), `ScreenCalendarMonthDesktop`, `ScreenCalendarDayDesktop`, `ScreenCalendarAgendaDesktop`, `ScreenCalendarEventDesktop`. Generators `source/gen_calendar.py` (week, month, shared parts) and `source/gen_calendar2.py` (day, agenda, editor). Pictures `shots/ScreenCalendar*Desktop-orange-dark.png` (retaken 2026-12-08; the `-teal-light` ones are older and still show work events). Sent to Dan, not yet approved.

**Dan's rules, 2026-12-08. These override the older Calendar section above wherever they differ.**
- **Google is the store, with two-way sync.**
- **Personal calendar only** was the rule on 2026-12-08. Changed 2026-12-09: he has several Google calendars and a shared iCloud calendar and wants them all (see the Calendars sheet and `ScreenPhoneCalendarAccounts`). Still true: His work calendar is in Outlook on another account and is not part of Jarvis. No Work calendar, no work events.
- **No meetings.** No Teams or Google Meet links, no "Join" button, no conferencing of any kind.
- **No guests and no "Find a time".** The editor has no guest list and no free/busy view.
- **Tasks are shown on the calendar but never written to Google** (it would create duplicates). They live in Jarvis only.
- **The event editor is a large dialog** over the calendar, not a page.

**What changed in the drawings because of this:** the Work calendar and all work events are gone from every view; the event panel has no guests, no answer buttons and no join button; the quick box has no Guests button; the editor lost Guests, Find a time, meeting links and visibility.

**Tasks on the grid:** a task with a time is drawn as an outlined line with a tick icon at that time (Week and Day). A task dragged onto the day gets a time and is drawn as an outlined block. The all-day row still shows "n tasks due". All of this is Jarvis data.

**Day:** one wide column; each event shows title, time and place; gaps of an hour or more are marked "Free"; the top line counts events, booked time and tasks due. Right: "Now" (current event, Open, Directions, booked, free, next), "Tasks due today", invitations.

**Agenda:** one list from today forward, grouped by day. Columns: time, colour and title, where, calendar. An invitation not yet answered is marked. The selected event opens on the right.

**Event editor (dialog, about 700 wide):** title; date, start, end, duration, all day; repeat rule (every n days/weeks/months/years, weekdays, ends never / on a date / after a number, next dates, removed dates); place; several reminders; calendar; show me as Busy or Free; ~~time zone~~ (dropped, see above); notes; linked Jarvis notes and tasks. Footer for a repeating event: change "Only this one / This and later ones / All of them", then Delete, Discard, Save. Header: count of changes not saved, Duplicate, Close.

**Invitations from other people stay (Dan, 2026-12-08: yes).** A friend's invitation through Google appears dashed, with Yes / Maybe / No, and in the Invitations panel.

**For the build, from the Google Calendar API:** events with recurrence (RRULE and exceptions), reminders (overrides), transparency (busy/free), the calendar list with colours, his own response to an invitation; sync tokens or push channels for two-way sync; offline changes queued and replayed. Not needed: attendees editing, conference data, free/busy.

**Guesses, not from Dan:** everything about layout; the "Free" markers; the "Now" panel and Directions; the Agenda columns; linking Jarvis notes and tasks to an event (where that link is stored is open: Google's extended properties or Jarvis's own store); the calendars named (Personal, Family, Training, Tasks, Birthdays, Holidays in Denmark).

## Dan's notes on the overnight screens (2026-12-07, late evening)

These override what the overnight drafts show.

- **Usage:** Azure is the focus. Break Azure cost down in as much detail as possible. Add GitHub usage if it can be fetched; it is not in the app today.
- **Calendar:** a full, fully working calendar. It will replace his Gmail (Google) calendar, so it needs everything a real calendar has, not only a week picture.
- **Search:** search and the Obsidian graph are one thing: his "second brain". It needs very good graphics and motion. When he searches, the graph animates, finds the matching nodes and brings them forward with good transitions. The graph shows both **notes and tasks** from the vault.

## Search and Service status screens (Windows): drawn overnight 2026-12-07, NOT yet seen or approved by Dan

Components `ScreenSearchDesktop` and `ScreenStatusDesktop`. Generator: `source/gen_search_status.py`.

**Search: the second brain** (version 2, redrawn 2026-12-08). **SUPERSEDED on 2026-12-09 by the Graph sphere (`ScreenGraphDesktop`, `source/graph2.js`), which Dan approved. Do not build this flat graph. In the sphere the matches travel to the front; the view does not fly to them.** Generator `source/gen_search.py` (version 1 kept as `source/gen_search_v1.bak`). Pictures `shots/search-v2-idle.png`, `shots/search-v2-found-dark.png`, `shots/search-v2-found-light.png`. `shots/search-motion.gif` shows version 1 and is out of date.

Dan's decisions on 2026-12-08: the view **flies to the matches** where they sit (no gathering in the middle); **conversation results are not in the graph**; the graph "looks good" but should look **more advanced, with more layers**.

- Search and the vault graph are one screen. The graph fills the page. Notes are circles, tasks are squares, lines are the links in the vault; a task is linked to the note it lives in. Size of a note grows with its number of links.
- **The graph is drawn in eight layers, back to front:**
  1. Deep field: small faint dots and lines that drift and move less than the graph when the view flies (depth). Decoration only, it is not data.
  2. Folders as regions: a dashed outline with a very light tint around each top-level folder, with the folder name and its note count above.
  3. Links, as shallow curves. Long links are fainter. With no query, a small dot travels along some links (decoration).
  4. Nodes. A folder's hub has two thin rings and a small dot circling it. A thin ring around a note means "edited this week". Names of nearby notes fade in as the view gets close, only where there is room.
  5. Lit links between matches, each with a light travelling along it.
  6. Matches: primary colour, small glow, name and one line of detail. The best match is largest and has a slowly turning dashed ring.
  7. Map: a small "Whole brain" map, bottom left of the graph, with every node, the matches, a frame for the part in view, and the zoom level.
  8. Edge pointers: a match outside the view gets a pill at the edge of the view with an arrow and its name.
- **No query:** the whole brain, coloured by top-level folder, every node drifting a few pixels.
- **Searching, in this order (about 5 s in the mock-up; real timing should be faster, see below):**
  1. A ring leaves the search field and sweeps across the graph.
  2. As the ring passes a node: a match flashes and turns the primary colour with a small glow; everything else, and the folder regions, fade to grey.
  3. The view flies to the best match and the matches around it, zooming in about 2.4 times. No node leaves its place.
  4. The matches grow and get their names; the links between them draw themselves.
  5. The result list (Notes, Tasks) slides in on the left and the preview of the selected note on the right. Matches now outside the view get edge pointers.
- Clearing the query plays it backwards: the view flies back out and the colours return.
- Controls: chips under the field turn Notes and Tasks on and off and pick a folder; the bar at the bottom has the key, "Matches / + linked / Whole brain" (how much around the matches stays lit) and Fit; header switch "Brain / List" (List is the plain result view drawn first, kept as the fallback). The counts of notes, tasks and links are in the page header.
- **Conversation is not part of this screen's graph or list.** Dan said no to conversation results as nodes. I also took the Conversation chip and result group out, which is my reading; if conversation search is still wanted it belongs in the List view or in Chat.
- Motion follows the motion setting; with motion off or Reduce Motion the found state appears at once.
- Guesses, not from Dan: which layers there are (he asked only for "more layers"); the "edited this week" ring; the map; the edge pointers; flying to the best match's group and not to a frame that holds all matches; that clicking an edge pointer or a result flies to that match; the three "show around matches" levels; colour by folder; the List fallback; the preview pane; click selects and double-click opens in Notes; panning and zooming with the mouse.
- **For the build:** the mock-up places nodes with a fixed made-up layout and a fixed fly target. The real graph needs a force layout computed once and cached (534 notes plus tasks), drawn on a canvas (or WebGL past a few thousand nodes), search results mapped to node ids, and a fly target computed from the best match and its matching neighbours. The ring and the flight should finish in well under 1 s after results arrive; the mock-up is slowed down so the steps can be seen. Today's Note graph is notes only: tasks as nodes, folder membership and "edited this week" need checking against the vault index.

**Service status**
- A strip of tiles across the top: one per service, a coloured dot before its state (the coloured top edge was removed on 2026-12-08, see Dan's hard rules), and a "8 / 11 healthy" total first.
- Under it a table: service, status, reason, last checked. A row opens to show the detail the app has (time, attempts, region, deployment, reason text).
- Right side: Vault mirror, Smoke checks, Deployed (revision, time, pull request, release state).
- Header: "All services / Needs attention" switch and refresh.
- Nothing is drawn that the data does not have: no latency, no uptime percentage, no history chart.
- Guesses, not from Dan: the tile strip; the "Needs attention" filter; showing "Revision" and "Last error" as rows like the services; the short service names.

## What the app must store (new settings)

Health Overview stores a layout the same way as Home. Per device, "Local agents": for each of Claude, Codex, Copilot app and T3 an on/off, a session folder and a worktree folder (see the Factory section). Per Home layout: grid choice; and per widget: id, order, column span, row span, custom title, chart type, view (for Calendar: agenda, week or month), hidden or shown. Also a new density step, "Cosy" (0.9), between Compact and Standard.

## Dan's answers on 2026-12-08

- Calendar: **Google stays the store, with two-way sync.** Jarvis is the front end. Create, edit, delete, answer invitations and move events all write back to Google.
- Search: conversation results are **not** in the graph. ("Flies to the matches" was for the flat graph; in the approved sphere the matches come to the front.)
- Usage: GitHub stays **one widget** on the Usage page, no page of its own.
- He called the overnight screens "a really good job". No screen was named as approved one by one, so treat Search, Calendar, Usage, Factory tabs, Service status, Settings, Tasks and Notes as "liked, not signed off".
- New hard rule: no one-sided colour borders (see Dan's hard rules).

## Open questions for Dan

**Checked 2026-12-09. Answered since and no longer open:** is the new orb right (that orb was replaced; `orb2.js` is approved); what replaces Violet and the cyan default (presets Orange, Red, Teal, Blue; Custom allows all colours); which calendars he has (several Google calendars and a shared iCloud one); whether Custom blocks purple and cyan (no, "all colours"); whether the layered flat graph is advanced enough (replaced by the sphere, approved).

Added 2026-12-08:
- Voice and orb (version 2): is the new orb right, and is the amount of motion per state right? Judge it live, not from the stills.
- Voice: should the state line say "Acting" with the tool name?
- Orb: replacing the lattice orb also changes the web and iPhone orb. Is that intended?
- Settings: is the grouping of categories (Jarvis, Models, Factory, Health, This PC) right?
- Settings: should the sleep target move into Training targets, and should the coach profile stop keeping its own copies of the gym, run and step targets?
- Settings, Appearance: what replaces the Violet preset and the cyan secondary default?

Added 2026-12-07 evening:
- Calendar: which calendars does he really have, and does he need shared calendars and invitations to other people?
- Usage: is it fine that Azure cost is up to a day late?
- Search: does the layered graph (version 2) look advanced enough, and are the map and the "edited this week" ring wanted?
- Rail and tabs: the active item's 2px side mark in the left rail and the underline under the active tab are one-sided colour marks. Keep or replace?
- Factory Tasks: are counts on the filter chips wanted (needs a new endpoint)?

- Should Custom theme block purple and cyan, or is any colour allowed when he picks it himself?
- Row height for the grid is drawn at about 100pt; not confirmed.
- Which chart types each widget offers has only been drawn for Activity.
- The old Home top buttons (New note, Log workout, New task) are gone from Home and the Services table became an optional widget; not yet confirmed by Dan.
- Is the Home layout stored per device or synced across Dan's devices? Not discussed.
- Should a layout be saved per window size (a narrow window cannot hold a 12-column layout)? Not discussed.
- The dictation microphone is kept next to the trailing button because the code has it; Dan has not commented on it.
- Factory: can several filter chips be chosen at once?
- Health: which lifts appear in Strength (all logged, or a chosen set)?
- Health: lifts on the heart-rate line need a time per lift (see the Health section). Log it, detect it, or drop the placement?
- Health: after how many days without a log does Nutrition show "Not logging now"?

## Not designed yet

Updated 2026-12-08. Still to design, in the order Dan agreed: Settings Appearance (needs his answer on the banned colours), all iPhone and Watch screens beyond the first drafts (the iPhone voice brief is in the voice section), the opening screen, the app icon, and the orb in the places outside voice (Home, header, widget, icon). The orb itself was designed on 2026-12-08 with voice mode, earlier than planned, because Dan asked for the voice screen to be driven by it. Everything else on Windows has at least a first drawing; see each section for whether Dan has approved it.


**2026-12-08, later:** published as version `1796727107-beab`. A separate build session was started the same day to build Home in `apps/windows` (branch slug `windows-home-redesign`); it reads this file.

**2026-12-08:** iPhone voice published as artifact version `1796728346-d08d`.

**2026-12-08:** iPhone app shell published as artifact version `1796730105-eed7`. A subagent is drawing five logo concepts into `design-system-build/logo/` (nothing goes into the design system until Dan approves one).

**2026-12-08:** logo round 1 (five concepts in `logo/`): Dan liked concept 2 (Particles) most but not enough. Round 2 is being drawn into `logo/round-2/`: five new ones in the family of concept 2 and today's app icon, reading as AI or a personal assistant, with no J, no letter and no name (Dan may rename the app).

**2026-12-08:** the Home build session was also asked (Dan) to build the desktop app shell and navigation (NavRail, window, page header, CommandPalette) on its branch `claude/windows-home-redesign-94db60`. Logo round 2 is in `logo/round-2/` (Lattice, Halftone, Spiral, Glass, Instrument); waiting for Dan. Artifact version `1796731122-5068` was followed by the pin-to-bar publish.

**2026-12-08, later:** Dan: "the drag to nav does not work." Cause: the lift only started after a 380 ms hold with no movement, and a mouse user presses and drags at once, so it was cancelled. Fix (artifact version `1796732015-f44a`): with a mouse, pressing a title and moving more than 6 px starts the lift at once; with touch it stays a long press, and scrolling is blocked while a title is lifted. Tested with a real mouse drag in the browser (Notes pinned). Not tested on a real touch screen. Dan on logo round 2: "Logo 2 and 3 are ok, but still not happy. it lacks depth and does not look sofisticated enough for 2026. Make 5 new"; round 3 goes to `logo/round-3/`. No J and no name in the logo, because the app may be renamed (Dan).

**2026-12-08, unpin:** Dan: "that is good. and long pressing on a nav item in the doc should a smal - remove icon". Built: press and hold a pinned icon on the bar and a small round minus badge appears on its top right corner; tap the badge to remove the page from the bar, tap anywhere else to dismiss. Guesses: only pinned pages get the badge (Home, Chat and More are fixed); the hold is about 0.4 s; if the removed page was the current one, the app goes to Home. This answers the open question about the unpin gesture.

**2026-12-08, logo round 3:** five particle bodies with depth (perspective, one light, focus blur, a warm core) are in `logo/round-3/`: Body, Ember, Vortex, Horizon, Lens. Sent to Dan; waiting for his choice. Known weak point: at 16 px the five are hard to tell apart. Nothing from the logo work is in the design system yet. Artifact version after the unpin badge: `1796732206-6f2a`.

**2026-12-08, Settings in More:** Dan: "settings kinda stand up still, can we just make it a settings wheel in the top right." Settings is now a plain gear icon (no label, no outline, faint ink) at the top right of the More sheet. A `gear` icon was added to the stand-in icon set. The Home build session reports the desktop shell, navigation rail and command palette built but not committed on `claude/windows-home-redesign-94db60`; Home is in commit e00ab775a; nothing pushed. That report is not verified here.

**2026-12-08, logo round 4:** Dan on round 3: "Ember is the best, but its just dots in a cirkel it should resemple intelligence. Make 5 new." Round 4 keeps Ember's depth, finish and warm core but the form must read as intelligence (connection, convergence, attention, layered structure, a thought going out and back). Output goes to `logo/round-4/`. Artifact version after the Settings gear: `1796732365-1d3d`.

## iPhone Notes and Calendar: Dan's requirements (2026-12-08)

Dan's words:
- "remeber that calender will replace my apple calender app. So it needs to be full functional, with inline editing, repeat for ocures full CRUD, the same for notes."
- "I dont don want seperat idet pages, alchanges should have inline. Calendar should support agenda, week and month. Drag to move. hold to create. tap to edit"
- "Note should have swipe actions for pin and delete."
- "Task should have other swipe actions"

Read as: no separate edit pages or full-screen editors anywhere in Notes, Tasks or Calendar; every change is made in place. Calendar views on iPhone are Agenda, Week and Month (no Day view). Dan also drives the desktop build session himself now: it has built navigation and Home, he asked it for Search and Chat next, uncommitted.

Logo round 4 (`logo/round-4/`): Synapse, Gather, Regard, Strata, Envoy; sent to Dan, waiting.

### What was drawn for iPhone Notes, Tasks and Calendar (2026-12-08)

Four new cards, generator `source/gen_phone_nc.py` (run it last, after `gen_phone_pages.py`): `ScreenPhoneNotes`, `ScreenPhoneTasks`, `ScreenPhoneCalendar`, `ScreenPhoneCalendarEdit`. Each card's README has the full behaviour. The old `ScreenPhonePages` card now holds Health only; its Notes: Tasks and Calendar: Day phones are gone (Day view is dropped on iPhone).

Rules that apply to all of it:
- No edit page, no edit mode, no full-screen editor. A note is written in where it is read; a task opens inside the list; an event opens inside the Agenda list, or as a box at the event in Week and Month.
- Changes save as they are made. "Done" only closes.
- Every delete shows Undo.
- Repeat (tasks and events): Never, Daily, Weekly, Monthly, Yearly (events), Custom; every N, days of the week, ends never / on a date / after N times; the next three dates shown.
- Repeating events: an "Apply to" line (This event / This and later / All) inside the editor covers edit and delete. After dragging a repeating event, a bar asks "This one" or "All".
- Swipes: note left = Pin, Delete. Task left = Tomorrow, Priority, Delete; task right = Done.
- Calendar: Agenda, Week, Month. Hold empty time to create, tap to edit, hold then drag to move, drag an edge to change length.

Guesses of mine, not from Dan: the task swipe actions; folder chips in Notes; the keyboard bars; snapping to 15 minutes; one-hour default for a new event; "Apply to" in place of a question; drag to the screen edge to change week; plain-words entry for a new task (the desktop calendar already has it for events).

Not drawn yet: the box that opens at an event in Week and Month (described only); search in Notes and Calendar; the More menu of a note (Rename, Move, Duplicate, Properties); moving an event in Month; the calendars list (show or hide a calendar); invitations; time zones. The desktop Notes card still has a reading/raw switch and should follow the phone's write-in-place rule.

The pictures are static. They were checked as pictures only; no gesture here is live.

## Logo round 4 result and round 5 brief (2026-12-08)

- Artifact version after the iPhone Notes, Tasks and Calendar cards: `1796733976-635d`.
- Dan on round 4: "Orb number 4 is best but i still dont think its perfect. make 5 more. AI and intelligence is the key here.. USe the orb we have as the starting point and work from there."
- Guess: "number 4" is the fourth mark on the round 4 sheet, Strata. Not confirmed by Dan.
- Round 5 is briefed to start from the real orb (`source/orb.js`) and add one idea of intelligence per mark. Output goes to `logo/round-5/`. Still nothing from the logo work is in the design system or published.

## Dan's review of iPhone Notes, Tasks and Calendar (2026-12-08)

- Dan: "THe rest looks good with notes, calendat and task."
- Dan on the Graph phone in `ScreenPhoneNotes`: "THat is not ambitious enough should be much better, and it should be similar to the one we do for desktop, and that has just been build very badly. I dont think it looks like what we design. SO way with that. i will handle that in the other session."
- Status: the iPhone Graph picture is **rejected and on hold**. Do not build from it. It must follow the desktop Graph design once Dan has settled that in the desktop session. Dan also says the desktop Graph as built does not match the design.
- My reading (guess): "way with that" means "wait with that".

## Logo round 5 (2026-12-08)

- In `logo/round-5/`: Tiers, Cutaway, Converge, Attend, Weave, all built from the orb in `source/orb.js` (particle sphere, warm core), with today's orb beside them on the sheets. Sent to Dan; no choice yet.
- Number 4 of round 4 was confirmed as Strata by sheet order.
- Known weakness: the 16 to 32 px forms are separate hand-drawn symbols and do not read as the orb; Attend's small form is a burst and fails at 16 px.
- Nothing from the logo work is in the design system or published.

## Windows widget (2026-12-08)

- Dan: "Next I want you to design the widget." My reading (guess): the Windows widget, the small always-on-top Jarvis docked to a screen edge, as in `Jarvis Windows Widget Walkthrough.pdf` (5 December 2026). Not the iPhone home-screen widgets, which are still not drawn.
- Three new cards, generator `source/gen_widget.py` (run after `gen_phone_pages.py`, before `gen_phone_nc.py`): `ScreenWidgetDesktop` (orb at rest with its five side states, mini bar, open Chat), `ScreenWidgetPagesDesktop` (Notes list, a note written in place, Tasks with a task open inside the list), `ScreenWidgetMoreDesktop` (voice in the widget, More menu, docking and size). Pictures in `shots/ScreenWidget*Desktop-orange-dark.png`. The orbs are live; the rest are pictures.
- Changed from the widget as built: orb at the start of the top bar, not the middle; no large orb or lattice behind the chat text; the mini bar has a field to ask in; a reply at rest has Reply and dismiss; Notes and Tasks follow the phone's inline rules.
- Guesses, not from Dan: all of the changes above; the five rest states; talking to the orb with a held shortcut; no Calendar tab; size limits 340 to 560 wide; "Keep on top" and "Show replies when folded".
- Known weakness: the orb at 36 to 56 px does not read well (it looks like stripes). Dan is replacing the orb as the mark anyway; the resting widget should take the new mark once he approves one.
- Dan on logo round 5: "I don't like the orb. It's should be more like a brain to symbolize intelligence." Round 6 (brain marks) is briefed; output in `logo/round-6/`.
- Dan on the desktop build: he asked that session to commit everything so he can test the live app, and "I don't like the graph it did, so we will change that later".
- Artifact version with the Windows widget cards: `1796753513-2de0`.
- Logo round 6 (brain marks) is in `logo/round-6/`: Profile, Halves, Thread, Strata, Facet. Sent to Dan; no choice yet. The small sizes are the same mark simplified this time. Halves reads as a walnut; Facet goes to a grey lump at 16 px.

## Widget approved; logo round 7 (2026-12-08)

- Dan: "Widget looks good send that to building the subagent. When it's done it's should be deployed so my pinned Jarvis app will work." The Windows widget design is approved and handed to the desktop build session with the paths above. Deploy was asked for by Dan; that session must get his go-ahead itself for anything beyond the Windows app release.
- Dan on the logo: "Let's focus on the logo now. Let's do the orb in some variations". No brain mark from round 6 was chosen. My reading (guess): the brain drawings were too literal; the logo is the orb, in a form that says intelligence.
- Round 7: eight orb variations, designed from 16 px upward, in `logo/round-7/`.
- Round 7 delivered and sent to Dan: Bold, Flat, Segments, Cortex, Hemispheres, Bands, Meridian, Phase. Hold at 16 px: Flat, Phase, Bands, Hemispheres. Fail small: Bold, Segments. No choice yet.
- Dan on the desktop build: "let it build the widget first then I will tell it to commit after". Dan gives the commit order himself in that session.

## Logo decision (2026-12-08)

- Dan after round 7: "Lets use the orb today but just add som effect s tonit sonit looks a bit nicer". **Decision: the logo is today's orb** (as `source/orb.js` draws it), with a nicer finish. No redesign of the form; rounds 3 to 7 are closed.
- Round 8 (`logo/round-8/`): six finishes on the same orb (depth, lit, core glow, glass, grounded, combined), with and without the dial, plus small sizes built as the same orb with fewer, larger particles. Which finish is still Dan's choice.
- Round 8 delivered and sent to Dan: 0 Today, 1 Depth, 2 Lit, 3 Core glow, 4 Glass, 5 Grounded, 6 Combined, 7 Combined in the dial. The agent and I recommend 6 without the dial. Small sizes are redrawn with fewer, larger particles (64 px: 320, 48: 190, 32: 100, 24: 60, 16: 34); 16 px is weak and needs hand-tuning. Dan has not chosen a finish yet.
- Dan on round 8: "I like 5 grounded best! Unlike that Thea Dora I kinda coming out of it. And the greflecrion below. Can you do a few more like that". My reading (guess at the typos): he likes that the dots are kind of coming out of it, and the reflection below. **Direction: round 8 number 5, Grounded.** Round 9 (`logo/round-9/`) is six variations on particles leaving the orb and the ground reflection.
- Round 9 delivered and sent to Dan: 0 Round 8 Grounded, 1 Tidied, 2 Current, 3 Dissolving edge, 4 Warm escape, 5 Stronger ground, 6 Best mix (Current drift + mirrored reflection at 65% + depth at 35%). Drift is invisible below about 64 px and the mirrored reflection below 48 px; small forms are the round 8 reduced-particle orbs. No choice yet.

## Logo: Best mix chosen, trail requested (2026-12-08)

- Dan on round 9: "lets tak the best mix, then on the top right of the orb you have these extra things as this effect, its really nice, i like that. can we do more of that fading out to thetop left. like the orb came from motion into its place?" **The logo base is round 9 number 6, Best mix.** Round 10 (`logo/round-10/`) adds a trail of particles fading to the top left, in five strengths. Guess: whether the top-right drift stays as well; both are shown.
- Dan: "Also can you tell the builder to use the orb we have now on the widget and desktop app?" Relayed to the desktop build session: the design-system orb (`source/orb.js`) replaces the old lattice orb in the widget and the desktop app; small sizes use fewer, larger particles; icons wait for the final logo files.
- Round 10 delivered and sent to Dan: 0 Round 9 Best mix, 1 Trail light, 2 Trail medium, 3 Trail strong, 4 Trail only (no top-right drift), 5 Arc. The trail is readable from about 128 px up, a haze at 64 px and gone at 32 px. Open choice for Dan: 2 (trail plus top-right drift) or 4 (trail only).

## Logo chosen (2026-12-08)

- Dan on round 10: "i like 2, 3, 4, and 5, choose any of them and lets proceed, and give to the builder as the choise as well". He left the pick to me. **I chose version 4, Trail only** (the orb with a wake of particles fading to the top left and the mirrored reflection beneath; no top-right drift), because one direction of motion reads most clearly as the orb arriving in its place and the orb stays round. Dan accepted 2, 3 and 5 as well, so switching is cheap if he prefers another.
- Final assets are being made in `logo/final/` (SVG masters, small forms, PNG exports, `jarvis.ico`, sheet, README). Then: a Logo card in the design system, and the files go to the desktop build session.
- Final logo pack delivered in `logo/final/` (see its README): SVG masters, a drawing per size from 16 to 256 px, PNG exports, iOS icon sizes, `windows/jarvis.ico`, two tray icons. Weak: 16 and 20 px. Not verified on a real iPhone, iOS tinted modes, or a real Windows taskbar and tray.
- Design system: new card `Logo` (group Brand), generator `source/gen_logo.py` (embeds PNGs from `logo/final/png`), picture `shots/Logo-orange-dark.png`. Artifact version `1796759379-0192`. Note: the artifact had a version `1796759258-cecf` that this session did not publish, about two minutes earlier; my publish was a patch of the two Logo files only.
- The logo files and Dan's instruction were sent to the desktop build session (jarvis.ico for taskbar and window, theme-switched tray icons, live orb unchanged).

## Artifact path fix (2026-12-09)

Dan asked "is everything included in the design system document?". It was not. The page reads only files under `project/`. Since 2026-12-07 the cards had been published as `components/<Name>/…` at the artifact root, which the page ignores, so the page showed only the first 34 cards in old versions (no Calendar, Notes, Tasks, Search, Settings, voice, iPhone, widget or Logo).

- Fixed: all 88 components, the Cover and `bundle.css` re-sent as `project/components/…`; index `project/design-system.json` updated last.
- **Publish rule from now on:** `as: project/components/<Name>/preview.html` (and `README.md`), `project/components/bundle.css`, `project/tokens.json`, `project/README.md`; the index last.
- The stray root copies (`components/…`, root `design-system.json`) are still in the artifact. They are unused duplicates; remove them once Dan confirms the page shows everything.
- Not checked in a browser by me: the page itself after the fix.

## The rest of iPhone and the Watch (2026-12-09)

Dan, 2026-12-09: "We still need to design live activities and the watch", then "Ok i need you to run this. Make sure this all gets done, and i will give you the input when you needed … I will give the builder taskes to do on the desktop, so leave that". So: this session designs everything left and asks Dan for reviews; the desktop build session is Dan's to steer. The Watch is no longer on hold. The taskbar icon is confirmed: "The taskbar icon is updated and look good!".

All cards below are **first drafts, not yet approved by Dan**. Each card's README lists its own guesses. Facts about today's iOS app that the designs build on, from the code: three Live Activities exist (Factory task, voice session, an event tracked from CarPlay); Home Screen widgets exist for Home, Gym, Factory, Upcoming, none for the Lock Screen; notification categories are approval (Approve, Decline, both behind Face ID), proactive, reply; the Watch has a dashboard, chat, voice (relayed through the iPhone), tasks, lists, log lift and ten complications.

**Generators added** (in `source/`, run after `gen_phone_nc.py`; a generator truncates the stylesheet from its own marker, so after re-running one, re-run those listed after it): `gen_phone_small.py` ("/* Phone small surfaces */"), `gen_watch.py` ("/* Watch */"), `gen_phone_health.py` ("/* Phone health tabs */", written by a subagent), `gen_firstrun.py` ("/* First run and states */").

- **Live Activities** (`ScreenPhoneLiveActivities`): Factory task with today's stage rail; new: a task waiting for approval can be answered on the Lock Screen (Approve, Decline, Face ID); voice session; "Up next" with when to leave. Dynamic Island folded and opened.
- **Widgets** (`ScreenPhoneWidgets`): Up next, Jarvis (Talk), Today, Health, Day, Software Factory with its buttons; new Lock Screen widgets.
- **Notifications** (`ScreenPhoneNotifications`): five kinds on iPhone and Windows: Needs you, Done for you (always with Undo), Reminder, Software Factory, Reply. Builds on Dan's proactive requirement that Jarvis acts itself (adds the missing appointment and its travel) and then tells him.
- **Watch** (`ScreenWatchApp`, `ScreenWatchFaces`): Home, voice, chat, menu, tasks edited in the list, log lift with the crown, Factory with Approve; face, Smart Stack, complications, the five notification kinds, voice without the phone. The watch is always black and takes the accent of the theme.
- **iPhone Health** (`ScreenPhoneHealthTraining`, `ScreenPhoneHealthDaily`, `ScreenPhoneHealthBody`, `ScreenPhoneHealthLog`): the five tabs after Overview, and Log meal, Scan meal, Log lift, Log workout and Sync Apple Health done in place. Known gaps: each tab is one phone, so the lower widgets are only named in the README.
- **First run** (`ScreenPhoneFirstRun`, `ScreenPhoneFirstRunPermissions`): opening with the logo, sign-in with the four failure messages, lock; notifications asked once with a switch per kind; other permissions asked where they are used. Windows sign-in follows the same rules, not drawn.
- **States** (`ScreenPhoneStates`): the rules for empty, offline and failed, for all platforms.
- On every small surface the mark is the still logo, not the live orb; the live orb at these sizes does not read.

Pictures: `shots/<Card>-orange-dark.png`, some also `-teal-light.png`. Artifact version with these cards: `1796807170-ae0c`.

Still being drawn by subagents at the time of writing: iPhone Settings, Search, Chat extras; iPhone Software Factory, Proactive, Usage, Status. Still on hold: iPhone Graph.

### Added later on 2026-12-09 (subagents; first drafts, not approved)

Generators `gen_phone_settings.py` ("/* Phone settings and chat */") and `gen_phone_ops.py` ("/* Phone factory and ops */"), both run after `gen_phone_nc.py`.

- **Settings** (`ScreenPhoneSettings`, `ScreenPhoneSettingsMore`): one list of six groups (Jarvis, Models, Factory, Health, This iPhone, Account). A group opens in place; short pages open in the list, long ones push in. Each change saves at once with Undo. Local agents and the Windows page are left out as Windows-only. Appearance: the old violet preset and cyan second colour are left out; "Custom" is drawn but which colours it may offer still needs Dan's answer.
- **Search** (`ScreenPhoneSearch`): the app has no search-everything page today. Recent searches, results while typing grouped by kind, a result opened in the list, and "Ask Jarvis" for a question.
- **Chat extras** (`ScreenPhoneChatExtras`): the plus sheet (one for Chat and Home), the "Needs you" sheet with answers in place, and voice minimised to a bar above the composer (wave mark, not the orb).
- **Software Factory** (`ScreenPhoneFactory`, `ScreenPhoneFactoryBoard`): Floor with Needs you first, a task opened in place (running, and waiting for Dan with Merge, Open PR, Stop), Board as a list by column, Releases, New task in place.
- **Proactive** (`ScreenPhoneProactive`): questions on top answered in the card, what Jarvis did on its own with the reason, Earlier with the evidence and the five actions the app has today.
- **Usage** (`ScreenPhoneUsage`) and **Status** (`ScreenPhoneStatus`): three views each. The Incidents view needs a stored history of checks, which the app does not have.
- **Open conflict for Dan:** the phone Factory shows tasks run by agents on the PC ("This PC"), but Dan decided on 2026-12-07 that those are watched locally by the Windows app. Whether and how the phone gets them is undecided.

Artifact version with these cards: `1796807545-da45`.

### Light theme review (2026-12-09)

A subagent shot all 58 screen cards in `orange-light`; 49 were clean. Fixed in `gen_light.py` ("/* Light theme fixes */", **must run last**, after every other generator, because it reads the finished stylesheet): every hard-coded black drop shadow gets a light twin at about a quarter of the strength; captions dimmed while reconnecting are dimmed less; the lowest tint of zones and heatmaps has a stronger base. Artifact version: `1796807964-edfe` plus the index publish after it.

Not fixed, for Dan or the desktop session:
- **The small live orb on light** (desktop widget, 52 and 40 px): the particles are drawn in ink and merge into a dark striped ball. It needs a small-size mode in `orb.js` or the still mark. Not changed, because the widget is being built in the desktop session.
- **Search (desktop), side panels:** text is faded and graph labels show through, worse on light. Left alone because Dan is redesigning the Graph.
- **iPhone More wheel:** outer titles faded by opacity are nearly invisible on light.
- Present in dark too: chart labels overlapping marks ("Target 9,000", "Budget 600"), Home timeline labels overflowing their blocks, the low-contrast PR tag in the Training session panel.

Warning for whoever rebuilds: `cp -r project` from the build folder overwrites `project/design-system.json`, so set `lastChange` after copying, not before.

### Review page (2026-12-09)

Dan: "This caht is moving all the time. So please create somthing or show me something that is easy for me to review". So reviews go on one page, not in the chat: https://claude.ai/artifact/1AZukPaRigH8PPJAA2niMp (private; source in `review/`, slug `0155f9a0-1799-4b40-b36d-32cd22eb30f3`). It shows each new card's picture with a verdict, the open questions and a note box, and a "Copy my answers" button whose text Dan pastes into the chat. Answers are kept only in his browser. Add new cards to the `G` list in `review/index.html` and republish.

### Dan's review, round 1 (2026-12-09, from the review page)

His answers, quoted where they are instructions:
- **Design system page:** "Yes, all show". The stray `components/…` copies at the artifact root are now removed (the root `design-system.json` is left in place, untested whether the page needs it).
- **Tray icon:** fine.
- **Small orb on light:** he chose "Give the live orb a small-size mode" and asked what that means. Done in `orb.js`: below a radius of 26 px the orb is drawn with 150 particles instead of 520 (`tiny`). It is clearly better at 40 to 52 px but the dots still line up in spirals. Closed 2026-12-09: Dan said "change to the new orb" (also for Live Activities, widgets and the Watch app), so small places use stills of the new orb and this mode is no longer needed. Cards that embed `orb.js` only pick it up when their generator is re-run (done for the three desktop widget cards).
- **Live Activities:** "Needs changes". Approve on the Lock Screen: keep. "I dont want any driving, travel etc live activites that is not part of the scope for jarvis." The "Up next" activity is removed; the Lock Screen now shows the voice session as the third activity, and the island has a "finished" state in its place. **Open:** widgets and the Watch still show "leave 12:35"; asked on the review page whether that goes too.
- **Widgets:** "Needs changes". Lock Screen widgets: keep. "They generally look. But im missing training / activity / steps widgets and i need a dictate button for quick fire of a task creation or note or to tell jeavis do something. Also as control center action". New card `ScreenPhoneWidgetsMore`: Steps, Training, Activity, Dictate, how Dictate runs in the Dynamic Island, and Control Centre controls (Dictate, Talk, New task).
- **Notifications:** approved, including the five kinds and "Done for you" with Undo.
- **Watch app:** "Needs changes". Approve on the Watch: keep. "I need home screen where i can scrol throught the important stuff. And a top level button or toggle for starting a chat. For home i need som up next or today og somthign for what i need to know now. then scroll to see, training data, pinned notes upcoming tasks etc." `ScreenWatchApp` is rebuilt (height 1130): Home as one scroll drawn in full, a chat button top left, "Start a chat", and new pages for a pinned note and Training. The menu is gone; pages are the end of Home.
- He continues after lunch from "Watch face and alerts". The review page is at round 2 with the changed cards first.

Artifact version: `1796810796-749b` plus the index publish after it.

**Leave time stays on widgets and the Watch.** Asked whether "leave 12:35" beside the next event should go too, Dan answered "Keep it there" (2026-12-09). So only the travel Live Activity is out; the leave time on the Up next widget, the Lock Screen widget, the Watch face and the Smart Stack stays.

### Dan's review, round 2 (2026-12-09, from the review page)

**Approved as drawn:** Notifications; Opening, sign-in, lock (Windows sign-in: "Not needed"); Permissions; Empty, offline, failed; Settings and Settings, more. In Chat extras the minimised voice bar and the "Needs you" sheet ("Voice minimzied is nice! same with needs you").

**New rule for every iPhone page: tabs and page toggles go in a floating bar above the navigation.** Dan, on the Health tabs: "This looks good, but impractical. I cannot reach the top of my phone to for all those toggles so one idea is to move the tap bar down over the nav bar and make it float so content goes behind." He repeated "same here with toggles in the top" for all Health cards, Factory, Factory Board, Proactive, Usage and Status.
- Component: `source/phone_float.py` (helpers `fl`, `fl_x`, `carry`, `lift`) and `source/gen_phone_float.py` (CSS, marker "/* Phone floating tabs */", runs right after `gen_phone_nc.py`). Class `jv-pfl`.
- The bar holds the page's tabs (the strip scrolls sideways when they do not fit) and one trailing control for the page-wide choice (on Health the period, which opens as a small menu above the bar). The header at the top keeps only the title and the freshness.
- Applied to the four Health cards (done) and to Factory, Proactive, Usage, Status (being redrawn).
- **Not yet applied, question open:** the iPhone cards Dan approved earlier (Notes/Tasks/Graph tabs, Calendar views) still have their tabs at the top.
- Build order is now in `source/rebuild.sh`.

**Watch face and complications** ("the rest look good"): "the large complication: Remove planing. can we make the steps more advanced so its shows todays steps but with the detail form the desktop app where it shows that target + any number that i need to do extra if im behind on the week, to catch up? I also need a small complication for kcal left, and total active kcal for the day. I also need a big complication for KCAL, active kcal vs budget so i know what i can still eat for the day." Done in `ScreenWatchFaces` (height 1020): the "Next event" rectangular complication is gone; Steps (rectangular) shows today, what is left, the target and the catch-up; Energy (rectangular) shows what can still be eaten, eaten against base plus active; round "Energy left" and "Active energy" added. Guess: the budget of the day is the base budget plus active energy.

**Search:** "I dont want a search page, we can have a search icon in the header or somthing as i will not use it very often. that search could open something like this. It should not navigate away from where im am." Being redrawn as an overlay over the current page.

**Chat plus menu:** "The plus is not good. I dont want those actions as that will just happen in chat and voice. test a reply should be removed its old. So just keep the 4 at the top". Keep only Attach file or photo, Camera, Share screen, Enable video.

**Custom colours:** "all colours". Custom may offer any colour, also violet and cyan; the presets stay Orange, Red, Teal, Blue.

**Software Factory on the phone:** "Phone shows Foundry tasks only". "AS this is foundry tasks only i need you to very what data we actually get, and then redo the factory design, because i dont think we get that level of detail, but an issue and pr will alsways be created, so details will also be there." Being verified against the code and redrawn; this also settles the open conflict about PC agents: they are not on the phone.

**Proactive:** "This is just the log and settings as i understand it. I will not decide stuff here. it always goes in to the chat sesion. Here i can see the actions and what is done, and give thumbs up and down so it learns. Check what is possible to day." Being redrawn as a log with thumbs up and down.

**Status:** Incidents view: "Drop it".

### Round 2 results: Factory and Proactive checked against the code (2026-12-09)

A subagent read the iOS models and the backend routes before redrawing. Sources: `apps/ios/Packages/JarvisCore/Sources/JarvisCore/Factory/FactoryModels.swift`, `apps/backend/src/factory/index.ts`, `delivery-summary.ts`, `pull-request-tools.ts`; `Insights/JarvisProactiveClient.swift`, `Chat/PiBrainStatus.swift`, `apps/backend/src/proactive/routes.ts`, `store.ts`. I have not re-verified these myself.

**Factory, what the phone gets today:** issue number, title, agent, state, the "doing now" line, attempts, branch, PR number, checks, tokens and cost per task, start and finish (`GET /factory/tasks`, `/tasks/:id`); timeline including steer messages and usage rows (`/tasks/:id`, `/events`); stage rail, headline, check names and results, can-merge, head commit, deployment (`/tasks/:id/status`); changed files with plus and minus, review threads, CI log (`/tasks/:id/pull-request?view=…`, shown as raw text on iOS today); board, releases, deployments (`/factory/board`, `/projects/:id/releases`). So the level of detail Dan doubted does exist.
- Removed from the design: everything about agents on the PC, queue position, waiting time, check finish time.
- **Needs backend work:** the rail, headline, "Ready to merge" and the failed check's name on the Floor rows (status is one GitHub-backed call per task today); "Cost today" (only cost per task exists).

**Proactive, what exists today:** items with title, body, category, urgency, evidence, state, feedback (`/proactive/items`); feedback actions seen, useful, wrong, fewer, undo fewer, snooze, dismiss, and putting an item into Chat; checks with trigger, status, reason, findings (`/proactive/runs`); budget, turns, last wake and digest, sources (`/proactive/status`, `/pi/brain`).
- The page is now a log: thumbs up = `useful`, thumbs down = `wrong` (the backend accepts it; the iOS client has no action for it yet), with "Fewer like this" offered after a thumbs down. Kept: Add to Tasks, Snooze, Dismiss, Check now, Pause, "Talk about it in Chat". Removed: answering in place.
- **Needs backend work:** a log row for a wake that acted without creating an item (the decision log only goes to the vault today), and "Asked in Chat" as an item state.

**Status:** Incidents removed; tabs are Services, Vault mirror, Smoke checks (smoke-check names are invented). **Usage:** period in the floating bar, currency as a chip row.

**Search, plus menu, Custom colours** redrawn in `gen_phone_settings.py`: Search is an overlay over the current page, field at the bottom, results growing upward, nothing navigates; the plus is a four-row menu; Custom shows a hue strip and hex field for primary and secondary.

Thumbs icons are inline SVG in `gen_phone_ops.py` because the icon set has none; add `thumb-up` and `thumb-down` to the set when the app is built.

### New orb and sphere Graph, prototypes (2026-12-09, waiting for Dan's verdict)

Dan sent two reference pictures. On the orb and logo (a glowing ball of orange filaments and orbiting streaks around a hot core): "I would like something like this for the orb and logo, can we change it, its should alive with the state and all." On the Graph (a round disc of clustered dots in red and yellow): "i would like the graph to be a combination of the new orb and logo, and the this So circular, and then spining and zoming in when i search."

- `source/orb2.js`: prototype with the same contract as `orb.js` (`data-state`, `data-level`, `data-mic`, `--jv-motion`, theme tokens), so it can replace it by swapping the file and re-running `gen_widget.py`, `gen_voice.py` and `rebuild.sh`. **Not swapped in yet**: every card still shows the old orb until Dan says yes. The logo (card `Logo`) would become a still of it.
- `source/graph2.js`: `JVGraph.mount(canvas)` returns `search(text)`. Nodes on a sphere, clustered by kind, links as faint filaments, the orb's ring around it; a search turns the matches to the front, zooms and labels them. Content is made up. Only the sphere exists; the page around it (filters, opened note) is not drawn. This replaces the "Graph is on hold" note for desktop and iPhone once approved.
- Both are live at the top of the review page (cards `r3orb`, `r3graph`).
- Guesses, all mine: how each state looks; that kinds get one colour each (the taste rule bans violet and cyan, so they are orange, yellow, red-orange, blue, sand, green, brown; not yet run through a colour-blind check); slow turning when idle.
- Known weak: below about 28 px the new orb is a bright dot; labels on the Graph are sparse.

### Dan's review, round 3, first part (2026-12-09)

- **Orb:** "Yes, this direction". "Error should not move side to side in that shake. Its very good, but i think you are using the pulse and circular effect to much, there should be other effects as well. The smalles icon is to bright the rest is ok". Done in `orb2.js`: error stands still with a dark sector; listening draws radial streaks inward; thinking sends threads from the shells to the core; speaking bends the rings as a waveform; acting throws sparks; tiny size dimmer. Still a prototype, not swapped into the cards.
- **Graph:** "Close". "This is very good. love all inside the cirkel. I dont like the cirkels outside though, but i would like something that kinda creates that cirkluar boudary somehow. but no like this." Idle: "Slow turning, as here". Done in `graph2.js`: outer rings removed; the edge is a dust shell on the sphere, visible only at the limb. The colour question was not answered.
- **Floating bar:** "Good, use it everywhere"; earlier pages: "Move them into the bar too" (Notes and Calendar being redrawn in `gen_phone_nc.py`).
- **Health header:** "Move the apple health to the right side of the header" (all Health cards). Done.

- **Notes, Tasks, Calendar (2026-12-09):** tabs and view switch moved into the floating bar in `gen_phone_nc.py` (cards ScreenPhoneNotes, ScreenPhoneTasks, ScreenPhoneCalendar, ScreenPhoneCalendarEdit). Calendar bar: Agenda / Week / Month, then Today and Search. Notes bar: Notes / Tasks / Graph, then Search. The bar hides with the navigation while the keyboard is up; the plus button and the Undo toast sit above it (`is-up`). Guess: Search moved into the bar too (asked on the review page). Left: the open note keeps back, pin and More at the top; `seg()` and `.jv-pctoday` are now unused.


## Dan's review, round 4 (2026-12-09), and what was done

Dan's answers, quoted where they carry a decision:

- **Orb:** states "Good", smallest size "Fine now". Then, in chat: "Is there a way we amek the new orb feel more round like 3d instead it now looks little like a spiral." Done: orbits are tilted every way round the core (before, most lay near one plane), nearer streaks are brighter and thicker than far ones, the perspective is stronger, and fine dust marks the round edge. `source/orb2.js` is this rounder version; `source/orb2.flat.js` is the one he approved first; `source/orb.sphere.js` is the particle sphere of 2026-12-08. **The rounder version is not approved yet** (review round 5, card "Orb, rounder").
- **The new orb is now in the design system:** voice screens, the widget cards and the orb states card run `orb2.js`. The Logo card and every small place (iPhone widgets, Live Activities, Watch, first run) use stills of it from `logo/final2/png/` (marks 16 to 1024 px on dark and light, icon tiles 120 to 1024). The old logo stays in `logo/final/`. Only PNG exists for the new logo: no SVG, `.ico` or tray icons. Sizes of 48 px and below are the 128 px drawing scaled down and strengthened; at 16 to 24 px it is a glowing knot.
- **Graph:** edge "Good"; colour "One colour per kind"; "So when search it should move the matches in front, so nodes move on sync, but keep lines and relations, if that makes sense. else there can be matahes on each side. Everything else looks good". Done in `source/graph2.js`: the sphere turns to the centre of the matches and every match travels to a cap at the front, at one pace, with its links following; clearing sends them home. `settle()` jumps to the end state for still pictures.
- **Graph colours** (dark): Notes `#F29A3A`, Daily `#78C7FD`, Tasks `#B74B21`, Events `#3F7DF0`, People `#F1E9DC`, Health `#8EF577`, Memory `#66927A`. Checked with the dataviz validator, all pairs, dark surface `#0e0d0c`: colour-blind separation passes (worst 10.7), normal vision passes (worst 18.8), contrast passes. Its lightness band and chroma rules fail, knowingly: the seven are told apart by lightness as well as hue because purple and cyan are banned. Light theme colours are not chosen.
- **Graph pages drawn:** `ScreenPhoneGraph` (at rest, searching, a point tapped) and `ScreenGraphDesktop` (sphere left, search and matches right). Both live. The old flat Graph phone is gone from the Notes card. `ScreenSearchDesktop` still shows the old flat graph; it should go once the sphere is approved. Guesses: the seven kinds, the kind chips as filters, the tapped-point card, the desktop layout.
- **Tasks:** "i want to have better swipe actions ui. They should not be box like that but lke small pills that apear with a surround bacground, the icon inside the pill and label under the pill" and "The bare below looks wrong here to much gab bewteen the items." Done: swipe actions are pills on a darker tray, label under (also on the Health lift records). The floating bar now hugs its tabs and is centred when the tabs are few (Notes, Calendar, Proactive); bars with many tabs still span the width.
- **Proactive:** "The bar at the bottom look off here so just fix that" (same fix). "Fewer like this" after a thumbs down: good. Add to Tasks, Snooze, Dismiss on an opened item: keep.
- **Factory:** stage rail and status "Show it only when a task is opened". Done; this also removes the backend work the Floor rows needed.
- **Watch energy:** "yes but also minus deficit set in settings." Budget = base + active energy - deficit. Drawn as 2,100 + 350 - 500 = 1,950; 1,164 eaten; 786 left.
- **Search:** "Make sure that when i press the search button in the bar. it expands in a nice transition in to that same bar so i write there like you have design now." Written into the Search card (the bar becomes the field; about 250 ms; the keyboard lifts it; results grow upward). The timing and order are a guess. **Open:** Home and Chat have no floating bar; the pictures still show the magnifier in Home's header. Asked in round 5.
- **Control Centre, New task:** "New task should open dialog so i can write or dicate ans send quickly." Drawn as a small box over whatever is on screen, with a microphone and Add; the app does not open. Third control stays New task.
- **Approved as they are:** Health header, Calendar with the bar (Search in the bar: good), Watch faces, Search overlay, plus menu, Custom colours, Factory Board, Usage, Status, Live Activities, widgets (Jarvis decides task, note or order: good), Watch app (order and Chat button: good).

Not re-checked in this pass: light theme screenshots of the changed cards.


## Dan's review, round 5 (2026-12-09), and what was done

- **Orb:** "Its better now, just change the listening state, not a fine of those spikes or lines coming out". The rounder orb stays. Listening no longer draws inward streaks: the ball slows and dims a little and bands of light travel inward through the shells, faster and brighter with the voice. `source/orb2.js`. Not yet approved (round 6).
- **Logo:** approved, small sizes "Fine". Still only PNG in `logo/final2/png/`.
- **Graph:** matches to the front "Good", the seven colours "Good". "i htink the graph should not be that bounded, its hould be more universe ish so we dont have so much seperation with the background in the graph". Done: no clipping circle and no edge shell; loose dust in the folders' colours thins out into the background, and about 7% of the points sit outside the body.
- **Graph groups:** "this is guide by the top level of the vault. not hardcoded". The groups are the vault's top-level folders, read from the vault. The seven drawn (Work, Daily, Home, Journal, Health, Projects, People) are made up. Colours come from the approved list of seven in order, largest folder first. Guess: with more than seven folders the smallest share the last colour as "Other" (asked in round 6). Tasks are points in the Graph too (Dan, 2026-12-08: "It should show both notes and task form the vault"), coloured by the folder they live in and linked to their note; a task match says "Task" in the results. An earlier line here guessed the opposite and was wrong. Events are not points (guess).
- **Graph on desktop:** "same comments as the 2 above. rest is fine, like the side bar".
- **Tasks:** bar "Good". "Swipe actions should have a row border, and make the pils a bit smaller so its more roomy". Done: pills 34 by 20, 56 wide per action, a line above and below the tray.
- **Approved in round 5:** Proactive bar, Factory rows without the stages, Watch energy with the deficit, Search growing out of the bar, New task box from Control Centre, the new orb in the small places.
- **Search on Home and Chat:** "Keep the magnifier in the header". Those two pages have no floating bar; the header magnifier there is the one accepted exception to the thumb-reach rule.


## Dan's review, round 6 (2026-12-09), and what was done

- **Orb, listening without lines:** "Good". The orb (`source/orb2.js`) is now approved in full: direction, rounder body, all states.
- **Graph on iPhone:** approved. More than seven top-level folders: "The smallest share one colour as Other" (decided).
- **Graph, open edge:** "More dust and stray points", same for desktop. Done in `source/graph2.js`: 4,600 dust points (was 2,200) reaching to 2 radii, brighter, and about 15% of the points outside the body (was 7%). Not yet approved (round 7).
- **Tasks swipe:** "There is still an end border on the row and botton border and properly also a top border. When swiping ther should be anything surrond the pills only the row above and below if any". Read as: nothing should surround the pills. Done: no tray colour, no lines, no ring or shadow on the swiped row; the pills sit on the list surface. Also on the Health lift records. Not yet approved (round 7).


## Dan's review, round 7 (2026-12-09), and what was done

- **Graph, amount of dust:** "Good".
- **Graph, hands on:** "I should be able to move it with the mouse on desktop and with tough on iphone. and zoom it also, that shoul drevewal labels on the nodes and slowly hight the fake ones." Read as: reveal labels on the nodes and slowly hide the fake points (the dust). Done in `source/graph2.js`: drag turns it (pointer events, mouse and touch), wheel or pinch zooms from 0.6 to 6 times; labels come in from about 1.3 times, more the closer you are (up to 70, front points first, most linked first); the dust fades out between about 1.15 and 2.25 times; turning resumes 2.5 seconds after letting go. `zoomTo(z)` sets the zoom for still pictures. Guesses: all the thresholds. Not yet approved (round 8). Not tried with real touch.
- **Graph on desktop:** "Search should fix under the graph results apear in the right panel as you have it". Done: the field sits fixed under the graph, centred; folders, results and the selected item stay in the right panel.
- **Tasks swipe pills with nothing around them:** approved.


## Dan's review, round 8 (2026-12-09)

- **Graph, moving and zooming:** "Good". Labels and dust fading when zoomed in: "Good". **Graph on desktop with the search under it:** approved. The Graph is now approved in full for iPhone and desktop (`source/graph2.js`, cards `ScreenPhoneGraph` and `ScreenGraphDesktop`).
- Dan: "Both approved send the changes to the builder included orb and logo change. and all for desktop." The desktop build session was sent the orb, the logo and the Graph page for the Windows app on 2026-12-09.

## State for the iOS build (2026-12-09, evening)

Read this section first if you build the iPhone or Watch app. Older sections above are history; where they disagree with this one, this one is right (for example "iPhone Graph on hold" and "Not designed yet" from 2026-12-08 are out of date).

**Designed and reviewed by Dan:** app shell (`ScreenPhoneApp`), voice (`ScreenVoicePhone`, `ScreenVoicePhoneStates`), Notes, Tasks, Calendar and its editing, Graph, Health (four cards), Search, Chat extras, Settings, Factory (two cards), Proactive, Usage, Status, widgets (two cards), Live Activities, Watch app and faces. The orb and the logo are approved.

**Confirmed card by card in rounds 13 and 14:** Notifications, First run and permissions, States, Settings More. Pages is superseded.

**Drawn on 2026-12-09 at Dan's word ("Draw missing pieces") and since approved by him (time zones were dropped; see rounds 9 and 10 below):** `ScreenPhoneNoteOpen` (an open note: back, pin and More in a bar above the navigation, the More menu, Move to folder), `ScreenPhoneCalendarMore` (the calendars list, the event box in Week, time zones), `ScreenPhoneChatToVoice` (the step from Chat into voice). Source: `source/gen_phone_missing.py`. Every rule on these cards is a guess; each README says so. Side effects: every Calendar page's bar got a fourth control (Calendars, the layers icon) and is tighter (`is-tight`); the writing phone in `ScreenPhoneNotes` lost its top buttons.

**Drawn later the same day:** Properties, Find in note, the event box in Month (see "The rest of the design" below). Time zones were dropped.

**Rules that apply to every iPhone page:** tabs, toggles and Search float in the bar above the navigation; the bar hugs its tabs when they are few; the header holds only the title and passive information. Exception: Home and Chat have no bar and keep a magnifier in the header.

**Not made yet:**
- The orb (`source/orb2.js`) and the Graph (`source/graph2.js`) are web canvas prototypes. iOS and watchOS need native versions. Neither has been run on a device; the Graph draws about a thousand points with links and its speed on a phone is unknown.
- App icon: 1024 px dark and light tiles exist in `logo/final2/png/`. No tinted version, no SVG, not looked at on a device.
- Light theme: the Graph's folder colours are not chosen, and the changed cards were only checked in dark.

**Backend the designs assume** (found by reading the code on 2026-12-09, not re-checked): a thumbs-down action for Proactive items on iOS (the backend has `wrong`); a log row for a wake that acted without creating an item; "Asked in Chat" as an item state; "Cost today" on the Factory floor. Not looked into at all: where Dictate's choice of task, note or order is made; the energy budget with the deficit and the steps catch-up for widgets and the Watch; graph data by top-level folder with links; search over events, chat and health.


## Notes keyboard bar (2026-12-09, late)

Dan sent two pictures with no words: a note app's keyboard toolbar as one long rounded pill of format icons (strike through, highlight, code, quote, comment, link, list, numbered list, task, indent, outdent, a wrench) with the active one lit in purple, and a separate round "hide keyboard" button at the right. Read as "make the Notes keyboard bar like this" (my reading, not his words). Done in `ScreenPhoneNotes`: a scrolling pill with task, list, numbered list, heading, bold, link to a note, link, quote, indent, outdent, highlight, strike through, code; the active tool lit in the accent colour (purple is banned); a round button hides the keyboard and replaces Done. Left out: the comment mark and the wrench. New icons `fmt-*` and `kbd-down` are in `source/build.py`. Not yet reviewed (round 9, card "Notes: the keyboard bar"). The Tasks and Calendar keyboard bars are unchanged; asked on the card.

A third picture followed, again with no words: the start of the same toolbar (undo, redo, brackets, a page, a tag, a paper clip, H, B, I). Read as: these tools, in this order. The bar now runs undo, redo, link to a note, tag, attach, heading, bold, italic, strike through, highlight, code, quote, link, list, numbered list, task, indent, outdent. Left out: the page icon (meaning not clear), the comment mark, the wrench. Tags and attachments in a note are new to the design; nothing else about them is drawn.

Dan then said: "On mobile I have all these tools on the note in obsidian". The bar now has all 21, in Obsidian's order, including embed a note (the page icon), comment (the percent mark) and the wrench (arrange the bar). The wrench's list, tags and attachments are not drawn beyond their buttons.


## Dan's review, round 9 (2026-12-09), and what was done

- **An open note** (`ScreenPhoneNoteOpen`): approved.
- **From Chat into voice** (`ScreenPhoneChatToVoice`): approved. Voice continues the chat: "Yes". Dan: "chat and voice shares the same session, there is only one session".
- **Calendar pages with the tighter bar:** approved. Calendars button: "Fine in the bar".
- **Time zones:** "I do not need time zones". Removed from the card and from the design.
- **Calendars:** "Right now i only have one google calender, i have a few others, and a shared icloud calendar. can that be added, it not possible, not add the calendars function." Checked in the code: possible, but not there today. Jarvis uses only `/calendars/primary/events` and holds only the `calendar.events` permission; listing other Google calendars needs one more permission and a new approval from Dan; iCloud has no connection (CalDAV with an app-specific password on the server, or iOS on the phone only; not decided, asked in round 10). The list is redrawn grouped by account (Google, iCloud, Jarvis) with "read only" and Add an account. Not yet approved.
- **Notes keyboard bar:** not answered on the page; Dan answered in chat that he has all the tools in Obsidian, so all 21 are in. Still on the review page.


## Dan's review, round 10 (2026-12-09), and what was done

- **Calendars list** (`ScreenPhoneCalendarMore`): approved. Google's other calendars with one more permission: "Fine". **The shared iCloud calendar: "Through the server"** (decided): the backend reads it over CalDAV with an app-specific password Dan creates at Apple, so desktop and Jarvis itself see it too.
- **Notes keyboard bar** (`ScreenPhoneNotes`): approved, "Good".
- **Same pill on the Tasks and Calendar keyboards:** "Yes, same style". Done in `ScreenPhoneTasks` and `ScreenPhoneCalendarEdit`: the word and icon tools sit in the pill, and Add or Save is an accent button with round ends beside it. Not yet approved (round 11). Keyboards on other pages (search fields and the like) are unchanged.


## Dan's review, round 11 (2026-12-09), and what was done

- **Pill keyboard bar on Tasks and on Calendar:** both approved.
- **Tasks swipe:** "Swipe from right to left should be done, and the other from left to right so opposite of what you have." Done: right to left is Done; left to right is Tomorrow, Priority, Delete (Delete at the far edge; a full swipe deletes with Undo, which is a guess and asked in round 12). Notes and the Health lift records keep their swipes.

## Dan's review, round 12 (2026-12-09)

- **Tasks swipe directions** (`ScreenPhoneTasks`): approved. A full swipe from left to right deletes with Undo: "Fine" (decided). The review page has nothing waiting.


## Review round 13 (2026-12-09): the unconfirmed iPhone cards

Dan: "Yes, add them". On the review page: Notifications, First run, Permissions, States, Settings More. Before putting them up: `ScreenPhoneStates` had the Notes tabs and Search at the top; they are now in the floating bar. `ScreenPhonePages` (the early Health overview with tabs at the top) is marked superseded by the four approved Health cards and is not on the review page. Settings sub-pages (Models, Account) still have a back arrow at the top left, as in the approved Settings card; a swipe from the edge also goes back.


## Dan's review, round 13 (2026-12-09), and what was done

- **Notifications:** which break through a Focus: "Good". Face ID on Send: "No, just send" (done; Factory approvals from widgets and Live Activities still ask for Face ID, not raised). "All looks good just the app icon should be centered vertically": done for every notification row.
- **First run:** approved. Lock again after: "30 min" (done).
- **Permissions:** approved. "Skip it, just show the iPhone question": the sheet from Jarvis before the microphone question is gone; only the iOS question is shown. The screen that lets him choose notification kinds at the start is kept (my reading: it is a choice, not a "why" sheet); asked in round 14.
- **Empty, offline and failed:** approved; old numbers stay, dimmed: "Good".
- **Settings, short pages open in place:** approved, "Good".

## Dan's review, round 14 (2026-12-09)

- **Notifications** (icon centred, Send without Face ID) and **Permissions** (the iPhone question alone): both approved. He did not answer the question about the notification kinds screen at the start, so it stays as approved with the card.
- Every iPhone and Watch card in the design system has now been reviewed by Dan. The review page has nothing waiting.


## The rest of the design (2026-12-09, late)

Dan: "draw the rest. i want to complete the entire design now". Done, none of it reviewed yet (review round 15):

- **`ScreenPhoneNoteFind`:** Find in note, Properties, and the wrench's list for arranging the keyboard bar.
- **`ScreenPhoneNoteInsert`:** Tag, Attach, Link to a note. Embed a note and Comment are described in its README, not drawn.
- **`ScreenPhoneCalendarMore`:** third phone, the event box in Month.
- **Graph, light theme:** seven folder colours for light, in `source/graph2.js` (`LIGHTC`) and as `--gk-1` to `--gk-7` in the stylesheet: #D86916, #028EF0, #621107, #112182, #141110, #0E6303, #638779. Checked with the dataviz validator, all pairs, on #f6f3ee: colour-blind separation 9.7, normal vision 18.1, all at least 3:1 against the page. As on dark, the lightness band and chroma checks knowingly fail (People is a neutral). The graph now follows the page's theme by itself.
- **Tinted app icon:** `logo/final2/png/icon-tinted-1024.png` (the dark icon in greyscale on black, for iOS to colour). Preview of all variants: `logo/final2/icon-tinted-preview.png`. Not seen on a device.
- **Light theme:** the cards changed on 2026-12-09 were looked at in the orange light theme (Graph, the note cards, Calendar, Tasks, Chat into voice, Notifications, Permissions). Nothing was broken. Other themes and the Watch were not looked at.

**Still not design work but not made:** native orb and Graph for iOS and watchOS; logo as SVG and the Windows icon files (the desktop builder made its own from the PNGs).


## Dan's review, round 15 (2026-12-09), and the last pieces

- Approved: `ScreenPhoneNoteFind` (Properties: "Good"), `ScreenPhoneNoteInsert` (Attach: "Good"), the event box in Month, the Graph's light colours on desktop and iPhone, and the tinted app icon.
- Tinted icon: "Great but i need a red also". Made `logo/final2/png/icon-red-1024.png`: the same mark in red on the dark tile. Dan: "No need to show me the red." My reading: a red alternative app icon; not confirmed what it is for.
- Dan: "IF anything else needs to be drawed do it now and add it". Drawn, not reviewed (round 16): `ScreenPhoneNoteEmbed` (an embedded note, a comment, attachments in a note) and `ScreenPhoneCalendarAccounts` (a read-only event, choosing a calendar among many, adding iCloud with an app password).
- **Left undrawn on purpose:** the Windows sign-in screen (the desktop app has one and the desktop builder owns it); step 1 of Add an account (a choice of Google or iCloud); full-screen picture view; the Watch in the light theme (the Watch is always dark).


## Dan's review, round 16 (2026-12-09): the design is complete

- Approved: `ScreenPhoneNoteEmbed` and `ScreenPhoneCalendarAccounts`. A reminder on a read-only event: "Keep it".
- Every iPhone and Watch card has now been reviewed and approved by Dan. The review page is empty. What is left is building.


## Audit of this file against everything Dan wrote (2026-12-09)

Dan: "Can you doble check that everything that i have said is captured?" and "this includes animations transistiosn and stuff that is not visible in images." A separate reader went through every message he wrote and this whole file.

- Missing and now added: his original brief and interview answers (top of this file).
- Stale text corrected in place: the orb rules (they bind the new orb), the Windows row in the voice plus menu, time zones on desktop, "Personal calendar only", the Health widget list, the open questions list, the old flat Search graph, the small orb on light, tasks in the Graph, and four "NOT yet approved" headings.
- Small things now recorded: the swipe pills exist "to prevent it from being so square". Do not design what the data cannot support ("just clarify so we dont design somthing that is not possible"). The logo is for "the IOS app and windows app". The logo's motion trail ("like the orb came from motion into its place") was dropped when the new orb became the logo; Dan approved the new logo without it.
- Motion: every statement Dan made about movement and behaviour was found in this file. What was missing is one place that lists every transition with its timing. That is now `MOTION.md` beside this file and the Motion card in the design system.
- Dan has said nothing about haptics or sound.


## Windows app: Dan's changes written back (2026-12-09)

The Windows app is built and Dan is happy with it. He and the desktop builder changed things after the design was drawn. Dan: "i dont want to lose my changes, then we should write back into the sdesign system." The app wins where he changed it on purpose.

- The builder's list is `WINDOWS-CHANGES.md` in its notes folder: `C:/Users/danaakesen/AppData/Local/Claude-Data/claude_pzs8sxrjxfjjc/side-session-notes/local_1c4e874a-9f94-45d7-8f92-8bfe55916bb9/`. It has 17 changes Dan asked for, 13 choices that were the builder's, cards not checked, and things with no card. **It is only reliable from the calendar drag work onward**; changes made earlier on Home, Chat, Settings, Health, Factory, Usage and Status may be missing. The audit in `ORCHESTRATOR-PROMPT.md` has to find those.
- Written into the cards as words, in a section "Changed in the Windows app" (`source/gen_windows.py`, which must run last; use `source/all.sh` for the whole build): Graph, Search, Chat, Trace, Calendar week and day, the event editor, the navigation rail, voice, Home.
- Changed in the drawing too: the Graph's search (`graph2.js`): zoom stops at 1.45, the rest dims less, a link is lit only when both ends match. This also applies on iPhone.
- **Redrawn 2026-12-09 (later the same day) from the built app's own code:** tool activity without borders and Thinking as three dots (`ScreenChatDesktop`, `Message`, both widget cards), the Graph's zoom buttons, Reset, resize handle and the one-third results with a note preview, the rail with Proactive and its expanded form (`NavRail`; every desktop card now has the bell in the rail), the event editor's normal-size title, resize bars on the selected calendar event. New card `ScreenProactiveDesktop`: the Proactive page, with the title bar and its Update button and the rail button in the page header. Checked in orange dark and light. Dan has not reviewed these drawings; they copy what he already uses.
- **Still only in words:** the rail button in the header of the other desktop cards, calendar drag-to-create, generated HTML views in the app's theme, the close question. The event editor still shows a time zone chip that Dan dropped.
- **No card at all:** the browser panel, generated HTML views, the close question. Coming and not designed: whatever the desktop app shows when it takes over pc-bridge (a confirmation before acting, a wake indicator, "Jarvis is acting on your PC").
- To fix in the app, not in the design: the Graph still uses the dark folder colours on the light theme; orb states connecting, reconnecting, error and off are never set.

- Dan, later on 2026-12-09: Windows is not part of the orchestrator's job ("I finishing that here in the builder"). `ORCHESTRATOR-PROMPT.md` now covers iPhone and Watch only. Stylesheet additions for these redraws sit just before the marker `/* Phone app shell */` in `source/parts/01-css.txt`, because the phone generators cut the file from their own markers.


## Rounds 17 and 18 (2026-12-09): camera and live video on iPhone, approved

Dan: "Two things are missing from the iPhone design and need drawing": the camera for taking a picture, and live video. Two new cards, `ScreenPhoneCamera` and `ScreenPhoneLiveVideo`. Dan: "Perfect approved".

Build sessions were already working from this skill, so these cards changed nothing else: no existing card, no token, not bundle.css, not motion.md. Each card carries its own styles in its preview, its own Motion section, a "Differs from" section (the newer card wins) and a "Needs from the shared layer" section that a builder must read.

Camera (`ScreenPhoneCamera`):
- "Whole screen": the picture fills the screen. "Buttons overlay the picture."
- "Photo should be added to the caht. so i can write first before sending. for voice is just sendt": from Chat or Home the photo waits in the composer; from voice it is sent at once.
- Lens choice and flash: "Keep both".

Live video (`ScreenPhoneLiveVideo`):
- "The video should be small/mdeium preview in the top right that can be expanded, to this size, and there should be a switch camea button."
- "Make the small preview a bit bigger": 132 by 176 points.
- "I also need the switch camera from front to back on on both video and camera": it is on the camera, on the small preview, on the expanded video and in the plus sheet.
- "All buttons should've lay the preview in both small and big": no row of buttons under the video.
- No title on the video, only a Live mark: "Video alone".
- Voice minimised while the camera is on: "Keep it on, bar says Camera on".
- Enable video from Chat's plus: "Start voice with camera on".
- The orb does not change for the camera; the line under it adds "Camera on".

This replaces what `ScreenVoicePhone` says about video ("a window like any other; in view, Close reads Stop camera"): video is a floating preview, not one of the windows. The preview sits in the top right against the rule "nothing to press at the top", on Dan's instruction.

Approved as drawn without a separate answer: the Light button, and that the small preview can be dragged aside when it covers a corner of a window. Other guesses are listed at the end of each card's README.

## Composer lights, ring buttons, live icons and the voice bar in the composer's place (2026-12-10)

Decided by Dan for all platforms (#2343, and the iPhone side of #2335), first built in the Windows app and then written back here. It replaces "Composer light and waiting text shimmer" above for the composer light only; the text shimmer stays.

- **Two lights on the composer's border,** in the theme's accent and second accent. Idle: opposite each other, a 20 s lap, half strength. Focused or typing: the accent on the bottom edge under the caret, the second accent on the top edge above it; longer as typing gets faster, a ripple per key, back to the left on a new line. Working: both lap in 3.6 s, drifting apart and together. Where they overlap, a pale tint of the accent (ink 34 % into the accent, 26 % in light themes), not white. Send: a short burst and ripples.
- **The trailing button is always a ring with no fill.** Voice and Send wear the accent; Voice keeps the platform's own voice icon with a small idle animation on its bars. Stop is a red ring with an ink square; the red is fixed in every theme.
- **Reduce Motion:** no travelling lights; the focused composer gets a plain focus-coloured border.
- **iPhone:** the idle lap runs only on screen and stops under Low Power Mode, like Reduce Motion; typing, working and send feedback stay. Home's composer is the same component as Chat's.
- **Status icons loop instead of pulsing:** Replying or Speaking a five-bar meter, Thinking a dot with two dots in orbit, Listening rings going out, Connecting an arc that grows and shrinks. The Working wrench stays as it is.
- **Apple Watch:** the idle and working laps and the ring buttons, with no caret mode.
- **A minimised voice call replaces the composer** on Home and in Chat (#2335). The bar shows the state, the timer, the caption line, Mute and End; the composer is hidden for the call and comes back when it ends. No typing during a call and no keyboard button on the bar (Dan, 10 Dec). This replaces "a bar above the composer" and "the composer still works while voice is on" in `ScreenPhoneChatExtras`.

Changed in this skill: `Composer` (a working preview of the lights), `bundle.css` (the lights, the ring, the live icons, the voice bar in the composer's place), the composer markup in every card that shows it, the state line of the voice cards, both motion files, and the cards' READMEs. Pictures not redrawn are marked in `index.md`.

## Apple Watch: session first (#2949, 2026-12-29)

Dan: "It start directly in the session... scrolling a bit reveals the session messages. So simply and easy with a keyboard left and mic right. I like that. But also som how want to be able access more of Jarvis." and "Taking the orb should start the liv voice mode." `ScreenWatchApp` is now the session, live voice and the Today and Health pages; `ScreenWatchFaces` is the Modular Ultra face, the Smart Stack and the iPhone briefing widget. Home, Start a chat, Factory, food and the pages list are gone from the Watch.
