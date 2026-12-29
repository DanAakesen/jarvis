import Foundation

/// A task completion tapped in the Smart Stack. The widget extension has no sign-in and no phone link, so it only
/// records the tap; the Watch app sends it, with the same request id, until the iPhone gives a confirmed answer.
public struct WatchTaskDoneEntry: Codable, Equatable, Sendable, Identifiable {
    /// `queued`: not sent yet. `uncertain`: sent without a confirmed answer, so the same request is sent again.
    /// `unconfirmed`: the server no longer takes the tapped line, so whether the task was completed is unknown and
    /// nothing more is sent. `failed`: the request never left the iPhone.
    public enum State: String, Codable, Sendable { case queued, uncertain, unconfirmed, failed }

    /// Exactly the version that was tapped, so the server refuses it if the task changed since.
    public let task: VaultTask
    public let requestID: UUID
    public let tappedAt: Date
    public var state: State

    public var id: String { task.id }
    /// True while the Watch app still has to send it.
    public var isPending: Bool { state == .queued || state == .uncertain }

    public init(task: VaultTask, requestID: UUID = UUID(), tappedAt: Date, state: State = .queued) {
        self.task = task; self.requestID = requestID; self.tappedAt = tappedAt; self.state = state
    }

    public func request() throws -> WatchRequest {
        .init(action: .completeWatchTask, itemID: task.id, data: try WatchCodec.encode(task), flag: true, id: requestID)
    }

    /// The entry after a send, nil only when completion is confirmed. The server knows a task by its note and line, so
    /// an id that is gone from the open list, or taken by another line, proves nothing either way.
    public func after(_ result: WatchTaskDoneResult) -> Self? {
        var next = self
        switch result {
        case .confirmed:
            return nil
        case .changed:
            next.state = .unconfirmed
        case .refused:
            next.state = state == .uncertain ? .unconfirmed : .failed
        case .uncertain:
            next.state = .uncertain
        }
        return next
    }
}

public enum WatchTaskDoneResult: Equatable, Sendable {
    case confirmed, changed, refused, uncertain

    /// Whether the server's answer to this exact tick shows it done. A repeating task's completed line is written one
    /// below the tapped one, where its next occurrence now stands, so its id differs.
    public static func confirms(_ write: VaultTaskWrite, _ task: VaultTask) -> Bool {
        write.done && write.path == task.path &&
            (write.line == task.line && write.id == task.id || write.line == task.line + 1)
    }

    public static func classify(_ result: Result<WatchReply, Error>, task: VaultTask) -> Self {
        switch result {
        case .success(let reply):
            if let failure = reply.taskError { return classify(failure) }
            guard let data = reply.data, let write = try? JSONDecoder().decode(VaultTaskWrite.self, from: data),
                  confirms(write, task) else { return .uncertain }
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
        /// Tapped and waiting for the Watch app or for an answer.
        case waiting(WatchTaskDoneEntry.State)
        /// Whether the tap completed it is unknown.
        case unconfirmed
        case failed
        case nothing
        /// The Watch holds no task list.
        case unknown
    }

    public let task: VaultTask?
    public let status: Status
    /// Taps the Watch app still has to send or get an answer for.
    public let pending: Int

    /// A tap that could not be completed or confirmed comes first, then the first task not tapped, then one still
    /// waiting. A tapped task is never shown as done.
    public init(tasks: [VaultTask]?, queue: [WatchTaskDoneEntry]) {
        let waiting = queue.filter(\.isPending)
        pending = waiting.count
        let queued = Set(queue.map(\.id))
        if let stopped = queue.first(where: { !$0.isPending }) {
            task = stopped.task; status = stopped.state == .failed ? .failed : .unconfirmed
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

    /// Records a tap once per task: a second tap while the first waits changes nothing. A stopped one starts again.
    @discardableResult
    public func enqueue(_ task: VaultTask, now: Date = Date(), requestID: UUID = UUID()) throws -> WatchTaskDoneEntry {
        if let existing = entry(task.id), existing.isPending { return existing }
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
