import CryptoKit
import JarvisCore
import SwiftUI

// The page layer the Watch screens share: a loader that holds what a screen read from the iPhone, and `WatchPage`,
// which shows the one state that applies (signed out, connecting, offline, failed, loading, empty) or the content.
// A screen owns no cache of its own: when the account signs out, the connection bumps `signOutGeneration`, every
// page clears its loader, and the signed-out state replaces the content.

enum WatchFailureText {
    /// The words for a failed read. A cancelled read has none: it is not a failure.
    static func message(_ error: Error, fallback: String = WatchFailure.failed.message) -> String? {
        if error is CancellationError { return nil }
        return (error as? WatchFailure)?.message ?? fallback
    }
}

// MARK: - Loaders

/// One value read from the iPhone. A newer load wins over an older one; a cancelled load changes nothing.
@MainActor
final class WatchLoader<Value>: ObservableObject {
    @Published private(set) var value: Value?
    @Published private(set) var isLoading = false
    @Published private(set) var failure: String?
    @Published private(set) var readAt: Date?
    private var token = UUID()

    func load(_ fetch: () async throws -> Value) async {
        let mine = UUID()
        token = mine
        isLoading = true
        failure = nil
        do {
            let result = try await fetch()
            guard token == mine else { return }
            if Task.isCancelled { isLoading = false; return }
            value = result
            readAt = Date()
            isLoading = false
        } catch {
            guard token == mine else { return }
            isLoading = false
            if Task.isCancelled { return }
            failure = WatchFailureText.message(error)
        }
    }

    /// Drops the value, the failure and any load in flight.
    func clear() {
        token = UUID()
        value = nil
        failure = nil
        readAt = nil
        isLoading = false
    }
}

struct WatchPagedResult<Item> {
    let items: [Item]
    let offset: Int
    let nextOffset: Int?
}

/// A list read page by page. The first page replaces the list, a later page extends it without repeats.
@MainActor
final class WatchPagedLoader<Item: Identifiable>: ObservableObject {
    @Published private(set) var items: [Item] = []
    @Published private(set) var nextOffset: Int?
    @Published private(set) var hasLoaded = false
    @Published private(set) var isLoading = false
    @Published private(set) var failure: String?
    @Published private(set) var readAt: Date?
    private var token = UUID()

    func load(reset: Bool, fetch: (Int) async throws -> WatchPagedResult<Item>) async {
        let mine = UUID()
        token = mine
        isLoading = true
        failure = nil
        do {
            let offset = reset ? 0 : nextOffset ?? 0
            let page = try await fetch(offset)
            guard token == mine else { return }
            if Task.isCancelled { isLoading = false; return }
            guard page.offset == offset, page.nextOffset.map({ $0 > offset }) ?? true else { throw WatchFailure.failed }
            if reset {
                items = page.items
            } else {
                let known = Set(items.map(\.id))
                items += page.items.filter { !known.contains($0.id) }
            }
            nextOffset = page.nextOffset
            hasLoaded = true
            readAt = Date()
            isLoading = false
        } catch {
            guard token == mine else { return }
            isLoading = false
            if Task.isCancelled { return }
            failure = WatchFailureText.message(error)
        }
    }

    func clear() {
        token = UUID()
        items = []
        nextOffset = nil
        hasLoaded = false
        failure = nil
        readAt = nil
        isLoading = false
    }
}

/// A request id that is the same every time the same payload is sent, so a retry after a lost reply carries the id of
/// the first attempt and the iPhone bridge can recognise it.
enum WatchRequestID {
    static func stable(for payload: Data) -> UUID {
        let digest = Array(SHA256.hash(data: payload).prefix(16))
        return UUID(uuid: (digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
                           digest[8], digest[9], digest[10], digest[11], digest[12], digest[13], digest[14], digest[15]))
    }
}

/// Drafts kept on disk so a save survives a restart (a task being written, a lift being logged). They belong to the
/// account that wrote them: sign-out removes them.
enum WatchLocalDrafts {
    static func discardAll() {
        let manager = FileManager.default
        guard let directory = try? manager.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: false),
              let names = try? manager.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name == "lift-capture.json" || (name.hasPrefix("watch-task-") && name.hasSuffix(".json")) {
            try? manager.removeItem(at: directory.appendingPathComponent(name))
        }
    }
}

// MARK: - Page

/// The frame of a screen that reads from the iPhone. The content builder runs only when there is something to show.
struct WatchPage<Content: View>: View {
    @EnvironmentObject private var connection: WatchConnection

    let hasLoaded: Bool
    let isEmpty: Bool
    let isLoading: Bool
    let failure: String?
    var loadingTitle = "Loading"
    let empty: WatchStateView
    let reload: () async -> Void
    let clear: () -> Void
    @ViewBuilder let content: Content

    private struct Trigger: Equatable {
        let reachable: Bool
        let signedOut: Bool
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                if let state = blockingState {
                    state
                } else {
                    notice
                    content
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .task(id: Trigger(reachable: connection.reachable, signedOut: connection.isSignedOut)) {
            if connection.reachable && !connection.isSignedOut { await reload() }
        }
        .refreshable {
            if !connection.isSignedOut { await reload() }
        }
        .onChange(of: connection.signOutGeneration) { _, _ in clear() }
        .onChange(of: connection.isSignedOut) { _, signedOut in if signedOut { clear() } }
        .onChange(of: failure) { _, failure in
            if failure == WatchFailure.signInRequired.message { clear() }
        }
    }

    private var isSignedOut: Bool {
        connection.isSignedOut || failure == WatchFailure.signInRequired.message
    }

    /// Signed out, Retry asks the iPhone whether it is signed in again; the page then reloads on its own.
    private func retry() {
        Task {
            if connection.isSignedOut { await connection.recheckSession() }
            if !connection.isSignedOut { await reload() }
        }
    }

    /// Signed out beats offline, offline beats failed, failed beats loading, and each beats the content.
    private var blockingState: WatchStateView? {
        #if DEBUG
        if let forced = WatchForcedState.view(empty: empty) { return forced }
        #endif
        if isSignedOut { return WatchStateView.signedOut(retry: retry) }
        if !hasLoaded {
            if !connection.reachable {
                return connection.connecting ? WatchStateView.loading("Connecting to iPhone")
                    : WatchStateView.offline(retry: retry)
            }
            if let failure { return WatchStateView.failed(failure, retry: retry) }
            return WatchStateView.loading(loadingTitle)
        }
        guard isEmpty else { return nil }
        if let failure, !isLoading { return WatchStateView.failed(failure, retry: retry) }
        return empty
    }

    /// Above content that is already on screen: the iPhone is away, or the last read failed.
    @ViewBuilder
    private var notice: some View {
        if !connection.reachable {
            HStack(spacing: WatchDesignMetrics.gap) {
                WatchStatusMark(kind: .caution)
                Text("iPhone not reachable").watchType(.small).foregroundStyle(WatchColor.inkMuted)
            }
            .accessibilityElement(children: .combine)
        } else if let failure {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                HStack(spacing: WatchDesignMetrics.gap) {
                    WatchStatusMark(kind: .critical)
                    Text(failure).watchType(.small).foregroundStyle(WatchColor.critical)
                }
                .accessibilityElement(children: .combine)
                WatchPill(title: "Retry", icon: .arrowClockwise, isSmall: true, isEnabled: !isLoading, action: retry)
            }
            .accessibilityElement(children: .contain)
        }
    }
}

#if DEBUG
/// Simulator captures of every state without a connection: `--watch-state=loading|offline|signedout|failed|empty`.
enum WatchForcedState {
    static var name: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard arguments.contains("--watch-fixture") else { return nil }
        return arguments.first { $0.hasPrefix("--watch-state=") }.map { String($0.dropFirst("--watch-state=".count)) }
    }

    static func view(empty: WatchStateView) -> WatchStateView? {
        switch name ?? "" {
        case "loading": return WatchStateView.loading()
        case "offline": return WatchStateView.offline(retry: {})
        case "signedout": return WatchStateView.signedOut(retry: {})
        case "failed": return WatchStateView.failed("This page could not load. Try again.", retry: {})
        case "empty": return empty
        default: return nil
        }
    }
}
#endif

// MARK: - Freshness

/// "Read 14:03" under what a page shows, and "not current" once the read is more than 15 minutes old.
struct WatchFreshness: View {
    let date: Date?
    var label = "Read"

    var body: some View {
        if let date {
            TimelineView(.periodic(from: .now, by: 60)) { context in
                let current = context.date >= date && context.date.timeIntervalSince(date) < 900
                Text(current
                     ? "\(label) \(date.formatted(date: .omitted, time: .shortened))"
                     : "\(label) \(date.formatted(date: .abbreviated, time: .shortened)) · not current")
                    .watchType(.small).foregroundStyle(WatchColor.inkMuted)
            }
        }
    }
}
