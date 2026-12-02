# Attached spring reveal

The owner requested a persistent edge attachment and an expressive, nonlinear
rest-to-hover transition. These choices refine the selected Seamless Fold;
they do not add window content or service integration.

## Research applied

- [Fluent 2 motion](https://fluent2.microsoft.design/motion): use motion to explain
  continuity and hierarchy. An entrance should arrive quickly and slow into
  place; uniform speed feels mechanical.
- [Motion transitions](https://motion.dev/docs/react-transitions): physical
  springs use stiffness, damping and mass, retaining velocity when redirected.
  Use separate transitions for spatial movement and opacity.
- [Material motion](https://m3.material.io/styles/motion/overview/how-it-works):
  spatial springs can overshoot; effects such as opacity should stay bounded.

## Implementation

The row uses stiffness 540, damping 32 and mass 0.85. This gives quick pickup,
a modest overshoot, then a controlled settle. Collapse uses 620 / 42 / 0.85
to return promptly without a second bounce. These are local tuning choices,
not values prescribed by the sources.

Options appear individually from nearest to farthest from the orb, 140 ms
apart after a 60 ms lead-in. Each 110 ms opacity reveal completes before the
next starts, replacing the earlier nearly simultaneous 30 ms ripple. Their
translation/scale spring remains 650 / 31 / 0.65. Keyboard focus reveals its
option immediately; reduced motion removes travel and delay.

A shared width MotionValue drives the row and its SVG chrome. CSS anchors the
orb-facing edge independently of row overshoot; a separate spring now moves the
orb 32 px from its recessed rest position into the previous expanded position.
The outline is the union of
the row and the curved attachment, painted once with a matching inset mask.
No opacity animation hides the attachment. Top/bottom reach follows the header
position, including the existing bottom-edge lift on click.

Earlier, before the recessed-orb change, headless Chrome at 1000 x 800 measured
width growing from 64 toward 412 px,
peaked at 422.11 px, and settled at 412 px by about 515 ms. Orb displacement
was 0 px on all four edges, and attachment opacity stayed 1. These are renderer
measurements, not native monitor or GPU performance guarantees.

See [QA](../design-qa.md) and the actual
[interaction recording](qa/2026-11-16/attached-spring-reveal.webm).

## Individual option feedback

Each action uses its own finite response: a pencil tilt and ink stroke, a check
reveal, or a short dot ripple. Icons grow 12% and lift 1 px; labels lift 1 px.
Pressing compresses the icon to 95% and lowers the contents 1 px. The ink stroke
belongs inside the note icon, not under the label. Hover does not add a block
background; selected views retain their existing selection surface.

These effects live on children, so they cannot override the sequential entrance
on the button. Hover and visible keyboard focus share the same treatment.
Fast crossings cancel/reset the effects, with no queues or perpetual animation.
Both reduced-motion controls remove travel and drawing delays, showing static
artwork with a subtle surface response. See the actual
[hover recording](qa/2026-11-16/action-hover-microinteractions.webm).

## Recessed orb and default Chat

The full 64px row height now matches the orb's structural rim, superseding the
52px inset rail. Its horizontal edges continue directly into the orb; tangent
bridges remove intersection notches at top/bottom docking. Rest retracts 32px
toward the edge, exposing approximately two thirds of the orb. Hover restores
the old expanded position. A fixed edge trigger retains hover while it moves.

A fresh reveal defaults to Chat. After the 620ms option sequence, the body grows
from the header and its contents move down from a clipped -16px offset. An
explicit orb click opens immediately or closes the whole widget. Pending default
opening is cancelled on leaving, dismissal, section choice, More or drag; closing
the body alone does not schedule another reveal. Explicit close suppresses hover
reopening until pointer exit. Reduced motion removes travel and sequencing, and
the renderer subscribes to live OS preference changes.

Glass stops are 44–56% opaque, with a soft local readability gradient under header
content. Text/icons retain their opacity. This is alpha transparency, not desktop
blur. [Current interaction recording](qa/2026-11-16/orb-toggle-auto-chat.webm).

## Centered orb and persistent reveal (owner correction)

This supersedes the stacked top/bottom header and all end-mounted orbs. The orb remains the center of the row throughout expansion; on side docks its center moves inward with the growing surface. Top/bottom width expansion follows the initial 180ms orb travel. The four actions appear individually, 140ms apart, from the inner pair outward (Tasks, Chat, Notes, More). Chat follows the sequence at 620ms on side docks and 820ms at top/bottom.

Pointer exit and outside clicks no longer cancel or collapse a reveal; native blur no longer dismisses it. Explicit selection, More, close, Escape or dragging can interrupt the sequence. The bottom body grows upward from its row, with mirrored content entrance. PanelBorder draws a complete neutral rounded outline over 850ms with easing [0.22, 1, 0.36, 1], settling to 32% opacity by 1050ms. The stroke follows actual animated dimensions and stops after opening. Reduced motion uses a complete static outline.

For authored motion graphics and video deliverables, follow the owner-requested [Remotion skill](https://www.remotion.dev/docs/ai/skills). Live hover/click animation uses Motion/CSS so input can interrupt it immediately.

## Detached frame and paired border fronts

The expanded attachment now retracts over 240ms after a 280ms lead-in. WidgetBorder uses two mirrored angular reveals clipped to the complete outer rim. The fronts begin after 450ms, travel for 950ms and meet opposite the header; bottom docking mirrors the direction. The orange line settles to 80% opacity. Reduced motion removes detachment travel and drawing delays. This supersedes the inner neutral outline and persistent expanded attachment. Selection retains label weight and aria-selected without a tile fill.
