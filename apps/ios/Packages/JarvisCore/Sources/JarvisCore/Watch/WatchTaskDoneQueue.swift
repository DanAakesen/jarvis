import Foundation

/// A task completion tapped in the Smart Stack. The widget extension has no sign-in and no phone link, so it only
/// records the tap; the Watch app hands it to the iPhone at most once.
public struct WatchTaskDoneEntry: Codable, Equatable, Sendable, Identifiable {
    /// `queued`: has not left the Watch, the only state that is sent. `uncertain`: handed to the iPhone, no answer yet.
    /// `unconfirmed`: whether the task was completed is unknown. `failed`: known not to be completed by this tap.
    public enum State: String, Codable, Sendable { case queued, uncertain, unconfirmed, failed }

    /// Exactly the version that was tapped, so the server refuses it if the task changed since.
    public let task: VaultTask
    public let requestID: UUID
    public let tappedAt: Date
    public var state: State

    public var id: String { task.id }
    /// True while the Watch app still has to send it or get its answer.
    public var isPending: Bool { state == .queued || state == .uncertain }

    public init(task: VaultTask, requestID: UUID = UUID(), tappedAt: Date, state: State = .queued) {
        self.task = task; self.requestID = requestID; self.tappedAt = tappedAt; self.state = state
    }

    public func request() throws -> WatchRequest {
        .init(action: .completeWatchTask, itemID: task.id, data: try WatchCodec.encode(task), flag: true, id: requestID)
    }

    /// The entry after its one send, nil only when completion is confirmed. The server knows a task by its note and line,
    /// so an id that is gone from the open list, or taken by another line, proves nothing either way.
    public func after(_ result: WatchTaskDoneResult) -> Self? {
        var next = self
        switch result {
        case .confirmed: return nil
        case .refused: next.state = .failed
        case .uncertain: next.state = .unconfirmed
        }
        return next
    }
}

public enum WatchTaskDoneResult: Equatable, Sendable {
    case confirmed, refused, uncertain

    /// Whether the server's answer to this exact tick shows it done. A repeating task's completed line is written one
    /// below the tapped one, under its next occurrence, which then holds the tapped id; the answer must show both.
    public static func confirms(_ write: VaultTaskWrite, _ task: VaultTask) -> Bool {
        guard write.done, write.path == task.path else { return false }
        if write.line == task.line { return write.id == task.id }
        guard write.line == task.line + 1, write.text == task.text, let next = write.nextTask else { return false }
        return next.id == task.id && next.line == task.line && !next.done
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

    /// A conflict can mean the task was already ticked elsewhere, so it is not called undone.
    private static func classify(_ failure: WatchTaskMutationFailure) -> Self {
        failure.outcomeUnknown || failure.code == "task_conflict" ? .uncertain : .refused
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

    /// Records a tap once per task. Only one known not to be done can be tapped again: a waiting or unconfirmed one may
    /// already have completed the task, so it stays until Dan has dismissed it.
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

    /// Sends one waiting tap and says what it becomes, nil only when completion is confirmed. `send` calls `leaving` just
    /// before the request leaves the Watch. Nothing past the iPhone knows the request id, so from then on the tap is never
    /// sent again: a replay can tick an identical line that has moved into the tapped one's place.
    @MainActor
    public func deliver(
        _ entry: WatchTaskDoneEntry,
        send: @MainActor (WatchRequest, _ leaving: @escaping @MainActor () throws -> Void) async throws -> WatchReply
    ) async -> WatchTaskDoneEntry? {
        // Still marked from a send the system cut off.
        guard entry.state == .queued else { return entry.after(.uncertain) }
        var sending = entry
        sending.state = .uncertain
        let result: Result<WatchReply, Error>
        do {
            let request = try entry.request()
            result = .success(try await send(request) { try save(sending) })
        } catch { result = .failure(error) }
        let outcome = WatchTaskDoneResult.classify(result, task: entry.task)
        // It never left, so it waits for the next connection, unless it can never be sent.
        if case .failure = result, outcome != .refused, self.entry(entry.id)?.state == .queued { return entry }
        return entry.after(outcome)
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
