# Capture to the inbox from an iPhone or Apple Watch Shortcut

**Not accepted on device.** CI tests the endpoint with a fake vault. Use the [acceptance checklist](acceptance.md#acceptance-checklist-owner-on-a-real-device) for iPhone and Watch. The backend needs `JARVIS_INBOX_ENABLED=true`.

## What you get

Say or type a thought to save it in the vault's `Inbox/` folder. Jarvis keeps your words verbatim and may split distinct ideas into separate notes. The Shortcut's **write-only capture credential** cannot read the inbox or other notes.

## 1. Get a capture credential

In Jarvis chat on a device you trust, say: "Make me an inbox capture credential called iPhone Shortcut." Jarvis uses `inbox_capture_credential` and shows a value starting `ji.` **once**. Copy it into the Shortcut now; it cannot be shown again. Up to five credentials can exist.

- "List my capture credentials" shows labels and when each was last used.
- "Revoke the iPhone Shortcut credential" stops it immediately.

The same operations exist as owner-authenticated `POST`, `GET` and `DELETE /inbox/credentials`.

## 2. Build the Shortcut

In the Shortcuts app create a shortcut named **Inbox** with these actions in order:

1. **Dictate Text** in your preferred language, or **Ask for Input** (type Text).
2. **Format Date**: current date, custom format `yyyyMMddHHmmssSSS`.
3. **Get Random Number** between 100000 and 999999.
4. **Text**: the formatted date, a hyphen, then the random number. This is the capture key.
5. **Get Contents of URL**
   - URL: `https://<your Jarvis backend host>/inbox/capture` (the same host the Jarvis app uses)
   - Method: `POST`
   - Headers: `Authorization` = `Bearer ji.…` (your credential), `Content-Type` = `application/json`
   - Request Body: **JSON** with `captureId` = the Text from step 4, `text` = the dictated text, `source` = `shortcut`
6. On success, use **Get Dictionary Value** for `confirmation` and **Show Notification** with that value. Without a confirmation, tell the user to check Inbox before retrying; do not say nothing was saved.

Limits: up to 4000 characters of text; at most 60 captures a minute. Any message containing a password, key or token is refused.

## 3. Run it

- **iPhone:** add to the Home Screen, the Action Button, a Back Tap, or "Hey Siri, Inbox".
- **Apple Watch:** open it from Shortcuts or add it as a watch face complication.

A repeat request with the same capture key does not create duplicates. Running the Shortcut again creates a new key, so check Inbox first if confirmation was lost. Weekly review may propose closing a duplicate; it does not close it automatically.
