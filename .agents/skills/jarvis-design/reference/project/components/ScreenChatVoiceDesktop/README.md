# Chat: voice mode, desktop

Voice is a mode inside Chat. Pressing the Voice button in the composer turns the screen into the voice stage. The composer is not on screen during voice.

The preview is live: without parameters it plays a short conversation in a loop. The small "Review" row in the header is only for the review (it forces a state); it is not part of the design. Parameters: `?v=chat` starts in Chat (press the Voice button), `?s=listening|thinking|acting|speaking|muted` (muted shows the Mute button on; the orb does not change), `?w=1|2` windows open, `?closed=1`, `?cc=0`, `?plus=1`, `?pick=1`, `?share=1`, `?cam=1`; `?s=` also takes `opening`, `connecting`, `reconnecting` and `error`.

- **The orb drives the screen.** It is a hot core of filaments inside shells of orbiting streaks, in the theme's colours, and each state has its own kind of movement. See the orb states card.
- **Captions under the orb:** who is talking and the words as they are heard or spoken; the lines before fade upward. **CC** turns captions off and on; with captions off the orb grows.
- **Controls:** CC, mute, plus and End, as four round buttons under the captions. No bar, no text field.
- **Plus** has what the Chat composer's plus has: Photos, Camera, Files, Share window or screen, Live camera. Once Jarvis has shown a window in this voice session, the menu gets one **Windows** row with a count; pressing it expands the list of this session's windows. The list is not shown in full by default, because it can grow long (Dan, 2026-12-08).
- **Windows** that Jarvis shows (a chart, a changed event) appear in the right pane, and the orb moves left to make room. They have no frame, no card and no title bar: the content sits directly on the voice background. Swipe sideways, use the arrows or the arrow keys to go between windows; Close closes the one in view. When the last one closes the pane leaves and the orb returns to the centre.
- **Sharing:** "Share window or screen" opens a chooser in the pane (windows and screens as plain thumbnails). The shared window and the live camera are then windows in the pane like any other, showing the last frame Jarvis saw; in view, Close becomes "Stop sharing" or "Stop camera", and the state line under the orb says what is shared.
- **Starting, reconnecting, error:** "Opening microphone…" and "Connecting to Jarvis…" show on the state line while the orb is dim with one arc searching round its rim; all buttons but End wait. "Reconnecting…" keeps the captions, dimmed, with a caution message. An error shows the app's message with "Start voice again".
- **End** (or Escape) returns to typing: the stage folds back into the composer's Voice button.

## Changed in the Windows app (Dan, 2026-12-09)

Dan asked for each of these while the Windows app was built. The drawing above was updated on 2026-12-09 to match, except where a line says it is not drawn.

- The orb is used for voice only. It is not used for Thinking or for tool activity in Chat. Dan: "i dont want the orb in the tools and thinking".
