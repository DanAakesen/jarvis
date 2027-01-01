import Foundation

/// In memory only. The notification body helps the owner recognise a result. It never selects a write target.
public struct JarvisNotificationTap: Equatable, Sendable {
    public let item: JarvisGateItem
    public let account: String
    public let date: Date
    public let label: String
    /// An earlier request for this action may have landed, and nothing since has settled whether it did.
    public var unconfirmed: Bool

    public init(_ item: JarvisGateItem, account: String, date: Date = Date(), label: String = "",
                unconfirmed: Bool = false) {
        self.item = item
        self.account = account
        self.date = date
        self.label = String(label.trimmingCharacters(in: .whitespacesAndNewlines).prefix(96))
        self.unconfirmed = unconfirmed
    }

    /// The same action after an attempt. `wrote` is true once a request that can change something has left.
    public func after(wrote: Bool, settled: Bool) -> Self {
        var next = self
        next.unconfirmed = !settled && (unconfirmed || wrote)
        return next
    }
}

/// Each distinct action belongs to its own unlock attempt and keeps the original tap time, including on cold start.
/// Navigation still has a single slot. The same rules apply before and after the gate view attaches.
public struct JarvisNotificationGate {
    public typealias Outcome = JarvisHeldLinkOutcome<JarvisNotificationTap>
    private typealias Slot = JarvisHeldLink<JarvisNotificationTap>
    private var slots: [Slot] = []

    public init() {}

    public var nextExpiry: Date? {
        slots.compactMap { $0.link?.date }.min()?.addingTimeInterval(Slot.lifetime)
    }

    public mutating func receive(_ tap: JarvisNotificationTap, access: JarvisLinkAccess, now: Date) -> Outcome {
        guard now.timeIntervalSince(tap.date) <= Slot.lifetime else { return .dropped(tap) }
        if let key = tap.item.actionKey {
            guard !slots.contains(where: { $0.link?.item.actionKey == key && $0.link?.account == tap.account })
            else { return .nothing }
        } else {
            slots.removeAll { $0.link?.item.actionKey == nil }
        }
        var slot = Slot()
        let outcome = slot.receive(tap, access: access, now: tap.date)
        if outcome == .held { slots.append(slot) }
        return outcome
    }

    public mutating func accessChanged(_ access: JarvisLinkAccess, now: Date) -> [Outcome] {
        update { $0.accessChanged(access, now: now) }
    }

    public mutating func fellBackToPasscode() {
        for index in slots.indices { slots[index].fellBackToPasscode() }
    }

    public mutating func abandon() -> [Outcome] {
        update { $0.authenticationFailed() }
    }

    public mutating func expire(now: Date) -> [Outcome] {
        update { $0.expire(now: now) }
    }

    private mutating func update(_ change: (inout Slot) -> Outcome) -> [Outcome] {
        let results = slots.indices.map { change(&slots[$0]) }
        slots.removeAll { $0.link == nil }
        return results.filter { $0 != .nothing }
    }
}
