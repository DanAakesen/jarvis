# Widget motion

How the Windows widget moves and the sources behind the tuning. Live hover and
click animation uses Motion springs and CSS so input can interrupt it
immediately. The values are local tuning choices, not values the sources
prescribe. The code is in `apps/windows`: `src/App.tsx`, `src/DockAttachment.tsx`,
`src/WidgetBorder.tsx`, `src/styles.css` and `shared/state.mjs`.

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
| `rest` | The orb alone, retracted 32 px toward the screen edge. |
| `hover` | The option row (Notes, Tasks, Chat, More) without a panel body. |
| `open` | The row and a panel body for the selected section. |

Clicking the orb opens Chat. Clicking it again collapses the widget to `rest` in
Orb only mode or to `hover` in Mini bar mode. Escape closes the More menu, then
the panel body, then the row in Orb only mode. Choosing the open section again
closes its body. Pointer hover does not reveal the row, and pointer exit,
outside clicks and window blur do not collapse it.

## Row

The row is 64 px high. Its width is 64 px at rest and 412 px with the options
shown; the open panel is 484 px wide unless the user has resized it. The work
area can reduce any of these. One `surfaceWidth` value drives the row, the
options, the orb's centring and the SVG outline, so they stay in step.

- Expansion springs with stiffness 540, damping 32 and mass 0.85: a quick
  pickup, a modest overshoot, then a controlled settle. `surfaceWidth` clamps
  the overshoot to 16 px past the target and to the room the work area leaves.
- Collapse to 64 px uses 620 / 42 / 0.85 to return promptly without a second
  bounce.
- The orb's retraction (32 px at rest, 0 when the row shows or while dragging)
  and the row's vertical position use a nearly critically damped spring,
  440 / 39 / 0.9, so they settle without overshoot.

## Options

Options appear one at a time from the inner pair outward: Tasks, Chat, Notes,
then More. Each starts 16 px toward the orb at 86% scale and springs into place
(650 / 31 / 0.65). Opacity has its own 110 ms ease-out transition (90 ms when
hiding) so it never overshoots. The first option waits 45 ms on side docks and
115 ms on top and bottom docks, and each later one 55 ms more. Springs overlap
their tails, yet the controls still arrive in sequence. Keyboard focus reveals
an option immediately.

## Panel

Opening the panel commits its final layout once. A 360 ms translate and
clip-path animation (`cubic-bezier(.18, .84, .24, 1)`) then reveals it from the
row's footprint, so text and glass are not resized every frame. Panel content
activates after the opening frame has painted. The reveal is skipped while
resizing or dragging.

Inside the panel, a section change fades the content in over 260 ms
(`cubic-bezier(.16, 1, .3, 1)`) from 16 px above, or 16 px below for a bottom
dock, and out 6 px upward. The More menu fades in over 160 ms from 6 px above at
97% scale.

## Glass, attachment and border

The row's glass fill runs from 44% to 56% opacity over a local readability
gradient, and is fully opaque while the panel is open; the stops change over
260 ms. This is alpha transparency, not desktop blur.

The row and the attachment share one fill and rim, so overlapping shapes never
leave a seam. When the row shows, the attachment retracts over 240 ms
(`cubic-bezier(.22, 1, .36, 1)`) after a 280 ms lead-in, leaving a closed
floating frame. It returns over the same 240 ms, without the lead-in, when the
widget rests.

Two mirrored orange border fronts (`WidgetBorder`) start at the centre of the
header-side edge, run around both sides and meet at the centre of the opposite
edge over 550 ms (`cubic-bezier(.2, .7, .3, 1)`). Their opacity holds at 75%
until 65% of 900 ms, then fades to nothing. The cue is finite and replays when
the mode, the section or the voice state changes.

## Individual option feedback

Each option has its own finite response on hover and visible keyboard focus:

- Every icon grows 12% and lifts 1 px, and its label lifts 1 px. Pressing
  shrinks the icon to 95% and lowers the icon and label 1 px (80 ms).
- Notes: the pencil tilts 9° and an ink stroke draws inside the icon (320 ms
  after a 70 ms delay).
- Tasks: the check mark draws (380 ms).
- Chat and More: three dots ripple in turn (420 ms each, 65 ms apart).

Hover adds no background block; the selected option uses label weight only.
These effects live on child elements, so they cannot override the sequential
entrance on the button. Fast crossings reset them, and nothing queues or loops.

## Reduced motion

Reduced motion applies when the OS preference or the app's Reduce motion device
setting is on, and in the browser preview when its review toggle is set. The
renderer subscribes to live OS preference changes. It removes spring travel,
option delays, the panel reveal and the attachment retraction. Section and menu
transitions take no time or travel. The border fronts are drawn at once and fade
over 120 ms. Option feedback shows static artwork without tilt, drawing or dots.

## Authored motion graphics

For authored motion graphics and video deliverables, follow the owner-requested
[Remotion skill](https://www.remotion.dev/docs/ai/skills).
