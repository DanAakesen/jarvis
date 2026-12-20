import Foundation

/// The identity the backend gives a Voice HTML visual it delivers: the id of the Chat history block that replays it
/// and the saved artifact version the live page shows. Both must be present and valid; anything less is a legacy or
/// incomplete delivery and never changes what Chat shows.
public struct HTMLDeliveryIdentity: Equatable, Sendable {
    public let id: String
    public let artifactVersion: Int

    public init?(id: String?, artifactVersion: Int?) {
        guard let id, let artifactVersion, artifactVersion >= 1,
              !id.isEmpty, id.utf16.count <= 256,
              id.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) && !CharacterSet.whitespacesAndNewlines.contains($0) }) else {
            return nil
        }
        self.id = id
        self.artifactVersion = artifactVersion
    }
}

/// One Chat history visual that the live Voice visual stands in for while it is on screen.
public struct HTMLDeliveryHide: Equatable, Sendable {
    public let id: String
    public let artifactId: String
    public let artifactVersion: Int

    /// Only the block with this id that shows this artifact at this version. Any other block, an older or newer
    /// version of the artifact, and a block without a saved version are left alone.
    public func hides(_ block: ChatBlock) -> Bool {
        block.id == id && block.htmlAppIdentity == "\(artifactId)#\(artifactVersion)"
    }
}

extension Collection where Element == ChatBlock {
    /// The blocks that remain once the history visuals a live Voice visual stands in for are taken out.
    public func excluding(_ hidden: [HTMLDeliveryHide]) -> [ChatBlock] {
        guard !hidden.isEmpty else { return Array(self) }
        return filter { block in !hidden.contains { $0.hides(block) } }
    }
}

/// Which delivered Voice HTML visuals are live on this phone and which of them Chat may leave out of its replay.
///
/// A delivered visual is pinned to its saved version, so the live page and the Chat replay are one page. Chat's copy
/// is hidden only while the live page is verified (the server answered exactly the pinned version), on screen, in the
/// session that delivered it, and still the view Voice presents. Closing, replacing, failing, leaving the screen,
/// reconnecting or resetting the session shows the replay again.
public struct HTMLDeliveryTracker: Equatable, Sendable {
    private struct Entry: Equatable, Sendable {
        let artifactId: String
        let identity: HTMLDeliveryIdentity
        let sessionId: String?
    }

    private var entries: [String: Entry] = [:]
    private var shownVersions: [String: Int] = [:]
    /// A view can be mounted twice for a moment while the screen changes, so a leaving copy must not unshow its successor.
    private var shownHosts: [String: Int] = [:]
    private var activeSessionId: String?

    public init() {}

    /// Notes what a create or update command delivered. A command without a complete delivery, or for any view other
    /// than an HTML app, clears what was known about the view, so a replacement is never judged by an earlier one.
    public mutating func record(viewId: String, view: GeneratedView, delivery: HTMLDeliveryIdentity?, sessionId: String?) {
        guard let delivery, case .htmlApp(let envelope) = view, !envelope.data.artifactId.isEmpty else {
            close(viewId: viewId)
            return
        }
        let entry = Entry(artifactId: envelope.data.artifactId.lowercased(), identity: delivery, sessionId: sessionId)
        // A later turn can deliver the same artifact at the same version to the same window: the page on screen is then
        // the same verified page, so only the replay it stands in for changes and no new report would ever follow.
        if let previous = entries[viewId] {
            if previous.artifactId != entry.artifactId
                || previous.identity.artifactVersion != entry.identity.artifactVersion
                || previous.sessionId != entry.sessionId {
                unshow(viewId: viewId)
            }
        } else {
            unshow(viewId: viewId)
        }
        entries[viewId] = entry
    }

    /// The version a delivered view's page is pinned to; nil for any view that was not delivered with an identity.
    public func pinnedVersion(viewId: String) -> Int? {
        entries[viewId]?.identity.artifactVersion
    }

    public mutating func setActiveSession(_ sessionId: String?) {
        activeSessionId = sessionId
    }

    /// The live page for `viewId` finished loading and the server answered exactly `version`, and it is on screen.
    /// A result for another artifact or version than the one delivered, or for a view that is no longer known, is
    /// late or foreign and changes nothing.
    public mutating func shown(viewId: String, artifactId: String, version: Int) {
        guard let entry = entries[viewId], entry.artifactId == artifactId.lowercased(),
              entry.identity.artifactVersion == version else { return }
        if shownVersions[viewId] != version { shownHosts[viewId] = 0 }
        shownVersions[viewId] = version
        shownHosts[viewId, default: 0] += 1
    }

    /// The live page left the screen or failed. A late report for a version that has since been replaced is ignored.
    public mutating func gone(viewId: String, version: Int) {
        guard shownVersions[viewId] == version else { return }
        let remaining = (shownHosts[viewId] ?? 1) - 1
        if remaining > 0 {
            shownHosts[viewId] = remaining
        } else {
            unshow(viewId: viewId)
        }
    }

    /// The view was minimised or hidden but may come back; the pin stays.
    public mutating func unshow(viewId: String) {
        shownVersions.removeValue(forKey: viewId)
        shownHosts.removeValue(forKey: viewId)
    }

    public mutating func unshowAll() {
        shownVersions.removeAll()
        shownHosts.removeAll()
    }

    /// The view was closed or replaced by something that is not a delivery.
    public mutating func close(viewId: String) {
        entries.removeValue(forKey: viewId)
        unshow(viewId: viewId)
    }

    public mutating func closeAll() {
        entries.removeAll()
        unshowAll()
    }

    /// What Chat leaves out now, given the view Voice presents.
    public func hidden(presentedViewId: String?) -> [HTMLDeliveryHide] {
        guard let presentedViewId, let activeSessionId,
              let entry = entries[presentedViewId], entry.sessionId == activeSessionId,
              shownVersions[presentedViewId] == entry.identity.artifactVersion else { return [] }
        return [HTMLDeliveryHide(
            id: entry.identity.id, artifactId: entry.artifactId, artifactVersion: entry.identity.artifactVersion
        )]
    }
}
