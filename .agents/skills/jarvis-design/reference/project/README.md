# Jarvis Design System

One system for the Jarvis Windows desktop app, iPhone app and Apple Watch app. The web app is out of scope.

## What it is

Small, refined and professional. A neutral, flat interface where colour is spent on data. Screens are dense because the product has a lot to show, and every figure on them is one the apps already have.

## Hard rules

1. **No large gradients.** The page and every panel are flat, one colour. A gradient appears only in small places with a job: the fade under an area chart, a few percent on the primary button.
2. **No purple and no cyan.** Not in themes, accents, charts or states.
3. **Colour is for data and for the one primary action.** Surfaces, borders and text are neutral. The theme accent marks the primary action, the selected item and the first data series.
4. **Hairlines first.** Panels are separated by a 1pt neutral line and a barely visible shadow. No coloured borders. Card glow is allowed because it is small: a corner-sized light and a short line on the top edge, and it can be switched off.
5. **Show the data honestly.** Units on every figure. Axes on every chart. A missing value is a dash or a gap, never a zero. Every panel says how fresh and how complete its data is. Nothing derived is shown unless something computes it (there is no sleep score, training load, budget or rate limit in the data today).
6. **State is never colour alone.** Status is an icon and a word. A delta has an arrow and a number.
7. **Words only where needed, and then plain.** One title per panel. Labels name the thing; buttons say what happens.

## Themes

Four themes plus **Custom**, each in dark and light, equal in quality: **Orange** (default), **Red**, **Teal**, **Blue**. A theme is two colours, primary and secondary; everything else is derived (see Theme picker). Blue replaces Violet. The second colour of each theme is no longer cyan: Orange and Red pair with blue, Teal and Blue pair with amber.

Surfaces carry only a trace of the theme hue. Chart colours are a separate, validated set: each theme's series colours are chosen so neighbours stay distinguishable for colour-blind readers, and sit in a fixed order (`data-1` to `data-5`, with `data-4` and `data-6` neutral). Four hues is the limit; beyond that, group into "Other".

`positive`, `caution` and `critical` are reserved for state and are never used as a series colour.

## Type

Geist for everything, Geist Mono for IDs, hashes, branches, paths and log times. Figures are tabular. Sizes are small and few: 20 for a page title, 13 for panel titles and tables, 24–32 for the figures that lead a tile or panel, 11–12 for axes and captions.

## Layout

- **Desktop**: a 52pt icon rail, a page header (title, freshness, period, actions), then panels on a 12pt grid. A KPI strip first, charts in the middle, tables at the bottom.
- **iPhone**: the same panels stacked, 44pt touch targets, the system tab bar.
- **Watch**: black ground, one figure and one graphic per screen.

## Components

**Core**: Panel, Widget, Button, Icon button, Segmented and tabs, Chip / status / delta / freshness, Toggle and checkbox, Slider, Field, Composer, Navigation rail, Tab bar, Command palette, Toast, Empty / loading / error.

**Data**: KPI tile, Time series, Bar chart, Sparkline, Data table, Heatmap, Bullet meter and split bar, Trace, Delivery rail, Event log, Service health, Day timeline, Task row, Message.

**Settings**: Theme picker, Appearance.

## Appearance settings

Every stored setting still works. What changed is what Gradient, Glass and Frost touch.

| Setting (stored key) | What it changes now |
|---|---|
| `theme`, `accent`, `accent-secondary` | Accent and the first two chart colours. Surfaces stay neutral. |
| `gradient` 0–100 (default 85) | Strength of the fade under area charts, on the primary button and of the card glow. Never a background. |
| `glass` 0–100 (default 48), `frost` 0–100 (default 60) | Transparency and blur of layers that float over content: menus, the command palette, tooltips, sticky table headers, the iPhone tab bar. |
| `card-glow`, `card-glow-color` | Kept, refined: a corner-sized light and a short top-edge line on each panel. Off, primary, secondary or a custom colour. |
| `background-motion` | Kept, refined: a faint dot grid drifting slowly behind the panels. |
| `surface-page`, `surface-card`, `surface-control`, `surface-selected`, `surface-field` | Map to `page`, `surface`, `fill-control`, `fill-selected`, `fill-field`. |
| `surface-next`, `-activity`, `-schedule`, `-training`, `-steps`, `-sleep`, `-nutrition`, `-calendar`, `-agenda` | Per-panel fill through `--jv-tint`. Flat colour only. |
| profile `density` | Row height and padding: compact, cosy (default, new), standard, spacious. |
| profile `radius` 0–24 | Corner scale on panels and controls. |
| profile `motionScale` 0–2 (default 1.1) | Speed of transitions; 0 is still. Reduce Motion always wins. |
| `app-icon`, `opening-screen` | Unchanged; not yet redesigned. |


## Motion

Everything a still picture cannot show (what moves, how fast, what each gesture does, the orb per state, the Graph in the hand) is in one place: **`MOTION.md`**, next to this file. Read it before building any screen. In short: one speed setting (`motionScale`, 0 to 2) scales every duration; Reduce Motion always wins; three durations (120, 200 and 420 ms) and one curve, `cubic-bezier(.2, .8, .2, 1)`; no bounce and no shake; things come from where they were pressed; motion never delays work.

## Not designed yet

- **The signature element** (the orb's replacement) is deliberately left out. It comes back once the rest is settled. Voice, the opening screen and the app icon wait for it.
- Notes, Tasks, Calendar, Search, Service status, Settings and the Factory board and releases views have components but no full screen yet.

## About the previews

- Numbers in the previews are sample data. The fields, units, enums and states are the apps' real ones.
- Charts are drawn by a small script inside each preview so they can be hovered and sorted. Products draw the same anatomy natively.
- Icons are stand-ins. Use SF Symbols on Apple platforms and Phosphor on Windows.
- **Show all the data there is.** Home shows Factory, spend and service status, and Health shows resting heart rate, HRV and VO₂ max, although the apps do not show them there today. The same goes for every screen still to be designed.
