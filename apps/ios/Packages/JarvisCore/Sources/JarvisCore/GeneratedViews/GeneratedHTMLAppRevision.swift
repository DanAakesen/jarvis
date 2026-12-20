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

    /// A page asked for one saved version shows exactly that one: a different version in the answer is refused, so a
    /// reopened history entry never shows another revision. An answer that names no version is taken as asked.
    public static func servesRequestedVersion(_ requested: Int?, answered: Int?) -> Bool {
        guard let requested, let answered else { return true }
        return requested == answered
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
    /// An update stamped before the newest one already applied to the same view is superseded.
    public mutating func admit(commandId: String, viewId: String, updatedAt: String?) -> Decision {
        if commandDecisions[commandId] != nil { return .duplicate }
        var decision = Decision.apply
        if let instant = GeneratedHTMLAppRevision.instant(updatedAt) {
            if let newest = newestByView[viewId], instant < newest {
                decision = .superseded
            } else {
                if newestByView[viewId] == nil {
                    viewOrder.append(viewId)
                    if viewOrder.count > Self.viewLimit { newestByView.removeValue(forKey: viewOrder.removeFirst()) }
                }
                newestByView[viewId] = instant
            }
        }
        commandOrder.append(commandId)
        commandDecisions[commandId] = decision
        if commandOrder.count > Self.commandLimit { commandDecisions.removeValue(forKey: commandOrder.removeFirst()) }
        return decision
    }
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
