# Jarvis motion and behaviour

Everything in the design that a still picture cannot show: what moves, when, how fast, and what a gesture does. One place, so a builder does not have to find it card by card. Each card's own description still holds the detail; where the two differ, Dan's quoted words win, then the card.

Written 2026-12-09 after Dan asked: "this includes animations transistiosn and stuff that is not visible in images." Dan has seen most of this as stills and as live previews in the browser, not on a device. Timings marked *guess* were chosen by Claude and never discussed.

## What Dan asked for

- Interview: motion should be **expressive**, with "ambient motion and depth".
- "Why retire glow and backgorund motion, i like that." Card glow and background motion stay, small.
- Factory: "I want motion on this and next gen ui."
- Graph: "crazy nice grafics and motion."
- Voice: the orb is "very much alive", with "transitions, animations, and motions that change based on the state".
- Composer: "animation based on state. Subtle when inactive and a bit more when in focus ... something not everyone else has."
- He has said nothing about haptics or sound. None are designed. Use the platform's defaults and add nothing.

## Rules for all motion

1. **One speed setting.** The profile setting `motionScale` (0 to 2, default 1.1) multiplies every duration below. 0 means still.
2. **Reduce Motion always wins.** With the system setting on, or `motionScale` 0: nothing travels, nothing loops. A change of screen is a plain cross-fade, a state is shown at once, the orb and the Graph are still pictures of their state.
3. **Motion never delays work.** A send, a save or a session start happens at once; the animation runs beside it.
4. **Three durations** cover ordinary interface changes: fast 120 ms (hover, press, a switch), base 200 ms (a menu, a row opening, a fade), slow 420 ms (a panel or a screen). Moves between two screens run 300 to 500 ms.
5. **One default curve:** `cubic-bezier(.2, .8, .2, 1)`, quick out and soft landing. No shake (Dan on the orb: "Error should not move side to side in that shake"). Ordinary interface changes do not bounce (*guess*). One exception that is already built and stays: the Windows widget's fold opens with a spring and a modest overshoot, which Dan asked for (`apps/windows/design/motion.md`).
6. **Things come from where they were pressed.** A menu rises from its button, an editor opens at the row or event, the orb grows out of the Voice button, Search grows inside the bar. Nothing slides in from an unrelated edge.
7. **A shared element does not move.** The composer stays exactly where it is between Home and Chat.
8. **Ambient motion is small and slow** and stops when the window is not visible. On iPhone, Low Power Mode stops ambient loops as Reduce Motion does (the composer's idle lap); feedback to what you do (typing, working, send) stays.

## Always running (ambient)

| What | Where | Motion | Period |
|---|---|---|---|
| Background motion | page, behind the panels | a faint dot grid drifts | 60 s |
| Card glow | each panel | still; a corner light and a short line on the top edge | none |
| Composer lights | Home and Chat composer | two lights on the border, the accent and the second accent: opposite each other at half strength when idle; under and over the caret while typing, longer as typing gets faster, a ripple per key; lapping and drifting apart and together while Jarvis works. Only while the composer is on screen; on iPhone not at all under Low Power Mode when idle. See `Composer` | 20 s lap idle, 3.6 s working |
| Text shimmer | text that is waiting or running: tool lines, "Starting session", a working task's activity | a band of the accent colour passes through the letters. Text only, never a background (Dan: "the tekst of tool calls or tekst that is in place wait for update") | 1.8 s |
| Live dot | "live" status, a working task | pulses | 1.4 s |
| Live icons | Chat and Voice status in progress | loop instead of pulsing: Replying or Speaking a five-bar meter, Thinking a dot with two dots in orbit, Listening rings going out, Connecting an arc that grows and shrinks (the Working wrench is unchanged) | 1.1 to 2.6 s |
| Voice button | the composer's trailing button while it is Voice | its bars breathe slowly, each at its own pace; rests on Send and Stop | 2 to 3 s |
| Skeleton | data still loading | a light passes over the placeholder bars | 1.4 s |
| Caret | every field shown in use | blinks | 1 s |
| Factory lines | Factory floor | a light runs along the finished part of a line; the stretch after a working token flows; the token pulses | 1 to 2 s |
| Graph | Notes, Graph | the cloud turns slowly | one turn in about a minute |
| Orb | voice, widget | see the orb section | per state |

## Moves between screens

| Move | What happens | Time | From |
|---|---|---|---|
| Home to Chat, desktop | Widgets and header fade and sink a little. The composer does not move. The message leaves it as a bubble and rises into the thread. The rail's selection moves to Chat. "Starting session" is the first tool line. Back to Home restores the scroll position. | 200 ms fade, about 400 ms in all | Dan: "The page should nicely animate into the chat page while it start the session" |
| Home to Chat, iPhone (type and send) | Home content moves up and fades, the thread comes in from below, the composer stays. | about 400 ms *guess* | Dan: "if i type it should animate to the chat page" |
| Chat or Home to Voice, iPhone | The orb grows out of the Voice button and rises to its place. Messages slide up a little and fade. The field and the navigation sink under the bottom edge. The four voice buttons come up last. End reverses it. Chat and voice are one session; the first caption is the last thing said in Chat. | about 500 ms | Dan: "if ipress voice it should animated to the voice page"; approved card `ScreenPhoneChatToVoice` |
| Chat to Voice, desktop | The composer leaves; the orb, captions and four round buttons take the stage. | about 420 ms *guess* | Dan: "transition into the voice mode when you click the voice button" |
| A settings page, iPhone | Comes in from the right with a back arrow. Short pages open in place under their row. | system push | approved |
| A note opening, iPhone | System push from the list; the bar changes to Back, pin, More. | system push | *guess* |

## iPhone navigation

- **Bottom navigation:** three icons, no background; page content fades out behind them.
- **More:** the page behind blurs and a wheel of titles rises from the navigation. The title in the middle is biggest; the ones above and below get smaller and fainter (Dan: "a rolling effect where the selected item is bigger"). It opens in the middle of the list. Drag down to close.
- **Pin a page to the bar:** press and hold a title. It lifts as a full tile with a border and shadow. As it is dragged toward the bar it shrinks and the title closes up, and at the bar it becomes the icon (Dan: "the more you move towards the button it shrink ... and the dock it turns into the icon").
- **Remove from the bar:** long-press an icon in the bar; a small minus appears on it.
- **Floating bar:** tabs, toggles and Search float above the navigation; content scrolls behind (Dan: "make it float so content goes behind").
- **Composer (Home and Chat, one component):** the lights follow the caret while typing and come to rest there a few seconds after the last key, when the frame loop stops. Reduce Motion: still lights and a plain focus-coloured border on the focused composer.
- **Voice minimised:** the voice bar takes the composer's place; the composer comes back when the call ends. No typing during a call.
- **Search from the bar:** the bar itself becomes the field. Tabs fade and slide out to the left, the magnifier moves to the left end, the caret appears, the keyboard rises and the bar rides on top of it. Close reverses it. You stay on the page you were on. 250 ms *guess*.

## Lists and editing (iPhone)

- **Swipe a task right to left:** Done. **Left to right:** Tomorrow, Priority, Delete. A full swipe left to right deletes, with Undo for a few seconds. The actions are small round pills with the label under, nothing drawn around them.
- **Swipe a note left:** Pin and Delete; a full swipe deletes, with Undo.
- **Tap to edit:** a task or an event opens where it is. In a list the row grows in place (base, 200 ms); in Week and Month a box opens at the event (above it when the event is low on the screen).
- **Hold to create** (Calendar): hold an empty time; a new event appears with handles and a small box for the title.
- **Drag to move** (Calendar): hold an event until it lifts, then drag. It snaps to 15 minutes; the new start time shows at the left edge and the old place stays as a dashed outline until release. Dragging to a side edge moves to the next day or week.
- **Menus** (More in a note, plus in Chat, Attach, tag and link suggestions): rise from their button, as tall as their rows. Nothing dims behind a menu. A sheet (Calendars, Move to folder, Properties) dims the page and rises from the bottom.
- **Keyboard bar:** rides on the keyboard; the round button at its right end hides the keyboard.
- **Find in note:** typing searches at once; previous and next scroll the note so the current match is in view.
- **Undo toasts** stay a few seconds (5 s *guess*) and then leave.
- **Saving:** a change is saved when made; the header's "Saved 09:41" updates. On a failed refresh the old numbers stay, dimmed.

## Desktop

- **Composer:** the app opens with the composer focused; typing anywhere goes to it. The trailing button is Voice until there is text, then it changes to Send: the old icon leaves upward as the new one rises (base, 200 ms). Content scrolls behind the composer, which is slightly transparent.
- **Send:** the ring gives one burst (scale 1 to 1.7, fading, 600 ms) and five ripples run along each edge into the button (480 ms, staggered 45 ms).
- **Panel titles:** a small pencil appears on hover; click to rename in place.
- **Edit layout:** an Edit button puts the page in edit mode, where widgets can be resized, moved, added and removed, then Save. A widget follows the pointer while dragged and the others make room (base).
- **Voice windows:** when Jarvis shows something, a pane slides in from the right (540 px) and the orb, captions and buttons move left to stay centred. Windows have no frame. Captions off: the orb grows (440 to 540 px).
- **Factory:** tasks show on the line from the moment they start, and move along it as stages finish.
- **Widget:** drag the orb or the top bar to an edge; it snaps there and remembers the place per screen.
- **Calendar:** drag on the grid to create; the event editor is a large dialog.

## Voice windows on iPhone

- Captions on: a window comes in front of the orb; the orb stays behind it, dimmed and blurred, still moving.
- Captions off: the orb moves up and shrinks (320 to 216 points) and the window takes about half the screen.
- Swipe sideways between windows; dots show the position; Close closes the one in view.
- Plus is a sheet from the bottom; closed windows of this session are under one expandable "Windows" row.

## The orb (`source/orb2.js`)

Dan's rules: "significant movement when speaking, less when acting, and more calm when listing and thinking." "Speaking is to agressive" (so speaking is strong but not violent). Thinking should look like "connect docs, researching, finding stuff, pulling info". Acting should feel like "something is getting done". "mute, should not change it, its muting my mic." "you are using the pulse and circular effect to much, there should be other effects as well." Listening: no spikes or lines coming out.

| State | How it moves | Amount |
|---|---|---|
| Idle | slow turning, soft core | least |
| Listening | matter flows inward toward the core; reacts to the voice | calm |
| Thinking | threads run from the shells to the core, a searching arc | calm |
| Acting | sparks fire in patches on the same body | medium |
| Speaking | a wave bends the rings in time with the speech | most |
| Error | stands still, a dark sector, critical colour. No shake. | none |
| Muted | not a state. The orb stops reacting to the voice; the Mute button is lit and the state line says "Microphone muted". | unchanged |

- Moving between states is a blend over about a third of a second: speed, streak length, core light and ring order all travel to the new values. Never a cut.
- With Reduce Motion it is a still picture of the state.
- Small places (widgets, Live Activities, Watch, first run, logo) use stills of the orb, not the live one.
- The live orb exists only as JavaScript on a canvas. Native versions for iOS, watchOS and Windows have to be built from it.

## The Graph (`source/graph2.js`)

- **At rest:** turns slowly.
- **Drag** (mouse or one finger) turns it; it starts turning by itself again 2.5 s after you let go.
- **Zoom** (wheel or pinch), 0.6 to 6 times. Labels come out on the nearest points from about 1.3 times. The dust that is only there for looks fades away between 1.15 and 2.25 times, so what is left when zoomed in is real (Dan: "zoom it also, that shoul drevewal labels on the nodes and slowly hight the fake ones"). The thresholds are *guesses*.
- **Search:** the cloud turns to where most matches are and zooms in; matches elsewhere travel to the front at the same pace, pulling their links with them; everything else dims. Clearing the search sends them home. (Dan: "move the matches in front, so nodes move on sync, but keep lines and relations".) Results show in the right panel on desktop; the field stays fixed under the graph.
- **Tap a point:** its card opens with folder, links and Open; the search stays in the bar.
- **Reduce Motion:** no turning; a search cross-fades to the result.
- Not tried with real touch.

## Watch, widgets, notifications

- **Watch Home:** scroll with the crown through what matters now; the pages are the last part of the same list. A button at the top starts a chat.
- **Watch composer and buttons:** the idle and working laps of the composer lights and the ring buttons (Voice, Send, Stop), with no caret mode. Built for Chat in `WatchComposerLights`; Chat and Voice use `WatchMotion`, which reads the same durations and Reduce Motion rule as the iPhone.
- **Smart Stack:** Up next rises by itself before an event.
- **Live Activities:** a running Factory task and a voice session. No travel or driving activities.
- **Dictate** (widget, Control Centre, Action button): opens a small dialog to write or dictate and send; Jarvis decides whether it is a task, a note or an order.
- **Notifications:** hold one to answer; Send sends at once, without Face ID. Everything Jarvis did itself arrives as "Done for you" with Undo.
- **Lock:** the app locks again after 30 minutes.

## Not designed

- Haptics and sound.
- Pull to refresh (use the system's).
- Landscape on iPhone.
- How a chart animates when its period or type changes (*guess*: values cross-fade in base time; axes do not jump).
