/// The margin under the Voice control row. With typing offered the shared composer sits below the row and supplies
/// the page's bottom margin itself, so the row keeps only its gap above the composer; without typing the row is the
/// bottom of the screen and keeps its margin to the bottom safe area. The safe-area inset is the keyboard's height
/// while the keyboard is up, so the margin never grows past what the keyboard already clears.
public enum VoiceFooterLayout {
    public static func controlRowBottomMargin(
        hasComposerBelow: Bool,
        gapToComposer: Double,
        bottomMargin: Double,
        bottomInset: Double
    ) -> Double {
        if hasComposerBelow { return max(0, gapToComposer) }
        return max(0, bottomMargin - max(0, bottomInset))
    }
}

/// Keeps the typed composer and Send above the keyboard. The stage can lay out taller than the screen leaves it, which
/// pushed the footer under the keyboard; whatever the cause, the footer is lifted by exactly the part of it that the
/// keyboard covers, and by nothing when it is clear.
public enum VoiceKeyboardLayout {
    /// The keyboard's top edge in screen points, from its end frame; nil while it is down (its frame starts at the
    /// bottom of the screen) or when the frame is not a number.
    public static func keyboardTop(endFrameMinY: Double, screenHeight: Double) -> Double? {
        guard endFrameMinY.isFinite, screenHeight.isFinite, endFrameMinY < screenHeight - 1 else { return nil }
        return max(0, endFrameMinY)
    }

    /// How far to raise a footer whose bottom edge is `footerBottom` so it clears a keyboard that starts at
    /// `keyboardTop` (both in screen points). Overlap under a point is noise and lifts nothing.
    public static func footerLift(footerBottom: Double, keyboardTop: Double?) -> Double {
        guard let keyboardTop, footerBottom.isFinite else { return 0 }
        let overlap = footerBottom - keyboardTop
        return overlap >= 1 ? overlap : 0
    }
}
