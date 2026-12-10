# CarPlay: Voice and companion tabs

Jarvis in the car under Apple's `com.apple.developer.carplay-voice-based-conversation` entitlement. Apple owns the CarPlay template chrome and navigation bar; Jarvis supplies the five voice states, the filament orb frames, the flat voice backdrop (on iOS 27+), the `Today` details header, list rows and pushed detail views.

- **Palette and backdrop.** Approved by Dan: flat pure black (`#000000`) background in dark mode (including Voice), with warm dark surface (`#1d1b19`) for rows and controls, and no background dot pattern or gradients. Light mode uses the light page surface (`#f7f5f4`). The accent, caution and critical colours follow the active Jarvis theme.
- **Voice (`CPVoiceControlTemplate`, modal).** Uses all five slots Apple allows: `Connecting…` (`End`), `Listening` (`Mute` / `Unmute`, `End`), `Thinking` (`Mute` / `Unmute`, `End`), `Speaking` (`Mute` / `Unmute`, `End`), and `Reconnecting…` (`Retry`, `End`). The orb is the pre-rendered 150×150 pt filament orb loop per state on a transparent background (still frame under Reduce Motion or `motionScale == 0`). Listening uses a smooth, steady inward flow without level-driven phase jumps ("the only thing to change is the listening state i looks like it gliching with this very fast thing it does").
- **Mute.** Mute toggles microphone capture without changing the orb state; the button switches to `Unmute` tinted in the theme's caution colour.
- **Terminal errors (`CPAlertTemplate`).** Sign-in required, microphone unavailable and voice-unavailable errors dismiss the voice template and present a native alert (`Retry` + `OK` when retryable, `OK` otherwise) instead of spending a sixth voice-control state.
- **Companion tabs (`CPTabBarTemplate`).** `Today`, `Tasks` and `Notes`.
  - `Today` has a `CPListTemplateDetailsHeader` (iOS 26.4+) with the still filament mark (`CPThumbnailImage`), `"Jarvis"`, a live next-event / due-count subtitle and a `Talk` `CPButton` (`wantsAdaptiveBackgroundStyle = false`), above Schedule (`Today` / `Later`) and Due tasks.
  - `Tasks` (`Work` / `Personal`) and `Notes` (`Pinned` / `Recent`) carry `Talk` and their filter toggle as trailing `CPBarButton`s. All lists clamp to `CPListTemplate.maximumItemCount`.
- **Detail views (`CPInformationTemplate`, pushed depth 2 of 3).** Tapping a task, note or calendar event pushes a leading-layout information template: Task (`Complete`, `Tomorrow`), Note (title, location, excerpt and `Talk`), Event (time, location, optional phone call or Live Activity tracking). Notes no longer expand inline in the list.

All content in `preview.html` is made up.
