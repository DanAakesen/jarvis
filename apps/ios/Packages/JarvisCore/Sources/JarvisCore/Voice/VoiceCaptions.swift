public struct VoiceCaptionEntry: Identifiable, Equatable, Sendable {
    public let id: String
    public let speaker: ConversationRole
    public internal(set) var text: String

    public init(id: String, speaker: ConversationRole, text: String) {
        self.id = id
        self.speaker = speaker
        self.text = text
    }
}

public struct VoiceCaptions: Equatable, Sendable {
    private static let maximumEventIDs = 8_192

    public private(set) var entries: [VoiceCaptionEntry] = []
    private var seenEventIDs = Set<String>()

    public init() {}

    public var user: String {
        entries.last(where: { $0.speaker == .dan })?.text ?? ""
    }

    public var assistant: String {
        entries.last(where: { $0.speaker == .jarvis })?.text ?? ""
    }

    public mutating func receive(_ message: VoiceServerMessage) {
        switch message {
        case .transcriptionDelta(let delta, let itemID, let eventID):
            guard markEvent(eventID) else { return }
            append(delta, to: itemID, speaker: .dan)
        case .transcriptionCompleted(let transcript, let itemID, _):
            upsert(transcript, id: itemID, speaker: .dan)
        case .responseCreated(let responseID, _):
            if !entries.contains(where: { $0.id == responseID && $0.speaker == .jarvis }) {
                entries.append(.init(id: responseID, speaker: .jarvis, text: ""))
            }
        case .assistantTranscriptDelta(let delta, let responseID, let eventID):
            guard markEvent(eventID) else { return }
            append(delta, to: responseID, speaker: .jarvis)
        case .responseCancelled(let responseID):
            guard let index = entries.firstIndex(where: { $0.id == responseID }),
                  entries[index].speaker == .jarvis,
                  entries[index].text.isEmpty else { return }
            entries.remove(at: index)
        default:
            break
        }
    }

    private mutating func append(_ delta: String, to id: String, speaker: ConversationRole) {
        // Live deltas usually belong to the last entries; still accept a late delta for an older turn.
        if let index = entries.lastIndex(where: { $0.id == id && $0.speaker == speaker }) {
            entries[index].text += delta
        } else {
            entries.append(.init(id: id, speaker: speaker, text: delta))
        }
    }

    private mutating func upsert(_ text: String, id: String, speaker: ConversationRole) {
        if let index = entries.lastIndex(where: { $0.id == id && $0.speaker == speaker }) {
            entries[index].text = text
        } else {
            entries.append(.init(id: id, speaker: speaker, text: text))
        }
    }

    private mutating func markEvent(_ eventID: String?) -> Bool {
        guard let eventID else { return true }
        guard seenEventIDs.insert(eventID).inserted else { return false }
        if seenEventIDs.count > Self.maximumEventIDs {
            seenEventIDs.removeAll(keepingCapacity: true)
            seenEventIDs.insert(eventID)
        }
        return true
    }
}

/// Compact Voice caption selection used when a visual window is on screen: one receded previous line above the
/// prominent current caption, while earlier lines remain available on demand.
public struct VoiceCaptionDisplay: Equatable, Sendable {
    public let previous: VoiceCaptionEntry?
    public let current: VoiceCaptionEntry?
    public let hiddenEarlierCount: Int

    public var hasEarlierHistory: Bool {
        hiddenEarlierCount > 0
    }

    public static func compact(from entries: [VoiceCaptionEntry]) -> VoiceCaptionDisplay {
        let nonEmpty = entries.filter { !$0.text.allSatisfy(\.isWhitespace) }
        guard let current = nonEmpty.last else {
            return .init(previous: nil, current: nil, hiddenEarlierCount: 0)
        }
        let previous = nonEmpty.count >= 2 ? nonEmpty[nonEmpty.count - 2] : nil
        return .init(previous: previous, current: current, hiddenEarlierCount: max(0, nonEmpty.count - 2))
    }
}

/// Live-tail following state for compact Voice captions so one growing multiline entry stays anchored to its newest
/// line, while respecting manual upward scrolling during that entry and resuming cleanly on a new turn or when
/// returning from expanded history.
public struct VoiceCaptionCompactFollow: Equatable, Sendable {
    private var follow = ChatFollowState()
    private var lastCurrentID: String?
    private var lastCurrentText: String?

    public init() {}

    public var shouldFollow: Bool {
        follow.shouldFollow
    }

    @discardableResult
    public mutating func captionChanged(to current: VoiceCaptionEntry?) -> Bool {
        guard let current else {
            lastCurrentID = nil
            lastCurrentText = nil
            return false
        }
        if current.id != lastCurrentID {
            lastCurrentID = current.id
            lastCurrentText = current.text
            follow.messageSent()
            return true
        }
        guard current.text != lastCurrentText else { return false }
        lastCurrentText = current.text
        return follow.messageArrived()
    }

    @discardableResult
    public mutating func scrollPhaseChanged(_ phase: ChatFollowState.Phase) -> Bool {
        follow.scrollPhaseChanged(phase)
    }

    @discardableResult
    public mutating func viewportChanged(
        from old: ChatFollowState.Viewport,
        to new: ChatFollowState.Viewport
    ) -> Bool {
        follow.viewportChanged(from: old, to: new)
    }

    public mutating func resumedCompactMode() {
        follow.messageSent()
    }
}

/// Layout maths for compact Voice captions so short lines sit optically balanced between the state row and the bottom
/// controls while overflowing captions pin their history toggle at the top and use the full scroll height.
public enum VoiceCaptionLayout {
    /// Optical vertical centering ratio (< 0.5 keeps short captions slightly above geometric centre, matching the
    /// approved Voice phone design while removing the large dead void above the bottom controls).
    public static let shortCaptionCenterRatio = 0.42

    /// Minimum height reserved for compact Voice captions under a window so the optional previous-line / history row
    /// and at least one full readable current line remain visible as Dynamic Type scales up while preserving the 96 pt
    /// standard baseline.
    public static func compactMinimumHeight(
        scaledOlderFontSize: Double,
        scaledCurrentFontSize: Double,
        lineSpacing: Double = 4,
        bottomPadding: Double = 12,
        baseMinimum: Double = VoiceStageLayout.compactCaptionsMinHeight
    ) -> Double {
        let safeBase = baseMinimum.isFinite && baseMinimum > 0
            ? baseMinimum
            : VoiceStageLayout.compactCaptionsMinHeight
        guard scaledOlderFontSize.isFinite, scaledOlderFontSize > 0,
              scaledCurrentFontSize.isFinite, scaledCurrentFontSize > 0 else {
            return safeBase
        }
        let safeLineSpacing = lineSpacing.isFinite ? max(0, lineSpacing) : 0
        let safeBottom = bottomPadding.isFinite ? max(0, bottomPadding) : 0
        let headerLineHeight = (scaledOlderFontSize * 1.25).rounded(.up)
        let currentReadableHeight = (scaledCurrentFontSize * 1.45).rounded(.up)
        let needed = headerLineHeight + safeLineSpacing + currentReadableHeight + safeBottom
        return needed.isFinite ? max(safeBase, needed) : safeBase
    }

    public static func shortCaptionTopPadding(
        availableHeight: Double,
        headerHeight: Double,
        contentHeight: Double,
        lineSpacing: Double
    ) -> Double {
        guard availableHeight > 0, contentHeight > 0 else { return 0 }
        let headerBlock = headerHeight > 0 ? headerHeight + max(0, lineSpacing) : 0
        let total = headerBlock + contentHeight
        let spare = availableHeight - total
        guard spare > 1 else { return 0 }
        return spare * shortCaptionCenterRatio
    }
}
