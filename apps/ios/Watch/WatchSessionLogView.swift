import Combine
import Foundation
import JarvisCore
import SwiftUI

@MainActor
final class WatchSessionLogModel: ObservableObject {
    static let shared = WatchSessionLogModel()
    @Published private(set) var draft = WatchSessionLogDraft()
    @Published private(set) var error: String?
    @Published private(set) var storageAvailable = true
    private var store: WatchSessionLogStore?
    /// Every write is refused while signed out: a request that failed because of the sign-out resumes after the
    /// drafts were deleted, and must not write the file back.
    private var signedOut: Bool { WatchConnection.shared.isSignedOut }

    init() { open() }

    func toggle(_ group: JarvisMuscleGroup) { apply { $0.toggle(group) } }
    func stepMinutes(up: Bool) { apply { $0.stepMinutes(up: up) } }

    func discard() {
        apply { $0.discard() }
        error = nil
    }

    func startAnother() {
        guard draft.phase == .saved else { return }
        apply { $0.startAnother() }
        error = nil
    }

    func save(connection: WatchConnection) async {
        guard connection.reachable, !connection.isSignedOut,
              let started = apply({ $0.beginSubmission(now: Date(), reachable: true) }),
              let input = started else { return }
        error = nil
        do {
            _ = try await connection.request(.init(action: .logWorkout, data: WatchCodec.encode(input)))
            finish { $0.receiveSaved() }
            // Asks for new counts at once. They, and the complications, include the session only when the iPhone reads
            // every training source; until then the last complete counts stay.
            Task { await connection.refreshHealth() }
        } catch {
            let failure = error as? WatchFailure
            if signedOut || failure == .signInRequired { return }
            self.error = failure?.message
            finish { $0.failSubmission(failure) }
        }
    }

    /// Sign-out drops the pending session: its file is already removed, so start from an empty draft.
    func reset() {
        error = nil
        storageAvailable = true
        draft = WatchSessionLogDraft()
        store = nil
        open()
    }

    /// The outcome of a sent request is shown even when the Watch cannot write it down; after a restart the unwritten
    /// draft is retried under the same key.
    private func finish(_ outcome: (inout WatchSessionLogDraft) -> Void) {
        guard !signedOut else { return }
        apply(outcome)
        outcome(&draft)
    }

    @discardableResult
    private func apply<T>(_ change: (inout WatchSessionLogDraft) -> T) -> T? {
        guard storageAvailable, !signedOut, let store else { return nil }
        do {
            let result = try store.update(change)
            draft = store.draft
            return result
        } catch {
            storageFailure()
            return nil
        }
    }

    private func open() {
        do {
            let store = try WatchSessionLogStore(fileURL: Self.fileURL())
            self.store = store
            draft = store.draft
        } catch { storageFailure() }
    }

    private static func fileURL() throws -> URL? {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--watch-fixture") { return nil }
        #endif
        return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                           appropriateFor: nil, create: true)
            .appendingPathComponent("session-log.json")
    }

    private func storageFailure() {
        storageAvailable = false
        error = "Could not keep this session safely. Restart Jarvis on your Watch before saving."
    }
}

struct WatchSessionLogView: View {
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @StateObject private var session = WatchSessionLogModel.shared

    private var draft: WatchSessionLogDraft { session.draft }
    private var canEdit: Bool { draft.canEdit && session.storageAvailable }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                if connection.isSignedOut {
                    WatchStateView.signedOut(retry: { Task { await connection.recheckSession() } })
                } else if draft.phase == .saved {
                    saved
                } else {
                    entry
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Log session")
        .navigationBarTitleDisplayMode(.inline)
        .watchKeepsOpen(.editing, when: draft.holdsWork)
        .onDisappear { session.startAnother() }
    }

    @ViewBuilder private var saved: some View {
        WatchStateView(icon: .checkmarkCircleFill, title: "Saved", message: nil)
        WatchFactRow(label: draft.startedAt?.formatted(date: .abbreviated, time: .shortened) ?? "Session",
                     value: summary)
        if draft.isCardioOnly {
            WatchNote(text: "Cardio alone is not counted as gym or run. On iPhone it is under \(draft.iPhonePlace).")
        }
        WatchPill(title: "Done", kind: .go, action: { dismiss() })
        WatchPill(title: "Log another", isEnabled: session.storageAvailable, action: session.startAnother)
    }

    @ViewBuilder private var entry: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: WatchDesignMetrics.gap),
                                 count: dynamicTypeSize.isAccessibilitySize ? 1 : 2),
                  spacing: WatchDesignMetrics.gap) {
            ForEach(JarvisMuscleGroup.allCases) { group in
                WatchChoiceChip(title: group.title, isOn: draft.muscleGroups.contains(group), isEnabled: canEdit,
                                identifier: "watch.session.group.\(group.rawValue)") { session.toggle(group) }
            }
        }
        WatchStepper(
            title: "Minutes", value: draft.durationMinutes?.formatted() ?? "—",
            canDecrease: draft.durationMinutes != nil,
            canIncrease: (draft.durationMinutes ?? 0) < JarvisTrainingLimits.minutes.upperBound, isEnabled: canEdit,
            decrease: { session.stepMinutes(up: false) }, increase: { session.stepMinutes(up: true) }
        )
        if draft.muscleGroups.isEmpty { WatchNote(text: "Pick at least one muscle group.") }
        if draft.phase != .editing, let started = draft.startedAt {
            WatchFactRow(label: "Session time", value: started.formatted(date: .abbreviated, time: .shortened))
        }
        if draft.phase == .uncertain {
            WatchNote(text: "Save not confirmed. Retry saves it once, at this time. Check \(draft.iPhonePlace) on "
                        + "your iPhone before discarding.", kind: .caution)
        }
        if let error = session.error { WatchNote(text: error, kind: .critical) }
        if !connection.reachable {
            WatchNote(text: "Open Jarvis on your iPhone to connect. Nothing is sent offline.", kind: .caution)
        }
        WatchPill(title: saveTitle, kind: .go,
                  isEnabled: draft.canSubmit && session.storageAvailable && connection.reachable,
                  identifier: "watch.session.save") {
            Task { await session.save(connection: connection) }
        }
        WatchPill(title: draft.phase == .uncertain ? "Discard" : "Cancel",
                  kind: draft.phase == .uncertain ? .stop : .plain,
                  isEnabled: draft.phase != .submitting, identifier: "watch.session.cancel") {
            session.discard()
            dismiss()
        }
    }

    private var saveTitle: String {
        switch draft.phase {
        case .submitting: "Saving…"
        case .uncertain: "Retry save"
        default: "Save"
        }
    }

    private var summary: String {
        let groups = draft.muscleGroups.map(\.title).joined(separator: ", ")
        return draft.durationMinutes.map { "\(groups) · \($0) min" } ?? groups
    }
}

struct WatchLogSessionShortcut: View {
    var body: some View {
        NavigationLink(value: WatchRoute.logSession) {
            WatchNewEntryLabel(title: "Log session")
        }.buttonStyle(.plain).accessibilityIdentifier("watch.logSession")
    }
}
