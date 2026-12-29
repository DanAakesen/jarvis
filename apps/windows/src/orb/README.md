# The Jarvis orb

The Windows app draws the filament orb of the Jarvis design system: a hot core of swirling filaments inside a ball of
orbiting streaks, with fine dust at the round edge.

- `filament-orb.ts` is the painter. It is the design system's `orb2.js`, kept line for line, so the two stay one
  picture. Windows adds one thing on top, the **wake** (`OrbFrame.wake`, `orbWake`): about 1.6 s in which the filaments
  gather, the core ignites, they radiate and a light wave crosses before it settles. Without it the drawing is unchanged.
  States: off, idle, connecting, listening, thinking, tool (acting), speaking, reconnecting and error; a change
  of state blends, nothing cuts. Listening has no lines or spikes: bands of light travel inward. Error does not shake.
  Colours come from the theme: `--ink`, `--accent`, `--caution` (reconnecting) and `--critical` (error).
- Under about 52 px the orb drops its guides, and under about 28 px it is close to a glowing dot.
- `JarvisOrb.tsx` puts the painter on a canvas that fills its parent. It stops while hidden, and with reduced motion it
  draws one still picture of the state.
- `ChatOrbStage.tsx` is the voice stage and feeds the orb the live voice level. The widget's mark is
  `src/WidgetMark.tsx`.

The app itself sets idle, listening, thinking, tool and speaking today; the other states are drawn but nothing sets them yet.
The still images of the logo (window, taskbar and tray icons, the title bar and the sign-in screen) are the same orb at
rest and live in [`public`](../../public/README.md).
