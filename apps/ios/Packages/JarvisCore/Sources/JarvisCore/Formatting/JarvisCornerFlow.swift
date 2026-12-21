import Foundation

/// How a line of text flows around a rectangle kept free at the top right corner of its container, the way text wraps
/// around a floated image (the Home briefing card, #2690): a line that starts above the corner's bottom edge is as wide
/// as the room left of the corner, every line below it uses the full width, and a line whose first word is wider than
/// the room beside the corner starts below the corner instead of breaking the word or running under the controls. The
/// TextKit container that draws the card asks this for each line, so the rule is checked here without UIKit.
public enum JarvisCornerFlow {
    /// The rectangle kept free: how far it reaches in from the container's right edge, and how far down from its top.
    public struct Corner: Equatable, Sendable {
        public var width: Double
        public var height: Double

        public init(width: Double, height: Double) {
            self.width = width
            self.height = height
        }

        public static let none = Corner(width: 0, height: 0)

        var isEmpty: Bool { width <= 0 || height <= 0 }
    }

    public enum Room: Equatable, Sendable {
        /// The line stays where it is and may be this wide.
        case width(Double)
        /// The line moves down so its top is here, below the corner, at the full width.
        case below(Double)
    }

    /// The room for the line whose top is `top` and whose first unbreakable word is `firstWord` wide.
    public static func room(top: Double, containerWidth: Double, corner: Corner, firstWord: Double) -> Room {
        guard !corner.isEmpty, top < corner.height else { return .width(containerWidth) }
        let beside = containerWidth - corner.width
        return beside > 0 && firstWord <= beside ? .width(beside) : .below(corner.height)
    }
}
