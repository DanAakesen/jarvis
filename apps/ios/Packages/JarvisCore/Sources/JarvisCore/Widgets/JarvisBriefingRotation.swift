import Foundation

/// Which briefing message a rotating widget shows when, in the server's order. Showing a message records nothing about
/// it being seen. Shared by the iPhone's medium widget and the Watch's Smart Stack card.
public struct JarvisBriefingRotation: Codable, Equatable, Sendable {
    public static let interval: TimeInterval = 900

    /// The server order the rotation started from.
    public let order: [String]
    public let anchorID: String
    public let anchorDate: Date

    public init(order: [String], anchorID: String, anchorDate: Date) {
        self.order = order; self.anchorID = anchorID; self.anchorDate = anchorDate
    }

    /// The saved rotation while the server's order holds (messages may drop out), else one that starts again at the
    /// server's first: a new or newly urgent message is shown at once, also when the server time did not change.
    public static func current(_ saved: Self?, liveIDs: [String], now: Date) -> Self? {
        guard let first = liveIDs.first else { return nil }
        if let saved, liveIDs == saved.order.filter(liveIDs.contains), saved.anchorDate <= now { return saved }
        return Self(order: liveIDs, anchorID: first, anchorDate: now)
    }

    /// Next after the message actually drawn, not after the first. A vanished one starts at the server's first.
    public static func next(after displayedID: String, liveIDs: [String], now: Date) -> Self? {
        guard let first = liveIDs.first else { return nil }
        let index = liveIDs.firstIndex(of: displayedID).map { ($0 + 1) % liveIDs.count }
        return Self(order: liveIDs, anchorID: index.map { liveIDs[$0] } ?? first, anchorDate: now)
    }

    public func shownID(at date: Date, liveIDs: [String]) -> String? {
        let sequence = order.filter(liveIDs.contains)
        guard !sequence.isEmpty else { return liveIDs.first }
        let slot = Int((max(0, date.timeIntervalSince(anchorDate)) / Self.interval).rounded(.down))
        let start = sequence.firstIndex(of: anchorID) ?? 0
        return sequence[(start + slot) % sequence.count]
    }

    /// When the shown message changes, after `now`.
    public func changes(after now: Date, count: Int) -> [Date] {
        let slot = Int((max(0, now.timeIntervalSince(anchorDate)) / Self.interval).rounded(.down))
        return (1...max(1, count)).map { anchorDate.addingTimeInterval(Double(slot + $0) * Self.interval) }
    }
}

/// One timeline moment of a rotating briefing widget.
public struct JarvisBriefingSlide: Equatable, Sendable {
    public enum Content: Equatable, Sendable {
        case message(JarvisHomeBriefingWidgetData.Entry, position: Int, count: Int)
        /// The server confirmed it has nothing to say.
        case empty
        /// Not read, or read too long ago: the widget asks to open Jarvis.
        case unavailable
    }

    public let date: Date
    public let content: Content
    /// Set when the copy is older than the refresh window, so the widget says from when it is.
    public let asOf: Date?

    /// A copy older than this is not shown at all.
    public static let maximumAge: TimeInterval = 12 * 3600

    public static func at(_ date: Date, section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>,
                          rotation: JarvisBriefingRotation?) -> JarvisBriefingSlide {
        guard let value = section.value, date.timeIntervalSince(value.generatedAt) < maximumAge else {
            return .init(date: date, content: .unavailable, asOf: nil)
        }
        let overdue = value.isStale(at: date) || section.status != .ok
        let asOf = overdue ? value.generatedAt : nil
        let live = value.live(at: date)
        let ids = live.map(\.id)
        guard let id = rotation?.shownID(at: date, liveIDs: ids) ?? ids.first,
              let index = ids.firstIndex(of: id) else {
            let confirmed = (value.state == .empty || value.isCaughtUp(at: date)) && !overdue
            return .init(date: date, content: confirmed ? .empty : .unavailable, asOf: nil)
        }
        return .init(date: date, content: .message(live[index], position: index + 1, count: live.count), asOf: asOf)
    }

    /// Now and then every change: the next rotation steps, each expiry, and the moment the copy turns overdue.
    /// `rotation` is updated to the one these slides follow, for the widget to keep.
    public static func timeline(section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>,
                                rotation: inout JarvisBriefingRotation?, now: Date,
                                steps: Int = 8) -> [JarvisBriefingSlide] {
        let live = section.value?.live(at: now) ?? []
        rotation = JarvisBriefingRotation.current(rotation, liveIDs: live.map(\.id), now: now)
        var moments: Set<Date> = [now]
        if let value = section.value {
            let end = rotation?.changes(after: now, count: steps).last ?? now.addingTimeInterval(3_600)
            moments.formUnion(rotation?.changes(after: now, count: steps) ?? [])
            let limits = [value.generatedAt.addingTimeInterval(JarvisWidgetPolicy.staleAfter(.briefing)),
                          value.generatedAt.addingTimeInterval(maximumAge)] + live.map(\.expiresAt)
            moments.formUnion(limits.filter { $0 > now && $0 <= end })
        }
        return moments.sorted().map { at($0, section: section, rotation: rotation) }
    }
}

/// The rotation a widget keeps between reloads, in the App Group defaults.
public struct JarvisBriefingRotationStore {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults, key: String) {
        self.defaults = defaults; self.key = key
    }

    public static func appGroup(_ key: String) -> JarvisBriefingRotationStore? {
        UserDefaults(suiteName: "group.com.danaakesen.jarvis").map { .init(defaults: $0, key: key) }
    }

    public func load() -> JarvisBriefingRotation? {
        defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(JarvisBriefingRotation.self, from: $0) }
    }

    public func save(_ rotation: JarvisBriefingRotation?) {
        if let rotation, let data = try? JSONEncoder().encode(rotation) {
            defaults.set(data, forKey: key)
        } else {
            defaults.removeObject(forKey: key)
        }
    }
}
