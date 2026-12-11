# Trace

Durations on one shared time axis: check runs, workflow runs, agent attempts. It shows what ran in parallel, what waited and what was slow.

Bar states: `ok`, `run` (hatched, still going), `fail`, `skip`. The duration is written at the row end; the name is on the left.

## Changed in the Windows app (Dan, 2026-12-09)

Dan asked for each of these while the Windows app was built. The drawing above was updated on 2026-12-09 to match, except where a line says it is not drawn.

- In Chat the tool activity is drawn without borders, as one quiet line that opens to a plain list; see `ScreenChatDesktop`. Dan: "lets not do boarders".
