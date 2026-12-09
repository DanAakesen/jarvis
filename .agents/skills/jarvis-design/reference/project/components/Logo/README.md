# Logo: the filament orb, at rest

The Jarvis logo is the orb itself, held still in its resting state: a hot core of filaments inside a ball of orbiting streaks, with fine dust at the round edge. It is one picture with the live orb, so the logo and the voice screen are the same thing.

Dan asked for it on 2026-12-09 with a reference picture ("I would like something like this for the orb and logo"), approved the direction and the states the same day, and then asked for it to "feel more round like 3d" instead of a spiral; this is the rounder version. It replaces "the orb, arriving" (the particle sphere with a trail, chosen 2026-12-08), which stays in `design-system-build/logo/final/`.

- **Files:** `design-system-build/logo/final2/png/` in the repository: the mark on dark and on light from 16 to 1024 px, and app icon tiles from 120 to 1024 px. PNG only so far: no SVG master, no `.ico`, no tray icons. Those must be made before the build uses it (the orb is drawn by `source/orb2.js`, so an SVG can be exported from the same code).
- **Sizes:** 64 px and up are drawn at their own size. 48 px and below are the 128 px drawing scaled down and strengthened.
- **Colour:** streaks in the theme's primary colour, the core a hotter mix of it. Never purple, violet or cyan.
- **Clear space:** one sixth of the mark's box on every side.
- **Do not:** put a ring or frame round it, rotate or mirror it, or add a shadow.

Weak points: at 16 to 24 px it is a small glowing knot, not a readable orb. The light version is weaker than the dark one. Not checked on a real iPhone, in the iOS tinted icon modes, or on a Windows taskbar and tray.
