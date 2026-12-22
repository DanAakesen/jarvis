---
name: jarvis-design
description: The approved Jarvis design system for the Windows desktop app, the iPhone app and the Apple Watch app. Use before building, changing or reviewing any screen, component, animation, icon, chart or widget in apps/windows, apps/ios or the Watch targets. It holds every approved screen as a live HTML reference with a description and a picture, the tokens, the motion rules, the orb, the Graph and the logo. Skip for backend-only work and for apps/web.
---

# Jarvis design

Apply the [Product Constitution](../../../docs/product-constitution.md) across the complete interaction. Choose the medium that serves the intent. Check that speech, chat and visuals complement each other, that actions stay attached to the right object and that returning preserves context. Preserve accessible alternatives. If an approved screen breaks the wider journey, flag the conflict and recommend a correction before changing the design.

The owner, Dan, approved this design screen by screen in December 2026. Your job is to build what is drawn, not to design. Where the design is silent, follow the nearest drawn pattern and say in your report what you chose.

This skill replaces `docs/ui/style-guide.md` and the look described in `.agents/skills/product-ui/SKILL.md` wherever they differ (glass, neural background, the old orb and navy and amber are gone). The working method in `product-ui` (complete interactions, states, accessibility, checks) still applies.

## Hard rules (Dan's, never break them)

1. No purple or violet and no cyan, anywhere. The only exception is a colour Dan picks himself in the Custom theme.
2. No large gradients. Pages and panels are flat, one colour.
3. Small, refined, professional. Dense where there is data. Nothing oversized, nothing decorative.
4. No one-sided colour borders: no coloured stripe on one edge of a card, row, tile or event.
5. No emoji. No placeholder or invented data in the product: show real data, a dash, or an honest empty state.
6. As little text as possible; one title per panel.
7. iPhone: nothing to press at the top of a page. Tabs, toggles and search float in a bar above the bottom navigation. The header holds only the title and passive information. Home and Chat keep one magnifier in the header, and Home adds one Edit button beside it (#2689).
8. Calendar and Notes replace Apple's apps: full create, edit and delete, inline editing, repeats.
9. Health: a session has no list of exercises; nutrition exists only on days he logged. Do not draw what the data does not have.
10. No travel or driving Live Activities.
11. Everything follows the theme (Orange default, Red, Teal, Blue, Custom; each in dark and light, equal quality) and the appearance settings.
12. The web app (`apps/web`) is out of scope.

## What is in `reference/`

| Path | What it is |
|---|---|
| `index.md` | Every card by platform, with its title, picture and whether it is superseded. Start here. |
| `project/README.md` | The system in one page: rules, themes, type, layout, appearance settings. |
| `project/tokens.json` | Colours per theme, type, spacing, radius, shadow, sizes. |
| `project/components/bundle.css` | The one stylesheet behind every preview. The exact values. |
| `project/components/<Card>/README.md` | What the card is, how it behaves, Dan's words quoted, and which parts are guesses. |
| `project/components/<Card>/preview.html` | The live reference. Open it in a browser. It shows orange dark. For another theme set `data-theme` on the `<html>` element, for example `orange-light`, `red-dark` or `teal-light`. |
| `pictures/<Card>.jpg` | The card in the orange dark theme, 1408 wide. For a quick look and for comparing your result. |
| `motion.md` | Everything a picture cannot show: transitions, timings, gestures, the orb per state, the Graph in the hand. |
| `assets/orb2.js`, `assets/graph2.js` | The approved orb and Graph as canvas JavaScript. The behaviour to match. |
| `assets/logo/` | App icons (dark, light, tinted, red) and the mark from 16 to 1024 px, PNG only. |
| `decisions.md` | The full history of Dan's decisions, with his words. Long. Search it; do not read it whole. |

## How to build a screen

1. Find the card in `reference/index.md`. If the note says superseded, use the card it points to.
2. Read the card's `README.md` in full. Lines marked as guesses are not Dan's decisions: build them as drawn, but they may change.
3. Look at `pictures/<Card>.jpg`, then open `preview.html` and read its markup and the matching rules in `bundle.css` for sizes, spacing, radii and colours. Do not estimate from the picture.
4. Read the parts of `motion.md` that touch the screen.
5. Build with the app's shared tokens and components. If a token or component is missing, add it to the shared layer, never as a one-off in the screen.
6. Use the app's real data. The previews use made-up content. If the screen needs data the backend does not give, stop and report it; do not fake it and do not change the design.
7. Build every state the card shows (loading, empty, error, stale, offline) and both dark and light.
8. Compare your result with the picture at the same size, in dark and light, and fix what differs. Say in the report what you could not match and why.

## Translating to each platform

The previews are HTML and CSS. They are the specification, not the code to ship.

- **Windows (`apps/windows`, Electron and React):** the CSS can be carried over closely. Class names in `bundle.css` start with `jv-`.
- **iPhone and Watch (`apps/ios`, SwiftUI):** read sizes in CSS pixels as points. Use native controls and system behaviour (push navigation, sheets, swipe actions, the keyboard) wherever the card does not draw its own. The bottom navigation, the floating bar, the More wheel and the keyboard bars are custom and must match the cards.
- **Fonts:** Geist for text, Geist Mono for IDs, paths, hashes and log times. Figures are tabular.
- **The orb and the Graph** exist only as JavaScript. A native version must match their behaviour in `motion.md`; compare side by side with the preview. Small places use the still mark from `assets/logo/`, never a live orb.
- **Motion:** every duration is multiplied by the `motionScale` setting, and Reduce Motion always wins. See `motion.md`.

## When something is unclear

- Dan's quoted words win, then the card's description, then the preview, then the picture.
- If two cards disagree, the newer one wins; `decisions.md` has the dates.
- If the design is missing something you need, build the nearest drawn pattern, list it under "not in the design" in your report, and leave the decision to Dan.
- Never widen scope to fix the design. Report it instead.

## Known gaps

- The Graph is native on iPhone (`JarvisNotesGraphView`, model in `JarvisCore/Graph`); there is none yet for watchOS or Windows. The orb is native on Windows (`apps/windows/src/orb/filament-orb.ts`) and on iPhone as a component (`JarvisFilamentOrb` in `JarvisCore/Orb`) that only the Voice screen uses so far (Chat, Opening, the gate and the Live Activity still draw the old lattice orb); the Watch draws it in Voice (`WatchFilamentOrb`). The Watch's Home, Start a chat, Chat and Voice are built on the design (`apps/ios/Watch/WatchDesignSystem.swift`, `WatchComponents.swift`); its other screens (Agenda, Tasks, Notes, Menu, Health, Workouts, Lifts, Factory, Nutrition, Body Fat and the Home brief) use the same layer (`WatchPage.swift`, `WatchControls.swift`); its complications and Smart Stack card are built on the design (`apps/ios/Watch/WatchComplicationDesign.swift`), including the still Jarvis orb complication that returns to the glance unless the open page holds unsaved work or a live conversation.
- The logo exists as PNG only (no SVG, no `.ico`).
- Haptics and sound are not designed; use the platform defaults.
- iPhone landscape is not designed.
- The extra calendars (Google calendar list, iCloud through the server) need backend work before their screens can be real.
- The light theme was checked only for the cards changed last; check light on every screen you build.
- The touch behaviour of the Graph has not been tried on a device.
