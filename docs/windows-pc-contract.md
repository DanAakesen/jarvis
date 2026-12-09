# Windows app PC contract

What the Windows desktop app (`apps/windows`) must implement so the backend can serve the PC tools through it instead of `pc-bridge/`. The backend side ships first and is the source of truth: `apps/backend/src/core/windows-pc.ts` (channel, routes, limits), `apps/backend/src/pc-bridge/bridge.ts` (commands, validators, result shapes) and `apps/backend/src/core/browser-agent.ts` (`browser_do`). If this file and the code disagree, the code wins and this file is a bug. Issue: [#2279](https://github.com/DanAakesen/jarvis/issues/2279). Removing the bridge is [#2280](https://github.com/DanAakesen/jarvis/issues/2280) and starts only after the app serves everything below.

The model-facing tool names and inputs do not change: `pc_open`, `pc_close`, `pc_media`, `pc_active_window`, `pc_clipboard_read`, `pc_clipboard_write`, `pc_browser_tabs`, `pc_browser_snapshot`, `pc_browser_act`, `pc_act`, `codex_prompt` and `browser_do`. The backend turns each into one or more **commands**. The app only sees commands.

## 1. How the app is recognised

The app opens its one `/now/events` SSE feed as it does today (`x-jarvis-windows-client: <lease uuid>`, no `Origin` header). To serve PC commands it adds one request header:

```
x-jarvis-windows-capabilities: apps,media,clipboard,windows,chrome,wake
```

- Comma-separated names from `apps`, `media`, `clipboard`, `windows`, `chrome`, `wake`. Unknown names are ignored. A missing header, a non-string value or one over 200 characters means no capabilities. The app declares a name only when it fully serves it, and may declare a subset.
- The header is read when the feed connects. To change the list, reconnect the feed.
- The `workspace-ready` event (first frame of the feed) carries `{sessionId, windowsTurnOrigin, windowsVoiceTab, trustedBlobHost?}`. **Every receipt and wake call echoes this `sessionId`.** A receipt with the wrong session is refused (409).
- The app keeps posting `/now/workspace/state` as today. A turn resolves its originating app (`windowsOrigin`) from it, and a command for that turn goes only to that app.
- All calls use the signed-in owner's token. Anyone else gets 403.

| Capability | Commands the app must serve to declare it |
| --- | --- |
| `apps` | `open_app`, `close_app`, `open_folder`, `open_file`, `focus_window` |
| `media` | `media` |
| `clipboard` | `clipboard_read`, `clipboard_write` |
| `windows` | `active_window`, `focus_window`, `uia_snapshot`, `uia_act`, `window_capture`, `click_point`, `scroll_point` |
| `chrome` | `open_url`, `browser_tabs`, `browser_snapshot`, `browser_act`, and hosting the Chrome extension (section 6) |
| `wake` | reporting wakes (section 8) |

A tool needs these capabilities; the backend uses the app only if it declared **all** of them for the call, else it uses the bridge (section 3).

| Tool | Needs |
| --- | --- |
| `pc_open` with `target: url` | `chrome` |
| `pc_open` with another target, `pc_close` | `apps` |
| `pc_media` | `media` |
| `pc_active_window` | `windows` |
| `pc_clipboard_read` | `windows`, `clipboard` |
| `pc_clipboard_write` | `clipboard` |
| `pc_browser_tabs`, `pc_browser_snapshot`, `pc_browser_act`, `browser_do` (Chrome) | `chrome` |
| `pc_act`, `codex_prompt` | `windows`, `apps`, `chrome` |

`pc_act` and `codex_prompt` need all three because they open an app, read the active window and may use Chrome in one task. `codex_prompt` has no command of its own: the backend composes it from `open_app` (Codex) and the `pc_act` commands.

The app serves commands in widget-only mode too: nothing needs the Chat view or the panel, only the running feed (section 9).

## 2. Command channel

**Frame (backend to app).** SSE event `windows-pc` on `/now/events`:

```json
{ "id": "6f1c7a3e-0b52-4c35-9a50-1d6e0f6c2a11", "command": "open_url",
  "arguments": { "url": "https://example.com/" }, "expiresAt": 1767225615000 }
```

| Field | Type | Rule |
| --- | --- | --- |
| `id` | uuid | Echo it in the receipt. |
| `command` | string | One of the commands in section 5 to 8. |
| `arguments` | object | Exact shape per command. The whole `{command, arguments}` envelope is at most 128 KiB. |
| `expiresAt` | epoch ms | The command's deadline, 15 s after the backend sent it. **Refuse (do not run) a frame that is already expired or more than 30 s ahead.** |

**Cancel.** SSE event `windows-pc-cancel` with `{ "id": "...", "cancel": true }`. Stop the command if it has not acted yet. No receipt is needed; a late receipt is answered 409.

**Receipt (app to backend).** `POST /now/windows/pc/:id/receipt`, JSON, at most 1,200,000 bytes, exactly one of `result` and `error`:

```json
{ "sessionId": "<from workspace-ready>", "result": { "opened": true } }
{ "sessionId": "<from workspace-ready>", "error": "not_found" }
```

| Status | Meaning |
| --- | --- |
| 204 | Accepted. |
| 400 | Both or neither of `result` and `error`, or a bad body. |
| 403 | Not the owner. |
| 409 | Unknown, already answered, cancelled, expired or foreign id, or the wrong `sessionId`. Do not retry. |

Limits:

- A `result` is at most 128 KiB, except `window_capture` (section 7). The backend checks each result against the exact shape of its command. **A result with an extra key, a missing key, a wrong type or a value outside the stated range is dropped and the model is told the action may not have happened.** Send exactly the shapes below.
- At most 16 commands are pending at once; the backend refuses more with "Jarvis on the PC is busy".
- The backend waits 15 s per command. Answer sooner for anything that is not a deliberate wait. On disconnect the backend tells the model that the action may not have happened.
- Run commands one by one for the same window or tab. Different commands may overlap.

**Error codes.** `error` is exactly one of these. Any other value is rejected (400).

| Code | Use for | Model hears |
| --- | --- | --- |
| `not_allowed` | The app refuses the action by its own rules (section 4). | "Jarvis on the PC refused that action." |
| `browser_off` | The Chrome automation setting in the app is off. | "Chrome browser automation is off in the Jarvis app settings on the PC." |
| `paused` | Control is paused in the app (section 10) and the command is a control action. | "Jarvis control is paused in the Jarvis app on the PC. Resume it there to act on the PC." |
| `too_large` | Clipboard text over 20 KiB (`clipboard_read` only). | The clipboard is too large to read. |
| `blocked` | A sensitive field or control, or Chrome not in front for a keyboard action. | The action was blocked to protect sensitive data. |
| `stale` | The snapshot is older than 30 s, replaced, or the foreground window or app changed. | The page or window changed; take a new snapshot. |
| `covered` | A browser element is covered by another element. | The element is covered. |
| `not_found` | App, window, folder, file, VS Code, Chrome or tab is missing, or the Chrome extension is not connected. | The target was not found. |
| `failed` | Anything else. | "Jarvis on the PC could not complete that command." |

## 3. Transition: which side serves a call

The switch is made by the capability header and nothing else (no setting, no flag).

1. The backend picks the Windows app when it is connected for the owner **and** declared every capability the tool needs. With a `windowsOrigin` on the turn, only that app qualifies; the backend never swaps it for another PC. Without one, the app that connected last and qualifies is used.
2. Otherwise it uses the bridge exactly as before, if the bridge is connected.
3. Otherwise every PC tool gives the same refusal: **"Jarvis is not open on the PC (the desktop app is not connected and the PC bridge is offline)."** After #2280 the second half of that sentence goes.

The choice is made once per tool call and a call never switches transport halfway, because snapshot ids belong to one transport. A `paused` answer from the app is a refusal and never falls back to the bridge. If both are connected and the app declares a capability, the app serves it. So **do not declare `chrome` while the bridge still owns the Chrome host pipe** (section 6), and do not declare `wake` while the bridge's wake word is on (section 8).

## 4. What the backend enforces and what the app must refuse on its own

The backend validates every call before it sends a frame, on both transports. These rules do not change. The app must **also** refuse them (reply `not_allowed`, or `blocked` for sensitive data), so a bug or a spoofed frame cannot loosen them. The app never loosens a rule.

| Area | Rule |
| --- | --- |
| Gmail | No computer access to Gmail, in Chrome or in any window. |
| Edge | Websites always open in Chrome. Never open Edge or the default browser. `open_app` with Edge, `msedge` or `microsoftedge` is refused. |
| URLs | `http` or `https` only, at most 2048 characters, no control characters, a host is required, no user info (`user:pass@`). |
| Repo paths | `open_folder` and `open_file` take a path relative to `C:\Repo`: 1 to 512 characters, no control characters, none of `: * ? " < > \|`, no leading `/` or `\`, at most 16 segments, no empty, `.` or `..` segment, no segment ending in `.` or a space, no reserved device names (`CON PRN AUX NUL COM1-9 LPT1-9`). The resolved target must be inside `C:\Repo`, must exist and must not pass through a reparse point (link or junction). |
| Window title | `focus_window`: exact title, at most 200 characters, no control characters, no leading or trailing space. |
| Key sequences | 1 to 4 chords, each at most 32 characters. Modifiers `Ctrl`, `Alt`, `Shift`, `Win` only. A key is one printable ASCII character `!` to `~`, `F1` to `F12`, or one of `enter tab escape esc space backspace delete insert home end pageup pagedown` and the four arrow keys. `Win+L` and `Ctrl+Alt+Delete` are always refused. `Alt+F4` needs `closeIntent: true`. Delete and `Ctrl+Enter` need confirmation (section 11). Keys are sent only to the foreground window the snapshot belongs to. |
| Typed text | `type_focused` text is 1 to 4096 characters with no control characters, no `\d{3}-?\d{2}-?\d{4}`, no run of 4 to 8 digits and no Luhn-valid number of 13 to 19 digits. In the browser, `type` text over 4096 characters or text that looks like a secret is `blocked`. |
| Sensitive controls | Never type into, and never report the value of, a field whose name or type is password, passphrase, passcode, one-time code or password, verification code, security code, OTP, credit or debit card, card number, CVV, CVC, SSN, social security, passport, national id, driver's licence or tax id, or whose name contains `\d{3}-?\d{2}-?\d{4}` or `\d{4,8}`. Reply `blocked`. A snapshot reports such a field's value as an empty string. |
| Destructive controls | A click or type on a control whose name matches `\b(send\|sending\|delete\|deletion\|pay\|paid\|payment\|purchase\|post\|posting\|push\|pushing\|overwrite\|overwriting)\b` (case-insensitive) is not done unless the frame has `confirmed: true` (section 11). |
| Snapshots | One snapshot per window or tab at a time. It lives 30 s. A newer one replaces it. A frame with an old, unknown or other-window `snapshotId`, or after the foreground window or application changed, is `stale`. |
| Clipboard | Write: at most 20 KiB and no NUL. Read: over 20 KiB is `too_large`. The backend redacts secrets in what it reads. |
| `close_app` | The name needs at least 2 characters (else `not_allowed`). Skip the app's own process and `Program Manager`. Ask windows to close normally (`WM_CLOSE`), never kill. At most 10 windows. |
| Paused | Section 10. |
| Frame lifetime | Refuse an expired frame. |

The backend also keeps the goal rules and the before and after foreground-window checks around `pc_act`, `pc_clipboard_read` and `codex_prompt`. The app does not need to repeat those, but it must answer `stale` when the foreground window is not the snapshot's.

## 5. Apps, files, folders and URLs (`apps`, and `open_url` under `chrome`)

### `open_app`
- Arguments: `{ "app": string }`, 1 to 128 characters.
- Result: `{ "opened": true, "app": string }` (`app` 1 to 128 characters, no control characters) or, when more than one installed app matches, `{ "opened": false, "candidates": [string] }` (1 to 8 names of 1 to 128 characters each). No match: error `not_found`.
- Behaviour (as the bridge does): fuzzy-match installed apps (Start menu and `shell:AppsFolder`). A packaged app starts through `explorer.exe shell:AppsFolder\<AUMID>`. Then bring its window to the front.
- Example: `{"app":"Spotify"}` gives `{"opened":true,"app":"Spotify"}`.

### `close_app`
- Arguments: `{ "app": string }`. Result `{ "closing": true, "windows": 1..10 }`, or `not_found` when there is no matching window.
- Example: `{"app":"Notepad"}` gives `{"closing":true,"windows":1}`.

### `open_folder`, `open_file`
- Arguments: `{ "relativePath": string }` (section 4 path rules). Result `{ "opened": true }`. Both open in **VS Code** (`Code.exe` in `%LOCALAPPDATA%\Programs`, `Program Files` or `Program Files (x86)`; `not_found` if it is not installed). A path outside `C:\Repo`, a missing target or a reparse point is `not_allowed` or `not_found`.
- Example: `{"relativePath":"example-repo\\docs\\notes.md"}` gives `{"opened":true}`.

### `focus_window`
- Arguments: `{ "title": string }`, exact visible window title. Result `{ "activated": true }`; `not_found` if no visible window has that title, `failed` if Windows refused the focus. Restore a minimised window first.

### `open_url`
- Arguments: `{ "url": string }`. The URL **always opens in Dan's real Chrome**, in a new or existing tab, and the window is brought to the front about 300 ms later.
- Result when the Chrome extension is connected: `{ "opened": true }`. When it is not, open Chrome directly with its executable and answer exactly `{ "opened": true, "note": "Opened in Chrome directly because the Jarvis Chrome extension isn't connected." }`. (The backend also accepts the bridge's older note "Opened in your default browser because the Chrome extension isn't connected." but the app never opens the default browser.) The backend then tells the model it cannot read or control the page.
- Errors: `browser_off` when the extension is connected but the Chrome automation setting is off; `not_found` when Chrome is not installed.
- Example: `{"url":"https://www.example.com/"}` gives `{"opened":true}`.

## 6. Chrome through the extension (`chrome`)

Real Chrome is the default for "open", "go to" and "do this on a site". The app hosts the **existing** Chrome extension and does not need a new one.

### Hosting

| Item | Value |
| --- | --- |
| Extension | `pc-bridge/chrome-extension`, MV3, version 1.0.4, minimum Chrome 136, permissions `alarms`, `debugger`, `nativeMessaging`, `scripting`, `tabs`, `<all_urls>`. It has a fixed `key`, so its id stays `emeeijaopandgohikamdpjajpmkkdlbg`. Reuse it unchanged (when #2280 moves the folder, the key and id must stay). |
| Native host name | `com.jarvis.pcbridge` |
| Manifest | `{ "name": "com.jarvis.pcbridge", "type": "stdio", "path": "<host exe>", "allowed_origins": ["chrome-extension://emeeijaopandgohikamdpjajpmkkdlbg/"] }` |
| Registration | `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.jarvis.pcbridge`, default value = full path of the manifest file. |
| Host | A small relay. Chrome side: stdio frames, a 4-byte little-endian length then UTF-8 JSON, at most 128 KiB. App side: the named pipe `Jarvis.PcBridge.ChromeExtension` (current user only, one instance, the **app is the pipe server**). The host connects with a 3 s timeout. If it cannot, it sends the extension `{"type":"host_unavailable","reason":"bridge_unavailable"}`; the extension then backs off for 5 minutes. |
| One owner | Only one process can own the pipe. **While the bridge runs it owns the pipe, so the app must not declare `chrome` then.** Declare `chrome` only when the app owns the pipe (or the bridge is switched off). |

### Extension messages
JSON in each frame, at most 64 KiB. The extension rejects any extra key. Every request carries a uuid `id`; the reply echoes it.

| Request from the app | Reply `result` |
| --- | --- |
| `{id, type:"list_tabs", offset, limit}` (`limit` 1 to 20) | `{tabs:[{id:"tab_<n>", title, url, focused}], nextOffset}` |
| `{id, type:"open_url", url}` | `{opened:true, focused:true}` |
| `{id, type:"focus_jarvis_tab", url}` | `{opened:boolean, focused:true}` (optional; shows the Jarvis tab) |
| `{id, type:"cdp", tabId:"tab_<n>", method, parameters}` | The Chrome DevTools result. `method` is one of `Runtime.evaluate`, `Runtime.getProperties`, `Runtime.callFunctionOn`, `Runtime.releaseObjectGroup`. The extension validates `parameters` strictly (`service-worker.js`, `validParameters`). |
| `{id, type:"detach", tabId}` | `{}` |

Replies are `{id, type:"result", result}` or `{id, type:"error", error}` with `error` one of `not_found`, `failed`, `not_allowed`, `browser_off`, `blocked`, `stale`, `covered` (pass these on as the receipt `error`). The extension also sends `{id, type:"event", event:"tab_removed", tabId}`. Time limit per extension request: 5 s. The debugger detaches by itself after 30 s idle. The extension attaches the debugger on first `cdp` and the app detaches it after every action, as `BrowserExecutor.cs` does. The old `127.0.0.1:9222` debugging port is **not** part of this contract.

The snapshot and action scripts are the ones in `pc-bridge/Jarvis.PcBridge.Core/BrowserExecutor.cs` (`SnapshotExpression`, `ActionFunction`, `FocusedSensitiveExpression`). The extension only accepts those shapes, so port them unchanged. The app keeps the sensitive, destructive and covered checks.

### `browser_tabs`
- Arguments: `{ "offset"?: 0..5000 }`. Page size 20.
- Result: `{ "tabs": [{ "id": string, "title": string, "url": string, "focused": boolean }], "nextOffset": number | null }`. At most 20 tabs. `id` matches `^[A-Za-z0-9_-]{1,128}$` (use the extension's `tab_<n>`); `title` at most 300; `url` at most 2048; `nextOffset` is `null` or an integer 0 to 5000. `focused` is true for the active tab of the last-focused Chrome window **and** only when its title matches the foreground window title.
- Example: `{"tabs":[{"id":"tab_41","title":"Example Domain","url":"https://example.com/","focused":true}],"nextOffset":null}`.

### `browser_snapshot`
- Arguments: `{ "tabId": string }`. Result: `{ "tabId", "snapshotId": uuid, "title" (≤300), "url" (≤2048), "elements": [{ "index", "role" (≤64), "name" (≤256), "value" (≤128) }] }`. At most 100 elements, `index` runs 0, 1, 2 without gaps, no control characters. Release the previous snapshot of the tab first. Sensitive fields have `value: ""`. Always return all four element keys.
- Errors: `not_found` (tab gone), `browser_off`, `failed`.
- Example: `{"tabId":"tab_41","snapshotId":"2b4e8c2a-5b1f-4d77-8d3e-0a9c8f4a6b10","title":"Example Domain","url":"https://example.com/","elements":[{"index":0,"role":"link","name":"More information","value":""}]}`.

### `browser_act`
- Arguments (regular): `{ "tabId", "snapshotId", "elementIndex": 0..500, "action": "click"|"type"|"select"|"scroll"|"wait", "confirmed"?: boolean }` plus `text` (≤4096) for `type`, `value` (≤512) for `select`, `direction` (`up`|`down`) for `scroll`, `waitMs` (0 to 5000) for `wait`. `confirmed` is only sent with `click`.
- Arguments (keys): `{ "tabId", "snapshotId", "action": "keys", "keys": [string], "confirmed": boolean, "closeIntent": boolean }`.
- Arguments (focused text): `{ "tabId", "snapshotId", "action": "type_focused", "text": string }`.
- Result: `{ "acted": true, "action": <same action> }`, or `{ "confirmationRequired": true, "actionKind": "computer_use", "summary": string }` (summary 1 to 300 characters; valid only for `click` and `keys`, section 11).
- Rules: stale check first (`stale`). `keys` and `type_focused` need the Chrome automation setting on (`browser_off`), the tab in front (title equals the foreground window) and no sensitive element focused (else `blocked`). `type` into a sensitive element or with secret-looking text is `blocked`. Run `wait` for `waitMs` before acting.
- Example: `{"tabId":"tab_41","snapshotId":"2b4e8c2a-5b1f-4d77-8d3e-0a9c8f4a6b10","elementIndex":0,"action":"click"}` gives `{"acted":true,"action":"click"}`.

### Chrome or the app's panel
`browser_do` has a flag `where`: `chrome` (the default) or `panel`. `chrome` uses the commands above. `panel` runs inside the app's own browser panel (section 9, panel channel) and is only for showing a generated view or a page to read. Dan signs in to sites in Chrome, never in the panel. A `panel` call outside a Windows turn is refused by the backend. When Voice shares a panel tab, `browser_do` acts on that shared tab and ignores `where`.

## 7. Windows apps: `pc_act`, `codex_prompt` (`windows`)

The `windows` commands drive other Windows apps (UI Automation). They need the `apps` and `chrome` capabilities as well because the backend can open an app first and switch to Chrome.

### `active_window`
- Arguments `{}`. Result `{ "title": string }` (at most 200 characters, may be empty).

### `uia_snapshot`
- Arguments `{}`. Snapshot the foreground window.
- Result: `{ "snapshotId": uuid, "application": string (^[\p{L}\p{N}_.-]{1,128}$), "elements": [{ "index", "role" (≤64), "name" (≤256) }] }`. At most 100 elements, `index` from 0 without gaps, no control characters. One snapshot at a time, 30 s.
- Example: `{"snapshotId":"9a0c1f4e-7d52-49a3-b1d0-5c2f3e8a7d11","application":"Notepad","elements":[{"index":0,"role":"edit","name":"Text editor"}]}`.

### `uia_act`
- Arguments, one of three forms:
  - `{ "snapshotId", "elementIndex": 0..99, "action": "click"|"type"|"scroll_up"|"scroll_down", "confirmed"?: boolean, "text"?: string }`. `click` and `type` always carry `confirmed`; `type` carries `text`.
  - `{ "snapshotId", "action": "keys", "keys": [string], "confirmed": boolean, "closeIntent": boolean }`.
  - `{ "snapshotId", "action": "type_focused", "text": string }`.
- Result: `{ "acted": true, "action": <same action> }` or `{ "confirmationRequired": true, "actionKind": "computer_use", "summary": "Activate a potentially destructive Windows control." }` (that exact summary).
- Rules: section 4. `stale` when the foreground application is not the snapshot's. Keyboard actions go only to the foreground window of the snapshot. A password or other sensitive control is `blocked`.
- Example: `{"snapshotId":"9a0c1f4e-7d52-49a3-b1d0-5c2f3e8a7d11","elementIndex":0,"action":"type","text":"hello","confirmed":true}` gives `{"acted":true,"action":"type"}`.

### `window_capture`
- Arguments `{}`. Capture the foreground window as a PNG for the vision model.
- Result: `{ "snapshotId": uuid, "application": string (same pattern), "width": int ≤1280, "height": int ≤720, "png": string }`. `png` is base64 of at most 1,000,000 characters. Capture the foreground window and scale it to fit 1280 by 720 (keep the aspect ratio; shrink further until the PNG fits). It is the **only** result that may exceed 128 KiB. It creates the snapshot for `click_point` and `scroll_point`: remember the window handle, its position and its size.
- Errors: `blocked` when a sensitive control has focus, `not_found` when there is no foreground window or it is minimised, `failed` when the window is unreasonably large or the PNG cannot be made small enough.

### `click_point`, `scroll_point`
- `click_point`: `{ "snapshotId", "x": 0..2047, "y": 0..2047, "confirmed": boolean }` gives `{ "acted": true, "action": "click" }`.
- `scroll_point`: `{ "snapshotId", "x", "y", "direction": "up"|"down" }` gives `{ "acted": true, "action": "scroll_up" | "scroll_down" }` (matching `direction`).
- `x` and `y` are pixels in the captured image (`width` by `height`). Map them to the window's pixels: `window.left + floor((x + 0.5) * windowWidth / width)`, and the same for `y`. `stale` when the captured window is no longer in front, is minimised, or moved or changed size. `blocked` when a sensitive control has focus. `click_point` carries `confirmed` but never answers `confirmationRequired`; the bridge ignores it for points. Both are control actions, so they are `paused` when paused.

### `codex_prompt`
No command. The backend opens the Codex app with `open_app`, then uses `uia_snapshot`, `uia_act` and `window_capture`. Nothing extra to implement.

## 8. Media, clipboard and the wake word

### `media` (`media`)
- Arguments `{ "action": "play_pause"|"next"|"previous"|"volume_up"|"volume_down"|"mute" }`. Result `{ "controlled": true, "action": <same> }`.
- Send the media virtual key: `play_pause` 0xB3, `next` 0xB0, `previous` 0xB1, `volume_up` 0xAF, `volume_down` 0xAE, `mute` 0xAD.
- Example: `{"action":"play_pause"}` gives `{"controlled":true,"action":"play_pause"}`.

### `clipboard_read`, `clipboard_write` (`clipboard`)
- `clipboard_read`: `{}` gives `{ "text": string }` (text only, at most 20 KiB, else `too_large`; empty string when it holds no text).
- `clipboard_write`: `{ "text": string }` gives `{ "written": true }` (at most 20 KiB, no NUL; an empty string clears the clipboard).
- Never log clipboard text. Example: `{"text":"hello"}` gives `{"written":true}`.

### Wake word (`wake`)
The app listens for the offline wake word and reports it (the bridge's `WakeWordListener` in `pc-bridge/` is the reference). There is no command frame.

- **Report a wake:** `POST /now/windows/wake` with `{ "sessionId": "<from workspace-ready>", "at": "2026-01-01T12:00:00.000Z" }`. `at` must be exactly `yyyy-MM-ddTHH:mm:ss.fffZ` (UTC, milliseconds). At most 1 KiB.
  - 204: published. 400: bad timestamp. 403: not the owner. 409: this session did not declare `wake`. 429: more than one wake per second (backend-wide). Never retry a 4xx.
- **Result:** the backend publishes the existing `voice-wake` event with `data: { "type": "voice.wake", "at": "<at>" }` to all the owner's clients (iPhone, web, the app itself). Nothing new for clients.
- **Debounce:** the app debounces wakes 3 s, like the bridge.
- **Pause and resume:** the app listens to the `jarvis-activity` events it already receives. While any event with `source: "voice"` is active, stop listening: types `listening`, `thinking`, `speaking` and `reconnecting` start it, `ended` and `failed` end it (track by `activityId`; resume when no voice activity is left). The app also pauses wake detection while its own Voice session is on and when Dan switches wake off in the app settings. The backend does not send a pause command.
- **No duplicates:** run the wake word in only one place. Declare `wake` only when the bridge's wake word is off.

## 9. The app's panel and widget-only operation

The panel channel is **unchanged**: SSE events `windows-browser` and `windows-browser-cancel`, requests `{kind:"open"|"inspect"|"act", ...}`, receipt `POST /now/windows/browser/:id/receipt`, header `x-jarvis-panel-browser: 1`. It carries `where: "panel"` and shared Voice tabs only. This contract does not change it.

Every command in this file works with the **widget alone**, with no Chat view and no panel open, as long as the feed is connected. The app must not wait for a view to mount before answering a `windows-pc` frame. If the app has no UI for a capability, still answer (for example `browser_off`) rather than staying silent.

## 10. Pause

The app has one "pause Jarvis control" switch (default off). While it is on:

- **Refuse with `paused`:** `open_url`, `open_app`, `close_app`, `open_folder`, `open_file`, `focus_window`, `media`, `uia_act`, `window_capture`, `click_point`, `scroll_point`, `browser_act`, `clipboard_write`.
- **Still allowed (read-only):** `active_window`, `uia_snapshot`, `browser_tabs`, `browser_snapshot`, `clipboard_read`.
- Wake keeps working unless Dan turns it off. A pause never falls back to the bridge. Show the state clearly in the app. Resuming needs no backend call.

## 11. Confirmation

The app never asks Dan itself and never approves anything itself. The backend owns the decision (`ownerInteractions.runRequested`, the same flow the other tools use: a phone caller is asked in the confirmation card and the owner's own signed-in turn proceeds). The app only says **whether a command needs it** and honours the answer.

1. `confirmed: false` (or absent) on a click, type or key command: if the control is potentially destructive (section 4) the app does **not** act and answers `{ "confirmationRequired": true, "actionKind": "computer_use", "summary": "<what would happen>" }`. For `uia_act` the summary is exactly `Activate a potentially destructive Windows control.`; for `browser_act` it is 1 to 300 characters.
2. The backend asks through its confirmation flow. On approval it sends the **same command again** with `confirmed: true`. On rejection or timeout nothing is sent and the model hears that Dan declined.
3. The backend may also send `confirmed: true` straight away when it already decided that the action needs approval (a destructive control name in the goal, an irreversible key sequence such as Delete or `Ctrl+Enter`, `requiresConfirmation`) and has obtained it. The app then acts.
4. Honour `confirmed: true` only from a backend frame and for that frame's exact arguments. Never send `confirmed: true` yourself, and never act on a destructive control without it.

`confirmationRequired` is valid only for `uia_act` and `browser_act` (for `browser_act` only `click` and `keys`). The backend drops it from any other command as an invalid result. `click_point` has no confirmation answer (section 7).

`confirmationRequired` is valid only for `uia_act` and `browser_act` (for `browser_act` only `click` and `keys`). The backend drops it from any other command as an invalid result.

## 12. Build order (bridge off as early as possible)

1. **Plumbing.** Send the capability header, handle `windows-pc` and `windows-pc-cancel` frames, post receipts, refuse expired frames, add the pause switch. Declare nothing yet; check with a test command that frames arrive.
2. **`apps`, `media`, `clipboard`, `windows`.** Everything that needs no Chrome. Declare them one at a time as each passes its examples. These are the commands that carry no browser dependency; `pc_act` still waits for `chrome` (it needs all three).
3. **`chrome`.** Host the native messaging relay and pipe (section 6), port the snapshot and act scripts, then declare `chrome` once the bridge is stopped (it owns the pipe) or its Chrome host is off. This unlocks `pc_open` url, `pc_browser_*`, `browser_do` in Chrome, `pc_act` and `codex_prompt`.
4. **`wake`.** Report wakes once the bridge's wake word is off.
5. **Switch the bridge off** when 2, 3 and 4 are declared and Dan has confirmed it works on the PC. That is the gate for #2280. Do not delete bridge code before then: the C# files are the reference for sections 5 to 8.

Everything is reversible: removing a name from the header sends that capability back to the bridge on the next connection.

## 13. What does not change

- Tool names, tool inputs and the model-facing text of every result.
- The backend safety rules in section 4, the foreground-window checks and the goal rules in `pc_act`.
- The panel channel, its receipt route and `where: "panel"` behaviour.
- The `voice-wake` event and its payload. Clients need nothing new.
- The Chrome extension, its id, key and message protocol, and the native host name `com.jarvis.pcbridge`.
- The bridge (`/pc-bridge/connect`, its Entra app and tray) keeps working until #2280. Nothing in this contract requires it to change.

## 14. Instruction text

`agents/pi/instructions.md` now says that websites open in Dan's real Chrome through `browser_do`, even from the desktop app, and that the panel is only for a generated view or a page to read. Foundry owns the live instructions after the first bootstrap, so the repository file does not change the running agent: the owner updates the live text in the Foundry portal and activates a new version.
