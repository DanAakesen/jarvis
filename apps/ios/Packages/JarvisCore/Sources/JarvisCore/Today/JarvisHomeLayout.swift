import Foundation

/// The cards of Home that Dan can put in his own order. The Apple Health sync notice is not one of them: it stays
/// at the top while it has something to say. A card that is added to the app later is a new case here, so it needs
/// no migration of a stored order.
public enum JarvisHomeSection: String, CaseIterable, Sendable, Identifiable {
    case activity, briefing, delivery, due, pinnedNotes

    public var id: String { rawValue }
}

/// The order of the Home cards on this device. Everything not stored falls back to the default order: an order
/// saved before a card existed puts the new card last, and a card that is hidden right now (no pinned notes, no
/// connection) keeps its place and returns there.
public struct JarvisHomeLayout: Equatable, Sendable {
    public static let defaultOrder = JarvisHomeSection.allCases

    public private(set) var order: [JarvisHomeSection]

    public init() { order = Self.defaultOrder }

    /// Reads a stored order. Unknown or repeated names are dropped and the cards it does not name follow in their
    /// default order; nothing stored means the default.
    public init(stored: [String]?) {
        var seen = Set<JarvisHomeSection>()
        var read = (stored ?? []).compactMap(JarvisHomeSection.init(rawValue:)).filter { seen.insert($0).inserted }
        read.append(contentsOf: Self.defaultOrder.filter { !seen.contains($0) })
        order = read
    }

    public var stored: [String] { order.map(\.rawValue) }
    public var isDefault: Bool { order == Self.defaultOrder }

    /// The cards to draw, top to bottom: the ones that have something to show, in this order.
    public func visible(available: Set<JarvisHomeSection>) -> [JarvisHomeSection] {
        order.filter(available.contains)
    }

    /// Puts the visible cards in a new order. Names that are not visible, or repeat, are ignored and a visible card the
    /// list does not name follows in its current order, so an arrangement made while a card appeared or went away
    /// still lands. Cards that are not visible keep their place.
    public mutating func apply(visibleOrder: [JarvisHomeSection], available: Set<JarvisHomeSection>) {
        var seen = Set<JarvisHomeSection>()
        let named = visibleOrder.filter { available.contains($0) && seen.insert($0).inserted }
        var next = (named + visible(available: available).filter { !seen.contains($0) }).makeIterator()
        order = order.map { available.contains($0) ? (next.next() ?? $0) : $0 }
    }

    public mutating func reset() { order = Self.defaultOrder }
}

/// Keeps the Home order on this device. A default order is not stored, so a Home that was never arranged follows the
/// app's default as it grows.
public struct JarvisHomeLayoutStore {
    public static let key = "jarvis.home.sectionOrder"

    private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) { self.defaults = defaults }

    public func load() -> JarvisHomeLayout {
        JarvisHomeLayout(stored: defaults.stringArray(forKey: Self.key))
    }

    public func save(_ layout: JarvisHomeLayout) {
        if layout.isDefault { defaults.removeObject(forKey: Self.key) }
        else { defaults.set(layout.stored, forKey: Self.key) }
    }
}
