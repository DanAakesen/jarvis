# iPhone: Live video in voice

What "Enable video" does. Dan, 2026-12-09: "The video should be small/mdeium preview in the top right that can be expanded, to this size, and there should be a switch camea button." So the video is a small preview in the top right of the voice screen, it can be made big, and the camera can be switched from both sizes.

Added 2026-12-09, after the rest of the iPhone design was approved. Decided by Dan: video alone with no title; the small preview that expands; a switch camera button; the camera stays on when voice is minimised and the bar says "Camera on"; "Enable video" in Chat's plus starts voice with the camera on. Also from Dan: "Make the small preview a bit bigger" and "All buttons should've lay the preview in both small and big". **Approved by Dan as drawn** ("Perfect approved").

## The small preview

- **Where video starts.** Enable video puts a small upright preview (132 by 176 points, a little over a third of the screen's width; Dan: "Make the small preview a bit bigger") in the top right of the voice screen, with the card rounding and a thin line round it. The orb, the line under it, the captions and the buttons do not move.
- **On it** (Dan: "All buttons should've lay the preview in both small and big"): a still accent dot (live) in the top left corner, a small expand mark in the top right, a round **Stop camera** button in the bottom left and a round **Switch camera** button in the bottom right (34 points drawn, 44 point touch area). Switch goes from the back camera to the front and back again. The front camera is mirrored.
- **Tap the preview** anywhere else and it grows to the expanded size.
- **It floats over everything.** When Jarvis shows a window, the preview stays on top of it in the same corner. It is not one of the windows you swipe between and it has no dot. With captions on it covers the top right corner of that window; drag the preview to the top left to see what is under it.

## Expanded

- The video takes the voice window's place, with the page's own rounding: no title, no frame, no card, a small **Live** mark in its top left corner.
- **The same two sizes as every voice window:** with captions on it covers the orb's place and the captions stay below; with captions off the orb moves up and gets smaller and the video takes about half the screen.
- **The buttons lie on the video, along its bottom edge;** there is no row under it. Left: **Switch camera** and **Light** (the lamp, back camera only), as round icon buttons. Right: **Smaller** and **Stop camera**, with words. Each has its own solid ground so it reads on any picture, and a 44 point touch area. Tapping the video also makes it small again.
- While the video is expanded, the windows Jarvis has shown are behind it. Smaller brings them back.

## Stopping and switching from the bottom

- The plus sheet: "Enable video" reads **Disable video** while the camera is on, and **Switch camera** sits under it. So nothing has to be reached at the top.
- **End** stops the camera with the voice session.

## The orb and the line under it

- **The orb does not change for the camera.** It keeps showing what Jarvis is doing: listening, thinking, acting, speaking.
- **The line** reads the state and then, after a thin divider, a small camera icon in the accent colour and **Camera on**: "Listening | Camera on". It says so for as long as the camera is on, at both sizes.
- Muted: "Microphone muted | Camera on". Muting does not stop the camera.
- When the camera is not on (asking, refused, unavailable, stopped) the line is the plain state.

## Voice minimised, and Chat

- **Minimised:** the camera stays on. The voice bar's second line starts with the camera icon and "Camera on", before the last thing said. No preview is shown outside the voice screen. Tap the bar to go back to voice and the preview.
- **Enable video from Chat's or Home's plus** starts voice with the camera on, small preview in the top right. There is no video in Chat without voice.

## States

- **Starting:** the small preview is the sunken surface with the camera icon until the first frame arrives. The line already says "Camera on".
- **Asking for permission:** the first time only, iOS shows its own question over the voice screen. Jarvis does not draw it and shows no preview yet. Allow: the small preview arrives. Don't Allow: the refused message arrives.
- **Permission refused:** a message in the expanded place: "Jarvis cannot use the camera", where to change it, **Open Settings** on the left and **Close** on the right, inside the message's own area. iOS does not ask a second time, so this is what Enable video shows from then on.
- **Camera unavailable** (another app holds it, or the phone has none): the same message with "The camera is unavailable" and **Try again**. Voice carries on without video.
- **Interrupted** (a phone call): the preview holds its last frame, dimmed, and the line reads "Camera paused". It resumes by itself.

## Motion (for this card only; nothing here is in motion.md)

- **The preview arrives:** fades in and scales from 92% in its corner, 200 ms, standard curve `cubic-bezier(.2,.8,.2,1)`. Stop camera: it fades out, 200 ms.
- **Expand and Smaller:** the picture itself grows from the corner to the window's place, or back, in 420 ms with the standard curve; the orb dims or moves exactly as it does for any window; the row of buttons fades in after it (120 ms).
- **Camera on in the line:** fades in after the state, 200 ms.
- **Switch:** the video cross-fades through the surface colour, 200 ms. **Light:** no motion.
- **Live dot and Live mark:** still. They do not blink.
- Reduce Motion: plain cross-fades; expand and Smaller cross-fade between the two sizes.

## Differs from

- `ScreenVoicePhone` says video "is a window like any other; in view, Close reads Stop camera". Not any more: video is a small preview that floats in the top right and can be expanded; it is not in the row of windows and has no dot. This card wins.
- `ScreenVoicePhone`'s camera window (seen with `?cam=1`) has a title "Live camera", a line "Back camera, one frame per spoken request", a line "Last frame 09:44:51, Jarvis saw it" and Flip under the picture. Here the video is alone with a Live mark, and the buttons (Switch camera, Light, Smaller, Stop camera) lie on the video. The row with dots and Close under a window is not shown for video. This card wins.
- `ScreenVoicePhone`'s plus sheet has four rows and Windows. With the camera on it also has Switch camera, and Enable video reads Disable video.
- `ScreenPhoneChatExtras`: the minimised voice bar shows the state, the time and the last line. With the camera on it also shows "Camera on". Its plus menu says Enable video reads "Disable video" while on; since Enable video now starts voice, Chat's own plus only ever reads "Enable video".
- Dan's rule "nothing to press at the top": the small preview is in the top right on his instruction. Everything it does can also be done from the bottom (the plus sheet), except making it bigger.

## Needs from the shared layer

Nothing was added to bundle.css, tokens.json or motion.md. Everything below is drawn with styles inside this card's preview (classes `jv-lv-*`).

- **The small video preview** (`jv-lv-tile`): a floating picture with a dot, an expand mark and a round button.
- **The expanded video** (`jv-lv-win`, `jv-lv-frame`) and its message form for the states.
- **Buttons that lie on a picture** (`jv-lv-btn`, in `jv-lv-left` and `jv-lv-right`): round or pill, 36 points, on a ground of the page colour at 78%.
- **The Live mark.**
- **"Camera on" in the minimised voice bar** (`jv-lv-baron`).
- **Icons:** switch camera, lamp, camera off. On Apple these are SF Symbols (`arrow.triangle.2.circlepath.camera`, `flashlight.on.fill`, `video.slash`).
- **Motion:** the picture growing from the corner into the window's place is a new kind of move; it uses the existing 420 ms and curve.
- No new token.

## Guesses, not from Dan

- The preview's exact size (132 by 176), that it is upright, and what sits on it.
- That it floats over the windows and is not one of them; that it can be dragged to the top left. It covers a corner of a window when captions are on; Dan approved the drawing without answering that question, so dragging stands.
- "Smaller" as the word, and that tapping the expanded video also shrinks it.
- Which buttons the small preview has room for: Stop and Switch camera, not Light.
- Icons without words for Switch camera and Light on the expanded video.
- Light (the app has it today; Dan approved the drawing with it, without answering the question about it).
- Switch camera in the plus sheet.
- No preview outside the voice screen while minimised.
- Mute and camera being separate; "Camera paused" when interrupted.
- The wording of the two messages. iOS' own question uses the text the app has today.
- Every timing above.

The picture in the preview is drawn, made up, and not part of the interface. All content is made up.
