import SwiftUI

/// Where a choice opens when no button of its own is on screen: a drag that asks how far to move an event, or a page
/// that is being left with unsaved changes. On the iPhone a confirmation dialog can open as a popover that points at
/// the view the dialog is attached to, so a dialog on a whole page or a whole tab opened at the top of the screen,
/// away from the thumb (build 188). A choice that a button opens is attached to that button instead.
struct JarvisBottomChoiceAnchor: View {
    private static let thickness: CGFloat = 1

    var body: some View {
        Color.clear
            .frame(maxWidth: .infinity)
            .frame(height: Self.thickness)
            .allowsHitTesting(false)
    }
}

extension View {
    /// Pins a choice to the bottom edge of this view. Use it on a view that fills the screen, never on content inside a
    /// scroll view, where the bottom edge can be off screen.
    func jarvisBottomChoice<Choice: View>(@ViewBuilder _ choice: (JarvisBottomChoiceAnchor) -> Choice) -> some View {
        overlay(alignment: .bottom) { choice(JarvisBottomChoiceAnchor()) }
    }
}
