# iPhone: Camera, taking a picture

The camera that opens from **Plus, then Camera**, in Chat and on Home (`ScreenPhoneChatExtras`) and from the plus sheet in voice (`ScreenVoicePhone`). It is Jarvis' own screen, not the iOS camera sheet, so the controls can sit where the thumb is. It takes pictures only; live video is `ScreenPhoneLiveVideo`.

Added 2026-12-09, after the rest of the iPhone design was approved. **Approved by Dan** ("Perfect approved"), with one change he asked for, made here: "Whole screen", "Buttons overlay the picture. Photo should be added to the caht. so i can write first before sending. for voice is just sendt". He kept both the lens choice and flash.

## The screen

- **The picture** fills the whole screen, under the status bar too. The buttons lie on top of it, all in the bottom third; nothing can be pressed above them. Tap the picture to focus there; pinch to zoom.
- **Bottom row**, 38 points above the bottom edge, the same height as the voice buttons: **Cancel** on the left, the **shutter** in the middle (76 points), **Switch camera** on the right (52 points).
- **Row above it:** **Flash** on the left, the **lens** choice in the middle (.5, 1&times;, 3: only the lenses the phone has; with one lens the choice is not shown).
- **Flash** opens a small menu that rises from its button: Auto, On, Off. The button reads the choice and is lit while it is On. The app remembers the choice, the camera and the lens for next time.
- **Front camera:** the picture is mirrored while you look at it (the saved picture is not), and there is one lens.
- There is no tab bar and no composer while the camera is open, as in voice.

## After the shot

- The picture stays still in the same place. The two rows become two wide buttons: **Retake** and **Use photo**.
- **Retake** throws the picture away and the camera is live again.
- **Use photo** closes the camera.
  - From Chat or Home: the picture lands **in the composer** as a 64 point tile above the text field, with a cross to remove it. Nothing is sent until you press send, so you can write or dictate the question first. The send button shows the arrow, because there is something to send. Up to five pictures and files fit; they sit side by side and the row scrolls sideways.
  - From voice: there is no composer. The picture is **sent at once** and becomes a window in front of the orb, like anything else Jarvis shows. Close closes it; it is listed under Windows in the plus sheet.
- **Cancel** (and swiping the screen down) closes the camera and adds nothing.

## States

- **Starting:** the screen is the sunken surface with the camera icon and "Starting the camera" until the first frame; the shutter is dimmed.
- **Asking for permission:** the first time, iOS shows its own question over this screen (drawn on `ScreenPhoneLiveVideo`).
- **Not allowed:** the screen says "Jarvis cannot use the camera" and the buttons are **Cancel** and **Open Settings**.
- **Unavailable** (no camera, or another app holds it): the same place says "The camera is unavailable" and the buttons are **Cancel** and **Try again**.

## Motion (for this card only; nothing here is in motion.md)

- **Open:** the camera rises from the bottom over the page in 420 ms with the standard curve `cubic-bezier(.2,.8,.2,1)`; the plus menu closes first (120 ms). **Cancel:** it goes back down in 200 ms.
- **Shutter:** the inner disc shrinks to 90% while pressed (120 ms). On release the picture blinks to the page colour and back once (120 ms) and then stands still.
- **Retake / Use buttons:** the two rows cross-fade into the two wide buttons in 200 ms; nothing moves sideways.
- **Use photo, Chat:** the camera goes down (200 ms) while the picture shrinks into its tile in the composer (420 ms, standard curve), and the composer grows by the tile's height in the same 200 ms.
- **Use photo, voice:** the camera goes down and the window arrives as every voice window does.
- **Switch camera:** the picture cross-fades through the page colour (200 ms); the icon turns half a turn (200 ms). **Lens:** cross-fade, 200 ms.
- **Flash menu:** rises from its button and fades in, 120 ms, as the plus menu does.
- Reduce Motion: everything above becomes a plain cross-fade; the blink is dropped.

## Differs from

- `ScreenPhoneChatExtras` and `ScreenVoicePhone` say what Camera is for but draw nothing after the tap. Nothing there is contradicted.
- `ScreenPhoneChatExtras` draws the composer with text only. This card adds the row of attached pictures above the text field; where a builder needs the composer with an attachment, this card wins.
- `ScreenVoicePhone` lists the windows Jarvis shows. This card adds one more kind: a picture you took.

## Needs from the shared layer

Nothing was added to bundle.css, tokens.json or motion.md. Everything below is drawn with styles inside this card's preview (classes `jv-cam-*`).

- **Composer attachment row:** the 64 point tile with a cross, and the row it sits in. It belongs in the shared composer, which Home uses too.
- **Shutter button:** 76 points, ring and disc in white in every theme, because it lies on a camera picture and not on the page.
- **Round and pill buttons over a camera picture:** the look is copied from the voice buttons (`jv-vbtn`), which are styled only inside the voice stage today. They keep their own solid ground so they read on any picture; there is no dark band or gradient under them.
- **Icons:** switch camera, camera off. On Apple these are SF Symbols (`arrow.triangle.2.circlepath.camera`, `camera.fill` with a slash, `bolt.fill` for flash), so the app needs nothing new; the previews draw them inside the card.
- No new token: rounding is `--jv-r-surface` and `--jv-r-card`, timings are the existing 120, 200 and 420 ms.

## Guesses, not from Dan

- Jarvis' own camera screen and not the iOS sheet.
- The order Cancel, shutter, Switch camera; Flash and lens in the row above.
- "Use photo" and "Retake" as the words.
- The 64 point tile in the composer; the sent picture becoming a window in voice.
- Tap to focus, pinch to zoom, swipe down to cancel.
- Every motion timing above.

The app already has: switch camera, the lens choice, flash Auto/On/Off, up to five attachments, and the messages for starting, not allowed and unavailable. The pictures in the preview are drawn, made up, and not part of the interface. All content is made up.
