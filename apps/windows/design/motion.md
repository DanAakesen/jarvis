# Widget motion

How the Windows widget moves and the sources behind the tuning. Live animation uses Motion springs and CSS so input can
interrupt it immediately. The values are local tuning choices, not values the sources prescribe. The code is in
`apps/windows`: `src/App.tsx`, `src/design/widget.css`, `src/chat/OrbReply.tsx` and `shared/state.mjs`.

## Research applied

- [Fluent 2 motion](https://fluent2.microsoft.design/motion): use motion to explain
  continuity and hierarchy. An entrance should arrive quickly and slow into
  place; uniform speed feels mechanical.
- [Motion transitions](https://motion.dev/docs/react-transitions): physical
  springs use stiffness, damping and mass, retaining velocity when redirected.
  Use separate transitions for spatial movement and opacity.
- [Material motion](https://m3.material.io/styles/motion/overview/how-it-works):
  spatial springs can overshoot; effects such as opacity should stay bounded.

## States

| Mode | Shows |
| --- | --- |
| `rest` | The mark alone, on the screen edge. |
| `hover` | The mini bar: the mark, the ask field, dictation, Voice, Notes, Tasks and More. |
| `open` | The top bar (mark, Chat, Notes, Tasks, More, expand, fold) and the body of the selected tab. |

Clicking the mark opens Chat. Clicking it again, or the fold button, folds the widget to `rest` in Orb only mode or to
`hover` in Mini bar mode. Escape closes the More menu, then the body, then the bar in Orb only mode. Pointer hover does
not open anything, and pointer exit, outside clicks and window blur do not fold it.

## One surface

One drawn surface sits under all three shapes: a disc at rest, a pill for the mini bar and a panel when open. The parts
on it are placed by the window geometry. The mark is 56 px at rest, 40 px in the mini bar and 36 px in the top bar; its
size and place change over the fast token time. The mini bar and the top bar are 48 px high.

- The bar widens with a spring of stiffness 540, damping 32 and mass 0.85: a quick pickup, a modest overshoot, then a
  controlled settle. `surfaceWidth` clamps the overshoot to the room the work area leaves.
- Folding to the mark uses 620 / 42 / 0.85 to return promptly without a second bounce.
- The bar's position along a side edge uses a nearly critically damped spring, 440 / 39 / 0.9, so it settles without
  overshoot.

## Panel

Opening the panel commits its final layout once. A 360 ms translate and clip-path animation
(`cubic-bezier(.18, .84, .24, 1)`) then reveals it from the bar's footprint, so text is not resized every frame. Panel
content activates after the opening frame has painted. The reveal is skipped while resizing or dragging.

Inside the panel, a tab change fades the content in over 260 ms (`cubic-bezier(.16, 1, .3, 1)`) from 16 px above, or
16 px below for a bottom dock, and out 6 px upward. The More menu fades in over 160 ms from 6 px above at 97% scale;
while it is open the body behind it dims.

## Working and replies

While Jarvis works or waits for an answer, the ring of the folded widget warms to the accent with a small glow. The open
widget shows no ring: the thread says what is happening.

A finished reply shows in a card beside the resting mark or under the mini bar. Beside the mark it folds away after five
seconds; hover or focus pauses the countdown. Under the mini bar it stays until it is dismissed or answered.

## Reduced motion

Reduced motion applies when the OS preference or the app's Reduce motion device setting is on, and in the browser
preview when its review toggle is set. The renderer subscribes to live OS preference changes. It removes spring travel
and the panel reveal, and tab and menu transitions take no time or travel.

## Authored motion graphics

For authored motion graphics and video deliverables, follow the owner-requested
[Remotion skill](https://www.remotion.dev/docs/ai/skills).
