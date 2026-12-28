# Capture to the inbox from an iPhone or Apple Watch Shortcut

The capture endpoint has automated coverage. The Shortcut steps below still need verification on a phone or watch. Enable `JARVIS_INBOX_ENABLED=true` and activate SQL Inbox storage with the [operational document cutover](../agent-context.md#operational-document-cutover) before trying them.

## What you get

Say or type a thought and tap the Shortcut. Jarvis saves one item per thought in your Inbox and keeps your original words for follow-up. Find it under Proactive → Inbox. The Shortcut’s **write-only capture credential** can add items.

## 1. Get a capture credential

In Jarvis chat on a device you trust, say: "Make me an inbox capture credential called iPhone Shortcut." Jarvis uses `inbox_capture_credential` and shows a value starting `ji.` **once**. Copy it into the Shortcut now; it cannot be shown again. Up to five credentials can exist.

- "List my capture credentials" shows labels and when each was last used.
- "Revoke the iPhone Shortcut credential" stops it immediately.

The same operations exist as owner-authenticated `POST`, `GET` and `DELETE /inbox/credentials`.

## 2. Build the Shortcut

In the Shortcuts app create a shortcut named **Inbox** with these actions in order:

1. **Dictate Text** (or **Ask for Input**, type Text). Language: your usual one; Danish and English both work.
2. **Format Date**: current date, custom format `yyyyMMddHHmmssSSS`.
3. **Get Random Number** between 100000 and 999999.
4. **Text**: the formatted date, a hyphen, then the random number. This is the capture key; reuse it when retrying so saved notes are found first.
5. **Get Contents of URL**
   - URL: `https://<your Jarvis backend host>/inbox/capture` (the same host the Jarvis app uses)
   - Method: `POST`
   - Headers: `Authorization` = `Bearer ji.…` (your credential), `Content-Type` = `application/json`
   - Request Body: **JSON** with `captureId` = the Text from step 4, `text` = the dictated text, `source` = `shortcut`
6. **Get Dictionary Value** for `confirmation` from the result, then **Show Notification** with it. A failed call has no `confirmation`, so the notification must not claim success: add an **If** on the result containing `error` and show that `error` text instead.

Limits: up to 4000 characters of text; at most 60 captures a minute. Any message containing a password, key or token is refused.

## 3. Run it

- **iPhone:** add to the Home Screen, the Action Button, a Back Tap, or "Hey Siri, Inbox".
- **Apple Watch:** Shortcuts that use Dictate Text run on the Watch. Open the shortcut from the Shortcuts app on the watch, or add it as a complication to a watch face.

A new run makes a new capture key, so dictating again can make a duplicate. If a run shows "Not confirmed as saved", or no answer at all, some or all of the thought may already be saved: check Proactive → Inbox before dictating it again. A client that retries with the same key and text gets every note already saved for that key; if a split capture was interrupted, the retry finishes it with one note holding the original words. A retry never changes saved notes, so new wording needs a new key. When nudges are enabled, the Sunday weekly review rewrites the item to keep so it covers both duplicates and asks whether the other can be closed; it cannot close anything itself.

## Not built

A native "Add to inbox" action inside the Jarvis Watch app (through the iPhone companion, with `POST /inbox/capture` and the owner's own sign-in). It needs Swift changes to the Watch, bridge and contract code that cannot be compiled or tested from the Linux build environment, so it is a separate follow-up.
