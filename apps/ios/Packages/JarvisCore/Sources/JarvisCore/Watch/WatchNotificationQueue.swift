import Foundation

/// A process restart leaves the sign-in intact. Only the phone's sign-in and sign-out rotate this identifier.
public extension JarvisOpeningMemory {
    var watchNotificationSession: UUID? { UUID(uuidString: account) }
}

public extension WatchRequest {
    /// An obsolete notification must never make the Watch discard its drafts. Only the owner session itself can do that.
    func checkNotificationSession(_ account: UUID?, suspended: Bool) throws {
        guard !suspended else { throw WatchFailure.unavailable }
        guard let account else { throw WatchFailure.failed }
        switch action {
        case .answerReminder: guard reminder(for: account) != nil else { throw WatchFailure.failed }
        case .respondToNotification: guard response(for: account) != nil else { throw WatchFailure.failed }
        case .dashboard: break
        default: throw WatchFailure.invalidRequest
        }
    }
}

/// In memory only. Taps wait for the live phone check and run one at a time. Nothing resends on reconnect.
/// Each result stays until its own alert is dismissed, even if another notification arrives in the meantime.
public struct WatchNotificationQueue<Tap: Sendable>: Sendable {
    public struct Item: Sendable {
        public let id = UUID()
        let key: String
        public let tap: Tap
        fileprivate let retry: Tap
        fileprivate let receivedAt: Date
        fileprivate var session: UUID?
        fileprivate let label: String?
        /// An earlier request for this action may have landed, and nothing since has settled whether it did.
        public let unconfirmed: Bool
    }

    public struct Receipt: Identifiable, Sendable {
        public let id = UUID()
        public let message: String
        public var retry: Tap?
        public var confirmDelete: Tap?
        public var showTasks = false
        public var session: UUID?
        fileprivate var label: String?
        public var unconfirmed = false

        /// Kept for a Retry pressed before the account is confirmed again. Only `title` may show it.
        public var retryLabel: String? { label }

        /// The visible notification body is for recognition only. It never leaves this Watch or selects a task.
        public func title(confirmed: UUID?) -> String {
            guard let confirmed, confirmed == session, let label, !label.isEmpty else { return "Notification" }
            return label
        }
    }

    private var waiting: [Item] = []
    private var current: Item?
    private var sent = false
    public private(set) var receipts: [Receipt] = []
    public var hasPending: Bool { !waiting.isEmpty }
    public init() {}

    @discardableResult
    public mutating func enqueue(_ tap: Tap, key: String, retry: Tap, receivedAt: Date, session: UUID?, label: String?,
                                 unconfirmed: Bool = false) -> Bool {
        guard current?.key != key, !waiting.contains(where: { $0.key == key }) else { return false }
        let title = label.map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(96)) }
        waiting.append(Item(key: key, tap: tap, retry: retry, receivedAt: receivedAt, session: session, label: title,
                            unconfirmed: unconfirmed))
        return true
    }

    public mutating func next(confirmed: UUID?, now: Date) -> Item? {
        guard current == nil else { return nil }
        while !waiting.isEmpty {
            var item = waiting.removeFirst()
            guard let confirmed, item.session == nil || item.session == confirmed,
                  now.timeIntervalSince(item.receivedAt) <= JarvisHeldLink<JarvisReminderAction>.lifetime else {
                notSent(item, changed: confirmed != nil && item.session != nil && item.session != confirmed)
                continue
            }
            item.session = confirmed
            current = item
            sent = false
            return item
        }
        return nil
    }

    /// Called immediately before WCSession sends. If the Watch has left the foreground, the item has already retired.
    public mutating func leaving(_ item: Item, confirmed: UUID?, now: Date) throws {
        guard current?.id == item.id, !sent, let confirmed, confirmed == item.session,
              now.timeIntervalSince(item.receivedAt) <= JarvisHeldLink<JarvisReminderAction>.lifetime else {
            throw CancellationError()
        }
        sent = true
    }

    @discardableResult
    public mutating func finish(_ item: Item, message: String, retry: Bool = false,
                                confirmDelete: Tap? = nil, showTasks: Bool = false, unconfirmed: Bool = false) -> Bool {
        guard current?.id == item.id else { return false }
        current = nil
        guard sent else { notSent(item); return false }
        receipts.append(Receipt(message: message, retry: retry ? item.retry : nil, confirmDelete: confirmDelete,
                                showTasks: showTasks, session: item.session, label: item.label,
                                unconfirmed: unconfirmed))
        return true
    }

    public mutating func dismiss(_ id: UUID) {
        receipts.removeAll { $0.id == id }
    }

    public mutating func confirmed(_ session: UUID?) {
        for index in receipts.indices where receipts[index].session != nil && receipts[index].session != session {
            receipts[index] = Receipt(message: "Your sign-in changed. Check Jarvis on your iPhone.")
        }
    }

    public mutating func background() {
        if let current, !sent {
            notSent(current)
            self.current = nil
        }
        for item in waiting { notSent(item) }
        waiting.removeAll()
        receipts.removeAll { $0.confirmDelete != nil }
    }

    public mutating func signOut() {
        let lost = current != nil || hasPending || receipts.contains(where: \.unconfirmed)
        self = Self()
        if lost {
            receipts.append(Receipt(message: "Couldn’t confirm the result. Sign in on your iPhone and check Jarvis.",
                                    unconfirmed: true))
        }
    }

    private mutating func notSent(_ item: Item, changed: Bool = false) {
        // Leaving before a retry says nothing about the earlier request.
        let outcome = item.unconfirmed ? "Couldn’t confirm the result." : "Not sent."
        receipts.append(Receipt(message: outcome + (changed ? " Your sign-in changed." : "") + " Check Jarvis on your iPhone.",
                                retry: changed ? nil : item.retry, session: changed ? nil : item.session,
                                label: changed ? nil : item.label, unconfirmed: item.unconfirmed))
    }
}
