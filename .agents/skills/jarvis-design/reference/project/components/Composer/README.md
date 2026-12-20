# Composer

The message input on Home and in Chat, on every platform: plus, the text, dictation and one trailing button, in one row that floats over the page (`.jv-dock`). Home and Chat use the same component; it does not move between them. Decided by Dan on 10 Dec (#2343): two lights on the border, a trailing button that is always a ring, and live icons for work in progress. The preview works: type, send, stop, and switch Reduce Motion and Low Power.

## The lights

Two lights travel along the composer's edge: the theme's accent (`--accent`) and its second accent (`--accent-2`). One line runs around the edge, clockwise from the start of the top straight; every place and length is in percent of that line, so the same numbers fit any width. The corners are circular so the lights stay on the edge.

| State | When | What the lights do |
|---|---|---|
| Idle | not focused, no text, nothing running | Opposite each other, one lap in 20 s, half strength. |
| Focused or typing | the field has focus or text | The accent sits on the bottom edge under the caret, the second accent on the top edge above it. They follow the caret quickly (about 0.12 s). They get longer as typing gets faster (11 to 20 % of the edge). Each key sends four short ripples out from the caret, two on each edge; they reach further when typing is fast. A new line sends two wide ripples back to the left as the lights return there. |
| Working | a reply or a tool runs | Both lap in 3.6 s as one band that drifts apart (up to half a lap) and back together every 4.2 s. |
| Send | the moment a message leaves | The ring gives one burst (scale 1 to 1.7, fading, 0.6 s) and five ripples run along each edge into the button. |

- **Where they overlap,** one pale tint of the accent covers the overlap (`--jv-mix`: the ink mixed 34 % into the accent, 26 % in light themes, in OKLab). The two colours are never drawn through each other and the overlap is never white.
- **The drawing:** each light is a dash of six layered segments that fade towards its ends, over a blurred glow layer (blur 4, stroke 5, at 55 % of the light in dark themes and 32 % in light themes). The line is 1.5 px.
- **Changes of state never jump.** A state names where the lights should be; they follow by the short way round. A fast move stretches a light into a short comet.
- **The model is shared.** `ComposerLights.swift` (iPhone, in JarvisCore, tested) and `composer-lights.mjs` (Windows, tested) hold the same geometry and timing; the preview's script is a copy. Change one, change all three.

## The trailing button

Always an outlined ring with no fill: a 28 pt circle, 1.5 pt stroke, inside the 44 pt touch target on iPhone. The icons share one cell; when the slot changes, the old icon leaves upward and the new one rises into place (10 pt, scale 0.7, `--jv-base`).

| Slot | When | Ring | Icon |
|---|---|---|---|
| Voice | no text, nothing running | accent (`--accent-ink`) | the platform's voice icon with a small idle animation on its bars: the five-bar meter on Windows and here, the SF `waveform` with its bars lit in turn on iPhone |
| Send | there is text (also while a reply runs: it steers); on iPhone also while dictation is listening or writing the words down | accent | up arrow; during iPhone dictation it stops listening and sends once the transcript arrives, and is busy and disabled until then |
| Stop | a reply runs and the field is empty | the stop red (`--critical`), the one colour that is the same in every theme | a small square in the ink colour |

With the field focused the ring has a 3 pt halo in `--accent-soft` (not on Stop). Disabled: 40 % opacity.

## Motion settings and battery

- **Reduce Motion, or the motion dial at 0:** no travelling lights and no ripples. The lights stand still in a position that names the state (idle: the accent at 30 % of the width on the bottom, the second accent at 70 % on the top; working: both near the middle; focused: at the caret), and the focused composer gets a plain border in the focus colour (`--focus`).
- **The motion dial** scales every duration here, like the rest of the app.
- **Low Power Mode (iPhone):** the idle lap stops, as with Reduce Motion; the caret, working and send feedback stay.
- **Only on screen.** The lights run only while the composer is visible and the app is in front. On iPhone the frame loop stops whenever nothing moves: off screen, in the background, still states, and a few seconds after the last key while the lights rest at the caret.

## Live icons

Work in progress is shown with a small icon that loops instead of one that pulses (`.jv-live`, 16 px, the accent; 14 px in the voice state line and the minimised voice bar):

| Status | Icon |
|---|---|
| Replying, Speaking | a five-bar level meter, each bar at its own pace |
| Thinking | a dot with two dots in orbit |
| Listening | rings going out from a dot |
| Connecting, Opening, Reconnecting | an arc that grows and shrinks as it turns (Reconnecting in the caution colour) |

The Working wrench in the tool line is not a live icon and stays as it is. With motion off each rests as a plain icon.

## During a voice call

A minimised voice call replaces the composer: the voice bar stands where the composer was, and the composer comes back when the call ends. There is no typing during a call. A call that ends or fails by itself while minimised brings the composer back with a "Voice stopped" notice above it. See `ScreenPhoneChatExtras`.

The lights' frame loop stops while the composer is covered (a sheet, the sidebar, search), and the calm idle lap runs at no more than 30 frames a second; typing, work and the send burst run at full rate. Only a real send gives the send burst: handing the draft to Chat from Home's plus menu does not.

## Per platform

- **iPhone:** `JarvisComposerBar` (Home and Chat), `JarvisComposerLights`, `JarvisComposerTrailingButton` and `JarvisLiveIcon` in the app; the geometry in `JarvisCore/Chat/ComposerLights.swift`.
- **Windows:** `ComposerDock` and `composer-lights.mjs`; `LiveIcon` for the live icons.
- **Apple Watch:** the idle and working laps and the ring buttons, with no caret mode (there is no text field with a caret). Built in `apps/ios/Watch/WatchComposerLights.swift` and `WatchComponents.swift`; the edge path is a copy of the iPhone `JarvisComposerLights` because that lives in the iPhone target.
- **Windows widget:** its compact composer (`.jv-composer`) has the ring button; its lights follow the app's composer when the widget is built.
