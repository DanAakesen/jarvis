import Foundation

public struct PresentedWorkspaceView: Equatable, Identifiable, Sendable {
    public let viewId: String
    public let view: GeneratedView

    public init(viewId: String, view: GeneratedView) {
        self.viewId = viewId
        self.view = view
    }

    public var id: String { viewId }
}

public enum VoiceWindowAction: String, Sendable {
    case previous, next, close
}

public struct VoiceVisualHistory: Equatable, Sendable {
    public private(set) var windows: [PresentedWorkspaceView] = []
    private var closed: Set<String> = []
    private var presentationGenerations: [String: UInt64] = [:]
    private var nextPresentationGeneration: UInt64 = 0
    private var followUp = VoiceFollowUpWindowTracker()
    public var entries: [PresentedWorkspaceView] { windows.filter { !closed.contains($0.id) } }
    public private(set) var selectedID: String?

    public init() {}

    public func generation(for id: String) -> UInt64 {
        presentationGenerations[id] ?? 0
    }

    public mutating func setToolWorkActive(_ isWorking: Bool) {
        followUp.update(isWorking: isWorking, entries: entries, generationForID: generation(for:))
    }

    /// True only while active tool work is running on a follow-up turn and `visual` was already open with the exact
    /// same identity, content, and presentation generation before that work began.
    public func isPreviousResult(_ visual: PresentedWorkspaceView) -> Bool {
        followUp.isPreviousResult(visual, generation: generation(for: visual.id))
    }

    public var previousResultIDs: Set<String> {
        Set(entries.filter { isPreviousResult($0) }.map(\.id))
    }

    public mutating func present(_ visual: PresentedWorkspaceView) {
        closed.remove(visual.id)
        nextPresentationGeneration &+= 1
        presentationGenerations[visual.id] = nextPresentationGeneration
        if let index = windows.firstIndex(where: { $0.id == visual.id }) {
            windows[index] = visual
        } else {
            windows.append(visual)
        }
        selectedID = visual.id
        followUp.windowUpdated(id: visual.id)
    }

    public mutating func select(_ id: String) {
        guard entries.contains(where: { $0.id == id }) else { return }
        selectedID = id
    }

    public var selected: PresentedWorkspaceView? {
        entries.first { $0.id == selectedID }
    }

    @discardableResult
    public mutating func apply(_ action: VoiceWindowAction) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == selectedID }) else { return false }
        switch action {
        case .close:
            dismiss(entries[index].id)
        case .previous, .next:
            let neighbour = index + (action == .previous ? -1 : 1)
            guard entries.indices.contains(neighbour) else { return false }
            selectedID = entries[neighbour].id
        }
        return true
    }

    public mutating func dismissAll() {
        closed = Set(windows.map(\.id))
        selectedID = nil
        followUp.clearBaseline()
    }

    public mutating func dismiss(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        closed.insert(id)
        followUp.windowUpdated(id: id)
        if selectedID == id {
            selectedID = entries.isEmpty ? nil : entries[min(index, entries.count - 1)].id
        }
    }
}

/// Snapshots already-open complete Voice windows when a follow-up tool run begins so only those unchanged prior
/// results dim and carry "Previous result". Freshly presented or updated same-ID windows are never tagged stale.
public struct VoiceFollowUpWindowTracker: Equatable, Sendable {
    public struct Snapshot: Equatable, Sendable {
        public let view: GeneratedView
        public let generation: UInt64

        public init(view: GeneratedView, generation: UInt64) {
            self.view = view
            self.generation = generation
        }
    }

    private var isTrackingWork = false
    private var baseline: [String: Snapshot] = [:]

    public init() {}

    public mutating func update(
        isWorking: Bool,
        entries: [PresentedWorkspaceView],
        generationForID: (String) -> UInt64
    ) {
        guard isWorking else {
            isTrackingWork = false
            baseline.removeAll()
            return
        }
        if !isTrackingWork {
            isTrackingWork = true
            baseline = Dictionary(
                uniqueKeysWithValues: entries.compactMap { entry -> (String, Snapshot)? in
                    guard entry.view.workspaceSource?.status != .running else { return nil }
                    return (entry.id, Snapshot(view: entry.view, generation: generationForID(entry.id)))
                }
            )
        } else {
            let currentByID = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
            baseline = baseline.filter { id, snapshot in
                guard let current = currentByID[id],
                      current.view.workspaceSource?.status != .running,
                      current.view == snapshot.view,
                      generationForID(id) == snapshot.generation else { return false }
                return true
            }
        }
    }

    public mutating func windowUpdated(id: String) {
        baseline.removeValue(forKey: id)
    }

    public mutating func clearBaseline() {
        baseline.removeAll()
    }

    public func isPreviousResult(_ entry: PresentedWorkspaceView, generation: UInt64) -> Bool {
        guard isTrackingWork,
              entry.view.workspaceSource?.status != .running,
              let snapshot = baseline[entry.id] else { return false }
        return entry.view == snapshot.view && generation == snapshot.generation
    }
}

/// Measured height preference for a compact Voice window, keyed per window ID in SwiftUI preferences so sibling
/// pages in the carousel never overwrite the selected page's measured fit.
public enum VoiceWindowSizing: Equatable, Sendable {
    case fit(Double)
    case fill

    public static func fitsCompactSummary(for view: GeneratedView) -> Bool {
        switch view {
        case .chart, .text, .detail, .list, .status: true
        default: false
        }
    }

    public static func merge(
        _ existing: inout [String: VoiceWindowSizing],
        with next: [String: VoiceWindowSizing]
    ) {
        existing.merge(next) { _, new in new }
    }

    public static func resolvedNeededHeight(
        selectedID: String?,
        isExpanded: Bool,
        sizings: [String: VoiceWindowSizing],
        pagerHeight: Double
    ) -> Double? {
        guard !isExpanded,
              let selectedID,
              case .fit(let summaryHeight) = sizings[selectedID],
              summaryHeight.isFinite, summaryHeight > 0 else { return nil }
        return summaryHeight + max(0, pagerHeight)
    }
}
public enum VoiceVerticalSwipe: Equatable, Sendable {
    case up, down

    public init?(translation: CGSize, minimumDistance: CGFloat) {
        let vertical = abs(translation.height)
        guard vertical >= minimumDistance, vertical > abs(translation.width) else { return nil }
        self = translation.height < 0 ? .up : .down
    }
}
