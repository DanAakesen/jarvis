# Theme picker

Four themes (Orange, Red, Teal, Blue) and **Custom**, each in dark and light.

A theme is two colours: **primary** and **secondary**. Everything else is derived, the same way for the built-in themes and for Custom:

| From | Derived |
|---|---|
| Primary | `accent`, `accent-ink`, `on-accent`, `accent-soft`, `focus`, chart series 1, and the trace of hue in the neutrals |
| Secondary | `accent-2` and its ink, on- and soft variants, chart series 2 |
| Both | Chart series 3 and 4, picked from blue, green, vermilion and amber so they stay apart from your two |
| Neither | `positive`, `caution`, `critical`: fixed in every theme |

- A picked colour is never refused. If it is too light or too dark to read, the system shifts its lightness for text, fills and chart marks and keeps the hue.
- Stored keys: `theme`, `accent`, `accent-secondary`. Custom is "a theme whose two colours you chose".
- Custom accepts any hue. The built-in themes avoid purple and cyan by choice.
- The preview derives the accent and the first two series live. Series 3 and 4 and the neutrals come from the build-time derivation, which is the reference.
