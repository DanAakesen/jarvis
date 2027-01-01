import Foundation
import Observation

/// What the Azure and GitHub tabs of Usage (#2300) have read, kept by the page so switching tabs does not read again.
/// Each figure loads on its own, apart from the `/usage` report: a server without the routes shows that on these two
/// tabs only, and Tasks and agents keeps working.
///
/// What is held belongs to one signed-in client: a different one empties the store, so a figure is never shown under
/// another account, and a read still running for the old account is dropped when it ends, whatever way it ends. When a
/// read cannot give the bill, the budget or the subscription, the newest good one for the same window stays on screen
/// with its own read time (`JarvisAzureUsage.carryingLastGood`). After a failure the page waits
/// (`JarvisUsageReadPolicy`) instead of asking a throttled provider on every tab switch.
@MainActor @Observable
public final class JarvisProviderUsageStore {
    public struct Slot<Value> {
        public var value: Value?
        public var receivedAt: Date?
        /// The last read failed. With a value, that value is the one shown, marked as old.
        public var failure: JarvisInsightsFailure?
        public var failedAt: Date?
        /// A provider asked to be left alone until then.
        public var throttledUntil: Date?
        public var isLoading = false

        public init() {}
    }

    public struct AzureKey: Hashable, Sendable {
        public let period: JarvisUsagePeriod
        public let groupBy: String

        public init(period: JarvisUsagePeriod, groupBy: String) {
            self.period = period
            self.groupBy = groupBy
        }
    }

    public private(set) var azure: [AzureKey: Slot<JarvisAzureUsage>] = [:]
    public private(set) var github = Slot<JarvisUsagePart<JarvisGitHubUsage>>()
    private weak var owner: JarvisUsageClient?
    @ObservationIgnored private var waiters: [AzureKey?: [CheckedContinuation<Void, Never>]] = [:]
    /// Counts account changes. A read that finishes under an older count is dropped on every path (value, failure and
    /// cancellation), so a late answer for one account never lands on, or clears the loading state of, another.
    private var ownerGeneration = 0

    /// When a read ended. Injected so a test can end one after midnight UTC.
    private let clock: @MainActor () -> Date

    public init(clock: @escaping @MainActor () -> Date = { Date() }) { self.clock = clock }

    /// Forgets everything when the signed-in client is not the one the figures were read with.
    public func adopt(_ client: JarvisUsageClient) {
        guard owner !== client else { return }
        owner = client
        ownerGeneration += 1
        for readers in waiters.values { for reader in readers { reader.resume() } }
        waiters = [:]
        azure = [:]
        github = Slot()
    }

    /// What may be drawn for this client. Before the page has adopted it, or for another account's figures, nothing.
    public func azureSlot(_ key: AzureKey, for client: JarvisUsageClient?) -> Slot<JarvisAzureUsage> {
        guard let client, owner === client else { return Slot() }
        return azure[key] ?? Slot()
    }

    public func githubSlot(for client: JarvisUsageClient?) -> Slot<JarvisUsagePart<JarvisGitHubUsage>> {
        guard let client, owner === client else { return Slot() }
        return github
    }

    /// What the GitHub tab and its header draw: a figure for a month that has ended is never drawn, so just after
    /// midnight UTC on the 1st the page shows loading (or the failure) until the new month's read lands.
    public func githubSlot(for client: JarvisUsageClient?, now: Date) -> Slot<JarvisUsagePart<JarvisGitHubUsage>> {
        var slot = githubSlot(for: client)
        if let held = slot.value, !held.isCurrent(now: now) {
            slot.value = nil
            slot.receivedAt = nil
        }
        return slot
    }

    /// What the Azure tab draws, and the one thing its header and bill both read. A read the day (or month) has moved
    /// past is never drawn, not even from the key's own slot, so the same key just after midnight shows a loading or
    /// failure state until the new read lands. While another grouping of the same period loads, the newest read of
    /// that period that still describes today stays on screen, so the page does not blank. Never another period.
    public func azureSlotOrSamePeriod(
        _ key: AzureKey, for client: JarvisUsageClient?, now: Date
    ) -> Slot<JarvisAzureUsage> {
        var own = azureSlot(key, for: client)
        if own.failure == .signInRequired || own.failure == .unavailable { return own }
        if let held = own.value, !held.isCurrent(now: now) {
            own.value = nil
            own.receivedAt = nil
        }
        guard own.value == nil, own.failure == nil, let client, owner === client else { return own }
        let neighbours = azure.filter { $0.key.period == key.period && $0.value.value?.isCurrent(now: now) == true }
        return neighbours.values.max { ($0.receivedAt ?? .distantPast) < ($1.receivedAt ?? .distantPast) } ?? own
    }

    // A rapid return can overlap the cancelled tab's last request. Recheck freshness when it finishes,
    // including the case where cancellation left no value. A nil key represents GitHub.
    private func finishRead(_ key: AzureKey?, generation: Int) {
        guard generation == ownerGeneration else { return }
        for reader in waiters.removeValue(forKey: key) ?? [] { reader.resume() }
    }

    public func loadAzure(_ key: AzureKey, client: JarvisUsageClient, force: Bool, now: Date = Date()) async {
        guard !Task.isCancelled else { return }
        adopt(client)
        let generation = ownerGeneration
        let joined = azure[key]?.isLoading == true
        if joined {
            await withCheckedContinuation { waiters[key, default: []].append($0) }
            guard !Task.isCancelled, generation == ownerGeneration else { return }
        }
        var slot = azure[key] ?? Slot()
        guard !slot.isLoading else { return }
        // A figure for a window the day has moved past is dropped, not kept on screen until the cache lifetime ends.
        // The failure, its cooldown and a provider's wait stay: a throttled provider is not asked just because the
        // day turned. A figure that was read cleanly has no cooldown for the new window, so it reads at once.
        if let held = slot.value, !held.isCurrent(now: now) {
            slot.value = nil
            slot.receivedAt = nil
            if slot.failure == nil { slot.failedAt = nil }
            azure[key] = slot
        }
        guard Self.needsRead(slot, lifetime: JarvisUsageFreshness.azureLifetime, force: force && !joined, now: now)
        else { return }
        slot.isLoading = true
        azure[key] = slot
        defer { finishRead(key, generation: generation) }
        let outcome: Result<JarvisAzureUsage, Error>
        do {
            outcome = .success(try await client.azure(period: key.period, groupBy: key.groupBy))
        } catch {
            outcome = .failure(error)
        }
        guard generation == ownerGeneration else { return }
        // Start again from what is held now: another read may have landed while this one ran.
        var current = azure[key] ?? Slot()
        current.isLoading = false
        switch outcome {
        case .success(let fresh):
            current.value = fresh.carryingLastGood(from: azure.values.compactMap(\.value))
            current.receivedAt = clock()
            current.failure = nil
            current.throttledUntil = nil
            current.failedAt = fresh.hasUnreadPart || fresh.hasStalePart ? current.receivedAt : nil
        case .failure(let error) where error is CancellationError:
            break
        case .failure(let error):
            if JarvisReadFailure.withdrawsValue(error) {
                current.value = nil
                current.receivedAt = nil
            }
            current.failure = JarvisInsightsFailure(error)
            current.failedAt = clock()
            current.throttledUntil = JarvisUsageReadPolicy.throttledUntil(after: error, now: clock())
        }
        azure[key] = current
    }

    public func loadGitHub(client: JarvisUsageClient, force: Bool, now: Date = Date()) async {
        guard !Task.isCancelled else { return }
        adopt(client)
        let generation = ownerGeneration
        let joined = github.isLoading
        if joined {
            await withCheckedContinuation { waiters[nil, default: []].append($0) }
            guard !Task.isCancelled, generation == ownerGeneration else { return }
        }
        guard !github.isLoading else { return }
        // A figure for a month that has ended is dropped, never reused or carried. The failure, its cooldown and a
        // provider's wait stay, so a throttled provider is not asked just because the month turned.
        if let held = github.value, !held.isCurrent(now: now) {
            github.value = nil
            github.receivedAt = nil
            if github.failure == nil { github.failedAt = nil }
        }
        guard Self.needsRead(github, lifetime: JarvisUsageFreshness.githubLifetime, force: force && !joined, now: now)
        else { return }
        github.isLoading = true
        defer { finishRead(nil, generation: generation) }
        var outcome = await readGitHub(client)
        guard generation == ownerGeneration else { return }
        // The answer may land after midnight UTC on the 1st: what was held for the month that ended is not carried.
        var completed = clock()
        // An answer for a month that has ended (a read begun before midnight, or a server still on last month) is
        // never stored. The month is read once more, and only once: if that is old as well, the read fails and the
        // owner can retry, with the usual wait after a failure, so there is no loop and no endless spinner.
        if case .success(let part) = outcome, !part.isCurrent(now: completed) {
            outcome = await readGitHub(client)
            guard generation == ownerGeneration else { return }
            completed = clock()
            if case .success(let again) = outcome, !again.isCurrent(now: completed) {
                outcome = .failure(JarvisInsightsError.invalidResponse)
            }
        }
        github.isLoading = false
        if let held = github.value, !held.isCurrent(now: completed) {
            github.value = nil
            github.receivedAt = nil
        }
        switch outcome {
        case .success(let fresh):
            github.value = fresh.carryingLastGood(github.value)
            github.receivedAt = completed
            github.failure = nil
            github.throttledUntil = nil
            // The provider's own stale flag counts like a failed refresh: the page waits before asking again.
            switch fresh {
            case .unavailable, .ok(_, _, true, _): github.failedAt = completed
            default: github.failedAt = nil
            }
        case .failure(let error) where error is CancellationError:
            break
        case .failure(let error):
            if JarvisReadFailure.withdrawsValue(error) {
                github.value = nil
                github.receivedAt = nil
            }
            github.failure = JarvisInsightsFailure(error)
            github.failedAt = completed
            github.throttledUntil = JarvisUsageReadPolicy.throttledUntil(after: error, now: completed)
        }
    }

    private func readGitHub(_ client: JarvisUsageClient) async -> Result<JarvisUsagePart<JarvisGitHubUsage>, Error> {
        do {
            return .success(try await client.github())
        } catch {
            return .failure(error)
        }
    }

    private static func needsRead<Value>(
        _ slot: Slot<Value>, lifetime: TimeInterval, force: Bool, now: Date
    ) -> Bool {
        JarvisUsageReadPolicy.needsRead(
            hasValue: slot.value != nil, receivedAt: slot.receivedAt, failedAt: slot.failedAt,
            throttledUntil: slot.throttledUntil, lifetime: lifetime, force: force, now: now
        )
    }
}
