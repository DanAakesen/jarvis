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
