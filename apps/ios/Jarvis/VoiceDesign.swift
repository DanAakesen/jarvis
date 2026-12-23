import SwiftUI

/// The measurements of the Voice screen, taken from `bundle.css` `.jv-vx--phone` of the approved card
/// (ScreenVoicePhone). Orb sizes and moves live in `VoiceStageLayout` (JarvisCore) so they can be tested.
enum VoiceDesign {
    static let columnTopInset: CGFloat = 30
    static let columnSideInset: CGFloat = 16
    static let columnGap: CGFloat = 6

    // State line — reserved full-width row with breathing room above captions and below windows
    static let stateHeight: CGFloat = 20
    static let stateRowMinHeight: CGFloat = 34
    static let stateVerticalPadding: CGFloat = 6
    static let stateHorizontalPadding: CGFloat = 12
    static let stateWindowGap: CGFloat = 8
    static let stateDot: CGFloat = 6
    static let stateLiveIcon: CGFloat = 14
    static let stateGap: CGFloat = 7
    static let stateFontSize: CGFloat = 12.5
    static let stateDividerHeight: CGFloat = 12
    static let stateCameraFontSize: CGFloat = 15

    // Captions while the camera is shown (`voice-side-rail-flow`): centred lines that drop and settle one by one.
    static let cameraCaptionSize: CGFloat = 21
    static let cameraCaptionTracking: CGFloat = -0.35
    static let cameraCaptionLineSpacing: CGFloat = 2
    /// Kept free beside a measured line, so rounding never wraps it a second time.
    static let cameraCaptionWidthSafety: CGFloat = 2
    static let cameraCaptionDrop: CGFloat = 15
    static let cameraCaptionStartScale: CGFloat = 0.97
    static let cameraCaptionPreviousOpacity = 0.7
    static let cameraCaptionSeconds = 0.44
    /// A preview dragged below this part of its travel no longer pushes the orb down.
    static let cameraPreviewTopBand = 0.15
    static let cameraCaptionAnimation = Animation.timingCurve(0.2, 0.72, 0.28, 1, duration: cameraCaptionSeconds)

    // Captions
    static let captionsHeight: CGFloat = 132
    static let captionsCompactMinHeight: CGFloat = 96
    static let captionFade: CGFloat = 34
    static let captionCurrentMinimumHeight: CGFloat = 72
    static let captionCurrentSize: CGFloat = 18
    static let captionOlderSize: CGFloat = 13
    static let captionPreviousOpacity = 0.72
    static let captionHistoryIconSize: CGFloat = 10
    static let captionHistoryGap: CGFloat = 5
    static let captionLineSpacing: CGFloat = 6
    static let captionTextLineSpacing: CGFloat = 4
    static let captionsReconnectingOpacity = 0.45

    // Windows
    static let pagerHeight: CGFloat = 44
    static let pagerVerticalPadding: CGFloat = 2
    static let pagerHorizontalInset: CGFloat = 10
    static let hairlineThickness: CGFloat = 0.5
    static let pagerDot: CGFloat = 6
    static let pagerDotSelectedWidth: CGFloat = 18
    static let pagerGap: CGFloat = 6
    static let pagerCloseInset: CGFloat = 10
    static let windowInset: CGFloat = 18
    static let previousWindowOpacity = 0.82

    // Message box (caution and critical)
    static let messageFontSize: CGFloat = 13
    static let messagePaddingX: CGFloat = 12
    static let messagePaddingY: CGFloat = 8
    static let messageTint = 0.09
    static let messageRing = 0.45

    // Controls
    static let controlSize: CGFloat = 52
    static let compactControlSize: CGFloat = 46
    static let controlGap: CGFloat = 12
    static let controlBottom: CGFloat = 38
    static let controlIconSize: CGFloat = 20
    static let controlFontSize: CGFloat = 13
    static let controlFill = 0.82
    static let controlOnFill = 0.16
    static let controlOnRing = 0.65
    static let controlDisabledOpacity = 0.38
    static let controlRingWidth: CGFloat = 1
    static let endLeading: CGFloat = 8
    static let endPaddingLeading: CGFloat = 14
    static let endPaddingTrailing: CGFloat = 18
    static let endFontSize: CGFloat = 14
    static let endGap: CGFloat = 7

    // Minimised call bar (`.jv-pq-vbar`): it takes the composer's place on Home and Chat
    /// The bar's least height; larger text makes it taller instead of clipping it.
    static let miniHeight: CGFloat = 50
    static let miniPaddingVertical: CGFloat = 3
    /// Mute and End draw 36 pt but answer touches in a 44 pt cell; their cells overlap the gap between them.
    static let miniHitTarget: CGFloat = 44
    static let miniControlGap: CGFloat = 0
    /// The cells reach 4 pt past the drawn buttons on each side, so the bar keeps its drawn spacing.
    static let miniHitOverhang: CGFloat = (miniButton - miniHitTarget) / 2
    static let miniCameraGap: CGFloat = 4
    static let miniCameraIcon: CGFloat = 12
    static let miniNoteGap: CGFloat = 7
    static let miniNoteDivider: CGFloat = 11
    static let miniRadius: CGFloat = 16
    static let miniPaddingLeading: CGFloat = 8
    static let miniPaddingTrailing: CGFloat = 7
    static let miniGap: CGFloat = 8
    static let miniButton: CGFloat = 36
    static let miniMarkIcon: CGFloat = 20
    static let miniButtonIcon: CGFloat = 17
    static let miniStateSize: CGFloat = 13.5
    static let miniStateGap: CGFloat = 6
    static let miniLiveIcon: CGFloat = 12
    static let miniTimeSize: CGFloat = 12
    static let miniCaptionSize: CGFloat = 11.5
    static let miniEndLeading: CGFloat = 9
    static let miniEndTrailing: CGFloat = 12
    static let miniEndGap: CGFloat = 5
    static let miniEndFontSize: CGFloat = 13
    static let miniRing = 0.45
    static let miniShadowRadius: CGFloat = 14
    static let miniShadowY: CGFloat = 12

    // Plus sheet
    static let sheetSideInset: CGFloat = 8
    static let sheetRadius: CGFloat = 26
    static let sheetPaddingTop: CGFloat = 6
    static let sheetPaddingBottom: CGFloat = 12
    static let sheetGrabberWidth: CGFloat = 36
    static let sheetGrabberHeight: CGFloat = 4
    static let sheetGrabberTop: CGFloat = 4
    static let sheetGrabberBottom: CGFloat = 8
    static let sheetRowHeight: CGFloat = 46
    static let sheetRowGap: CGFloat = 12
    static let sheetRowFontSize: CGFloat = 15
    static let sheetLabelFontSize: CGFloat = 12
    static let sheetRowIconWidth: CGFloat = 22
    static let sheetBottom: CGFloat = 8
    static let sheetDimmedOpacity = 0.3
    static let sheetRise: CGFloat = 24
    static let sheetDismissDistance: CGFloat = 24
    static let sheetNestedInset: CGFloat = 14

    // Entrance from the Chat Voice button (ScreenPhoneChatToVoice): the orb starts at the button, at the trailing
    // bottom of Chat, and grows to its place.
    static let entranceButtonInset: CGFloat = 44
    static let entranceButtonBottom: CGFloat = 52
    static let entranceScale: CGFloat = 0.05
    static let controlsRise: CGFloat = 14

    static let stageAnimation = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: stageSeconds)
    static let fadeAnimation = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: fadeSeconds)
    static let entranceAnimation = Animation.timingCurve(0.2, 0.9, 0.2, 1, duration: entranceSeconds)

    // Live video preview (ScreenPhoneLiveVideo)
    static let previewWidth: CGFloat = 132
    static let previewHeight: CGFloat = 176
    static let previewInset: CGFloat = 16
    static let previewButton: CGFloat = 32

    // Motion (seconds, multiplied by the Motion setting)
    static let stageSeconds = 0.5
    static let fadeSeconds = 0.45
    static let entranceSeconds = 0.5
    static let entranceStagger = 0.12
}
