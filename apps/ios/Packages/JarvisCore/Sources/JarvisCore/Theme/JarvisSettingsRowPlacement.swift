import Foundation

/// Whether a settings row keeps its control beside the label or moves it below.
public enum JarvisSettingsRowPlacement {
    /// The control stays beside only when the label on one line and the whole control both fit. A control no wider
    /// than `glyphWidth` (a chevron or an icon button) stays beside a label that wraps.
    public static func isBeside(
        labelWidth: CGFloat, controlWidth: CGFloat, rowWidth: CGFloat,
        spacing: CGFloat, glyphWidth: CGFloat, stacksAlways: Bool
    ) -> Bool {
        // Half a point of tolerance: the width handed back for placement is rounded to the screen's pixels.
        !stacksAlways && (controlWidth <= glyphWidth || labelWidth + spacing + controlWidth <= rowWidth + 0.5)
    }
}
