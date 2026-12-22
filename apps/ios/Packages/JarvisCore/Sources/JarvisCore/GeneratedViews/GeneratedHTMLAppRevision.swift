import Foundation

/// Rules that keep one interactive answer a single, current copy: a revision keeps its artifact, a replayed or
/// out-of-order live update changes nothing, and a block already visible is not drawn a second time.
public enum GeneratedHTMLAppRevision {
    /// A page showing `current` only gives way to a result that is not older. A result without a version cannot be
    /// ordered, so it is accepted as the newest the server has.
    public static func accepts(current: Int?, incoming: Int?) -> Bool {
        guard let current, let incoming else { return true }
        return incoming >= current
    }

    /// What a pinned answer says about the version that was asked for.
    public enum VersionConfirmation: Equatable, Sendable {
        /// Nothing was pinned, or the answer names the version asked for.
        case exact
        /// A version was asked for and the server's answer does not name one (a backend that does not report it yet).
        case unreported
        /// The answer names a different version than the one asked for.
        case mismatched
    }

    public static func confirm(requested: Int?, answered: Int?) -> VersionConfirmation {
        guard let requested else { return .exact }
        guard let answered else { return .unreported }
        return requested == answered ? .exact : .mismatched
    }

    /// A page asked for one saved version shows exactly that one: a different version in the answer is refused, so a
    /// reopened history entry never shows another revision. An answer that names no version is taken as asked, which
    /// keeps a backend that does not report the version working; it is never taken as a match for a different one.
    public static func servesRequestedVersion(_ requested: Int?, answered: Int?) -> Bool {
        confirm(requested: requested, answered: answered) != .mismatched
    }

    /// Parses a server timestamp with or without fractional seconds; nil when it is not one.
    public static func instant(_ value: String?) -> Date? {
        guard let value else { return nil }
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = precise.date(from: value) { return date }
        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: value)
    }
}

/// Decides whether a live view command is new. Commands arrive over a stream that can redeliver one, and two
/// updates to the same view can arrive out of order; either must leave the view as it is.
public struct WorkspaceViewCommandLedger: Equatable, Sendable {
    public enum Decision: Equatable, Sendable {
        case apply
        case duplicate
        case superseded
    }

    private static let commandLimit = 256
    private static let viewLimit = 64

    private var commandOrder: [String] = []
    private var commandDecisions: [String: Decision] = [:]
    private var newestByView: [String: Date] = [:]
    private var viewOrder: [String] = []

    public init() {}

    /// Records `commandId` and says what to do with it. A command is applied at most once: a repeat is a duplicate.
    /// Only an update is ordered: one stamped before the newest already applied to the same view is superseded. A
    /// create is an explicit open (also of a saved item, which carries the time it was created), so it always applies
    /// and never lowers what the ledger knows is newest.
    public mutating func admit(commandId: String, viewId: String, updatedAt: String?, isUpdate: Bool) -> Decision {
        if commandDecisions[commandId] != nil { return .duplicate }
        var decision = Decision.apply
        if let instant = GeneratedHTMLAppRevision.instant(updatedAt) {
            if isUpdate, let newest = newestByView[viewId], instant < newest {
                decision = .superseded
            } else {
                if newestByView[viewId] == nil {
                    viewOrder.append(viewId)
                    if viewOrder.count > Self.viewLimit { newestByView.removeValue(forKey: viewOrder.removeFirst()) }
                }
                newestByView[viewId] = max(newestByView[viewId] ?? instant, instant)
            }
        }
        commandOrder.append(commandId)
        commandDecisions[commandId] = decision
        if commandOrder.count > Self.commandLimit { commandDecisions.removeValue(forKey: commandOrder.removeFirst()) }
        return decision
    }

    /// A closed or dismissed view starts over: whatever opens it next is judged on its own. Redelivery of commands
    /// already seen is still refused.
    public mutating func forget(viewId: String) {
        newestByView.removeValue(forKey: viewId)
        viewOrder.removeAll { $0 == viewId }
    }

    public mutating func forgetViews() {
        newestByView.removeAll()
        viewOrder.removeAll()
    }

    /// A new session or account starts with nothing remembered.
    public mutating func reset() {
        self = WorkspaceViewCommandLedger()
    }
}

extension HtmlArtifact {
    /// True when both show the same page. Whether Dan has pinned the item changes nothing the page shows, so it never
    /// justifies loading the page again and losing what he changed in it.
    public func showsSamePage(as other: HtmlArtifact) -> Bool {
        id == other.id && kind == other.kind && title == other.title && html == other.html
            && sources == other.sources && createdAt == other.createdAt && version == other.version
    }
}

/// Which live pages exist, in the order they were last asked for. Kept apart from the web views so the rules for
/// keeping, dropping and clearing them can be tested: a page keeps its state while it is shown or recently seen, and
/// nothing survives a new account.
public struct HTMLAppSessionRegistry<Value> {
    /// Which hosts share one live page. Chat's row and the full-screen window it opens replay a saved page and share
    /// it, so Dan keeps what he changed in it. The live window of a Voice view is its own page: an older Chat row that
    /// replays the same artifact at the same version must never take the page from the window Dan is looking at.
    public enum Scope: Equatable, Sendable {
        case replay
        case live(viewId: String)
    }

    public static func key(artifactId: String, version: Int?, scope: Scope = .replay) -> String {
        let page = "\(artifactId.lowercased())|\(version.map(String.init) ?? "latest")"
        switch scope {
        case .replay: return page
        case .live(let viewId): return "live:\(viewId.count):\(viewId)|\(page)"
        }
    }

    private var values: [String: Value] = [:]
    private var order: [String] = []

    public init() {}

    public mutating func value(for key: String, make: () -> Value) -> Value {
        order.removeAll { $0 == key }
        order.append(key)
        if let existing = values[key] { return existing }
        let created = make()
        values[key] = created
        return created
    }

    /// Drops hidden pages beyond `limit`, oldest first, and returns them.
    @discardableResult
    public mutating func evictHidden(keeping limit: Int, isVisible: (Value) -> Bool) -> [Value] {
        var hidden = order.filter { key in values[key].map { !isVisible($0) } ?? false }
        var dropped: [Value] = []
        while hidden.count > limit {
            let key = hidden.removeFirst()
            order.removeAll { $0 == key }
            if let value = values.removeValue(forKey: key) { dropped.append(value) }
        }
        return dropped
    }

    @discardableResult
    public mutating func removeAll() -> [Value] {
        let dropped = order.compactMap { values[$0] }
        values.removeAll()
        order.removeAll()
        return dropped
    }

    public var count: Int { values.count }
}

extension ChatBlock {
    /// The exact artifact and version a block shows, for an HTML app saved with its version; nil for any other block.
    public var htmlAppIdentity: String? {
        guard let artifactVersion, case .view(.htmlApp(let envelope)) = content else { return nil }
        return "\(envelope.data.artifactId.lowercased())#\(artifactVersion)"
    }
}

extension Collection where Element == ChatBlock {
    /// The blocks of one message with a repeat of an HTML app removed. Only the same artifact at the same version
    /// counts as a repeat, never a matching title or the artifact alone, so a revision stays beside what it revised.
    public var withoutRepeatedHTMLApps: [ChatBlock] {
        var seen: Set<String> = []
        return filter { block in
            guard let identity = block.htmlAppIdentity else { return true }
            return seen.insert(identity).inserted
        }
    }
}
