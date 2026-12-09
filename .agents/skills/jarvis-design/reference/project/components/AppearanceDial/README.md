# Appearance

Each setting is one row: its name, one line saying what it changes, the control, and the value. The preview beside it changes as you drag, so nobody has to guess what a toggle does.

| Row | Stored key | CSS property | Range |
|---|---|---|---|
| Density | profile `density` | `--jv-density` | compact .8, cosy .9 (default), standard 1, spacious 1.15 |
| Card glow | `card-glow`, `card-glow-color` | `--jv-glow` | off, primary, secondary, custom colour |
| Background motion | `background-motion` | `--jv-bgmotion` | off 0, on 1 |
| Corners | profile `radius` | `--jv-radius` | 0–24 → 0–1 |
| Gradient | `gradient` | `--jv-gradient` | 0–100 → 0–1 |
| Glass | `glass` | `--jv-glass` | 0–100 → 0–1 |
| Frost | `frost` | `--jv-frost` | 0–100 → 0–1 |
| Motion | profile `motionScale` | `--jv-motion` | 0–2 |

Defaults: Gradient 85, Glass 48, Frost 60, Corners 24, Motion 110, Density cosy.

- Gradient never lights the page. It scales three small things: the fade under area charts, the primary button and the card glow.
- Glass and Frost act on layers that float over content: menus, the command palette, tooltips, sticky table headers and the iPhone tab bar.
- Card glow is a corner-sized light and a short line on the panel's top edge. Background motion is a faint dot grid, not a light field. Both stop when Motion is 0 or Reduce Motion is on.
- "Cosy" (.9) is a new density step. The app stores three today, so it needs a fourth value or a number.
