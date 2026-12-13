# Panel

The one container: a flat fill with a hairline edge. Head (title, scope, freshness, actions), body, optional foot (source, coverage).

- Never a gradient, glow or coloured border. `--jv-tint` sets a per-panel fill (the `surface-*` settings).
- One title per panel. The freshness mark (`jv-fresh`, `is-partial`, `is-stale`, `is-failed`) sits in the head and always has words.
- `jv-float` is for layers above the page (menus, palette, tooltips).
