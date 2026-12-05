/// A row gesture selects a resting position. Executing an action is the button's job.
public enum JarvisSwipeReveal: Equatable, Sendable {
    case closed, leading, trailing

    public func offset(leadingWidth: Double, trailingWidth: Double, translation: Double = 0) -> Double {
        let resting: Double = switch self {
        case .closed: 0
        case .leading: leadingWidth
        case .trailing: -trailingWidth
        }
        return min(leadingWidth, max(-trailingWidth, resting + translation))
    }

    public func settled(leadingWidth: Double, trailingWidth: Double, translation: Double) -> Self {
        let position = offset(leadingWidth: leadingWidth, trailingWidth: trailingWidth, translation: translation)
        let leadingThreshold = min(32, leadingWidth / 2)
        let trailingThreshold = min(32, trailingWidth / 2)
        if leadingWidth > 0 && position >= leadingThreshold &&
            (self != .leading || translation > -leadingThreshold) { return .leading }
        if trailingWidth > 0 && position <= -trailingThreshold &&
            (self != .trailing || translation < trailingThreshold) { return .trailing }
        return .closed
    }
}
