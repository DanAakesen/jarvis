import Foundation

/// A task completion tapped in the Smart Stack. The widget extension has no sign-in and no phone link, so it only
/// records the tap; the Watch app sends it, with the same request id, until the iPhone gives a confirmed answer.
public struct WatchTaskDoneEntry: Codable, Equatable, Sendable, Identifiable {
    /// `queued`: not sent yet. `uncertain`: sent without a confirmed answer. `failed`: not done.
    public enum State: String, Codable, Sendable { case queued, uncertain, failed }

    /// Exactly the version that was tapped, so the server refuses it if the task changed since.
    public let task: VaultTask
    public let requestID: UUID
    public let tappedAt: Date
    public var state: State

    public var id: String { task.id }

    public init(task: VaultTask, requestID: UUID = UUID(), tappedAt: Date, state: State = .queued) {
        self.task = task; self.requestID = requestID; self.tappedAt = tappedAt; self.state = state
    }

    public func request() throws -> WatchRequest {
        .init(action: .completeWatchTask, itemID: task.id, data: try WatchCodec.encode(task), flag: true, id: requestID)
    }

    /// The entry after a send, nil when nothing is left to do. `stillOpen` is asked only when the task had changed:
    /// a retry that finds it gone from the open list means the earlier, unconfirmed send did it.
    public func after(_ result: WatchTaskDoneResult, stillOpen: Bool? = nil) -> Self? {
        var next = self
        switch result {
        case .confirmed:
            return nil
        case .changed:
            if state == .uncertain, stillOpen == false { return nil }
            next.state = state == .uncertain && stillOpen == nil ? .uncertain : .failed
        case .refused:
            next.state = .failed
        case .uncertain:
            next.state = .uncertain
        }
        return next
    }
}

public enum WatchTaskDoneResult: Equatable, Sendable {
    case confirmed, changed, refused, uncertain

    public static func classify(_ result: Result<WatchReply, Error>, task: VaultTask) -> Self {
        switch result {
        case .success(let reply):
            if let failure = reply.taskError { return classify(failure) }
            guard let data = reply.data, let write = try? JSONDecoder().decode(VaultTaskWrite.self, from: data),
                  write.id == task.id, write.path == task.path, write.done else { return .uncertain }
            return .confirmed
        case .failure(let error):
            if let failure = error as? WatchTaskMutationFailure { return classify(failure) }
            if (error as? WatchFailure) == .invalidRequest { return .refused }
            return .uncertain
        }
    }

    private static func classify(_ failure: WatchTaskMutationFailure) -> Self {
        if failure.code == "task_conflict" || failure.code == "http_409" { return .changed }
        return !failure.outcomeUnknown && !failure.retryable ? .refused : .uncertain
    }
}

/// What the Smart Stack's next-task card shows.
public struct WatchNextTaskCard: Equatable, Sendable {
    public enum Status: Equatable, Sendable {
        case ready
        /// Tapped and waiting for the Watch app or for a confirmed answer.
        case waiting(WatchTaskDoneEntry.State)
        case failed
        case nothing
        /// The Watch holds no task list.
        case unknown
    }

    public let task: VaultTask?
    public let status: Status
    /// Taps not yet confirmed, besides a shown failure.
    public let pending: Int

    /// A tap that failed comes first, then the first task not tapped, then one still waiting. A tapped task is never
    /// shown as done.
    public init(tasks: [VaultTask]?, queue: [WatchTaskDoneEntry]) {
        let waiting = queue.filter { $0.state != .failed }
        pending = waiting.count
        let queued = Set(queue.map(\.id))
        if let failed = queue.first(where: { $0.state == .failed }) {
            task = failed.task; status = .failed
        } else if let next = tasks?.first(where: { !$0.done && !queued.contains($0.id) }) {
            task = next; status = .ready
        } else if let first = waiting.first {
            task = first.task; status = .waiting(first.state)
        } else {
            task = nil; status = tasks == nil ? .unknown : .nothing
        }
    }
}

/// One file per task, so the widget extension and the app never rewrite each other's entries.
public struct WatchTaskDoneQueue: Sendable {
    private let directory: URL

    public init(directory: URL) {
        self.directory = directory
    }

    #if canImport(Darwin)
    public static func appGroup() -> Self? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.danaakesen.jarvis")
            .map { Self(directory: $0.appendingPathComponent("watch-task-done", isDirectory: true)) }
    }
    #endif

    public func entries() -> [WatchTaskDoneEntry] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "json" }
            .compactMap { try? JSONDecoder().decode(WatchTaskDoneEntry.self, from: Data(contentsOf: $0)) }
            .sorted { $0.tappedAt < $1.tappedAt }
    }

    public func entry(_ taskID: String) -> WatchTaskDoneEntry? {
        entries().first { $0.id == taskID }
    }

    /// Records a tap once per task: a second tap while the first waits changes nothing. A failed one starts again.
    @discardableResult
    public func enqueue(_ task: VaultTask, now: Date = Date(), requestID: UUID = UUID()) throws -> WatchTaskDoneEntry {
        if let existing = entry(task.id), existing.state != .failed { return existing }
        let entry = WatchTaskDoneEntry(task: task, requestID: requestID, tappedAt: now)
        try save(entry)
        return entry
    }

    public func save(_ entry: WatchTaskDoneEntry) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(entry)
        #if canImport(Darwin)
        try data.write(to: url(entry.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url(entry.id), options: .atomic)
        #endif
    }

    public func remove(_ taskID: String) {
        guard let file = try? url(taskID) else { return }
        try? FileManager.default.removeItem(at: file)
    }

    public func clear() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func url(_ taskID: String) throws -> URL {
        guard WatchTaskValidation.fingerprint(taskID) else { throw WatchFailure.invalidRequest }
        return directory.appendingPathComponent("\(taskID).json")
    }
}
