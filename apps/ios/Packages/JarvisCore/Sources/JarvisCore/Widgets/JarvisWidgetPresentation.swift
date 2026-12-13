import Foundation

/// How the system shows a Home Screen widget, and so which shared treatment the widget gets. Read from WidgetKit's
/// rendering mode and whether it shows the container background; the widget extension maps them in one place.
public enum JarvisWidgetPresentation: String, CaseIterable, Sendable {
    /// Full colour on the widget's own surface: the agreed design as drawn.
    case standard
    /// Full colour, but the system took the container background away (StandBy, or a Home Screen style that draws
    /// its own glass behind the widget). The widget draws the agreed surface itself, so its text keeps its contrast.
    case backgroundRemoved
    /// The system recolours the widget (tinted or clear Home Screen styles, accented or vibrant rendering). Every
    /// element joins the accent group in the light ink, so the system's tint shows all of it at full strength.
    case tinted

    public init(fullColor: Bool, showsContainerBackground: Bool) {
        if !fullColor {
            self = .tinted
        } else {
            self = showsContainerBackground ? .standard : .backgroundRemoved
        }
    }

    /// The widget draws the agreed surface behind its content because the system's container is gone.
    public var drawsOwnSurface: Bool { self == .backgroundRemoved }

    /// The whole widget is one accented group drawn in the dark scheme's ink, and the mark is drawn at full strength.
    public var isTinted: Bool { self == .tinted }
}
