# Widget

A panel the user owns: they can rename it, move it, resize it and remove it. Home is built from widgets.

- **At rest** it looks like any panel. Nothing extra is drawn.
- **Hover or keyboard focus** shows the grip (move), the pencil next to the title (rename) and the options menu.
- **Rename** with the pencil or a double-click on the title. Enter saves, Esc cancels. An empty title falls back to the default name.
- **Edit mode** (`is-editing` on an ancestor) shows every control on every widget, adds the resize corner and swaps the options menu for Remove.
- Sizes snap to a 12-column grid: `--w` is the column span, `--h` the height.
- The freshness mark and the widget's own controls stay in the header, right of the title.
