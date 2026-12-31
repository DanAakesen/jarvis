import Foundation

/// A task completion tapped on the Watch: in the Smart Stack, in a task list or on a task page. All three record it in
/// `WatchTaskDoneQueue`, and the Watch app hands it to the iPhone at most once.
public struct WatchTaskDoneEntry: Codable, Equatable, Sendable, Identifiable {
    /// `queued`: has not reached the server, the only state that is sent. `uncertain`: handed to the iPhone, no answer
    /// yet. `unconfirmed`: whether the task was completed is unknown. `changed`: refused because the line is no longer
    /// what was tapped. `failed`: refused. `confirmed`: the server showed it done; never stored.
    public enum State: String, Codable, Sendable {
        case queued, uncertain, unconfirmed, changed, failed, confirmed

        /// What the task list and the task page say about a tap that is not shown done.
        public var message: String {
            switch self {
            case .queued: "Not sent yet."
            case .uncertain: "Sent. Not confirmed yet."
            case .unconfirmed: "Couldn't confirm Done."
            case .changed: "Task changed. Done wasn't applied."
            case .failed: "Not done. Jarvis refused it."
            case .confirmed: "Completed."
            }
        }
    }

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

    /// The entry after its one send. The server knows a task by its note and line, so an id that is gone from the open
    /// list, or taken by another line, proves nothing either way.
    public func after(_ result: WatchTaskDoneResult) -> Self {
        var next = self
        switch result {
        case .confirmed: next.state = .confirmed
        case .unsent: next.state = .queued
        case .changed: next.state = .changed
        case .refused: next.state = .failed
        case .uncertain: next.state = .unconfirmed
        }
        return next
    }
}

public enum WatchTaskDoneResult: Equatable, Sendable {
    /// `unsent`: the iPhone says nothing left it, so the same tap may go out later.
    case confirmed, unsent, changed, refused, uncertain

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

    private static func classify(_ failure: WatchTaskMutationFailure) -> Self {
        switch failure.code {
        case WatchTaskMutationFailure.notSent.code: .unsent
        case "task_conflict": .changed
        default: failure.outcomeUnknown ? .uncertain : .refused
        }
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
        /// The task changed, so the tap was not applied.
        case changed
        case failed
        case nothing
        /// The Watch holds no task list it may offer.
        case unknown
    }

    public let task: VaultTask?
    public let status: Status
    /// Taps the Watch app still has to send or get an answer for.
    public let pending: Int
    /// The send count the card's task was read at; Done carries it.
    public let revision: Int

    /// A tap that could not be completed or confirmed comes first, then the first task not tapped, then one still
    /// waiting. A tapped task is never shown as done.
    public init(tasks: [VaultTask]?, queue: [WatchTaskDoneEntry], revision: Int = 0) {
        let waiting = queue.filter(\.isPending)
        pending = waiting.count
        self.revision = revision
        let queued = Set(queue.map(\.id))
        if let stopped = queue.first(where: { !$0.isPending }) {
            task = stopped.task
            status = stopped.state == .failed ? .failed : stopped.state == .changed ? .changed : .unconfirmed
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
    /// Sends one request. It calls `leaving` just before the request leaves the Watch.
    public typealias Send = @MainActor (WatchRequest, _ leaving: @escaping @MainActor () throws -> Void) async throws -> WatchReply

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

    /// Raised by every send that was answered or given up on. Any of them can have moved lines, so a row read before it
    /// is not sent. A read must have been asked for at the current revision to count as fresh.
    public var revision: Int { count("revision") }

    /// A notification may have changed a task outside the row queue.
    public func invalidateTaskRows() {
        try? write(Data(String(revision + 1).utf8), "revision")
    }

    /// True while the saved Smart Stack preview was read before the last send was settled.
    public var previewIsStale: Bool { count("preview") < revision }

    public func previewRead(at revision: Int) {
        try? write(Data(String(revision).utf8), "preview")
    }

    /// The Smart Stack card for the saved preview, which offers nothing once a send has made that preview old.
    public func card(preview tasks: [VaultTask]?) -> WatchNextTaskCard {
        WatchNextTaskCard(tasks: previewIsStale ? nil : tasks, queue: entries(), revision: revision)
    }

    /// Records a tap on a row read at `revision`, once per task while it waits. Nil, and nothing recorded, when a send
    /// has been settled since that read. A settled message for the task is replaced: the row was read after it.
    @discardableResult
    public func enqueue(_ task: VaultTask, readAt revision: Int, now: Date = Date(),
                        requestID: UUID = UUID()) throws -> WatchTaskDoneEntry? {
        guard revision == self.revision else { return nil }
        if let existing = entry(task.id), existing.isPending { return existing }
        let entry = WatchTaskDoneEntry(task: task, requestID: requestID, tappedAt: now)
        try save(entry)
        return entry
    }

    public func save(_ entry: WatchTaskDoneEntry) throws {
        guard WatchTaskValidation.fingerprint(entry.id) else { throw WatchFailure.invalidRequest }
        try write(JSONEncoder().encode(entry), "\(entry.id).json")
    }

    /// Sends every waiting tap, one at a time, including ones recorded while it runs. Only one call may run at once.
    /// `isCurrent` is false after a sign-out: nothing more is sent or stored. `settled` gets what each tap came to.
    @MainActor
    public func flush(isCurrent: @MainActor () -> Bool = { true }, send: Send,
                      settled: @MainActor (WatchTaskDoneEntry) -> Void = { _ in }) async {
        var tried: Set<UUID> = []
        while isCurrent(), let entry = entries().first(where: { $0.isPending && !tried.contains($0.requestID) }) {
            tried.insert(entry.requestID)
            let next = await deliver(entry, send: send)
            guard isCurrent() else { return }
            if next.state == .confirmed { delete(next.id) } else { try? save(next) }
            if next.state != .queued { invalidateTaskRows() }
            settled(next)
            // The link or the iPhone is down: the others wait too.
            if next.state == .queued { return }
        }
    }

    /// Nothing past the iPhone knows the request id, so a tap that may have arrived is never sent again: a replay can
    /// tick an identical line that has moved into the tapped one's place, or a repeating task's next occurrence.
    @MainActor
    private func deliver(_ entry: WatchTaskDoneEntry, send: Send) async -> WatchTaskDoneEntry {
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
        // It never left the Watch, so it waits for the next connection, unless it can never be sent.
        if case .failure = result, outcome != .refused, self.entry(entry.id)?.state == .queued { return entry }
        return entry.after(outcome)
    }

    /// Removes a message Dan has seen. A tap still waiting is kept.
    public func dismiss(_ taskID: String) {
        if entry(taskID)?.isPending == false { delete(taskID) }
    }

    public func clear() {
        try? FileManager.default.removeItem(at: directory)
    }

    private func delete(_ taskID: String) {
        guard WatchTaskValidation.fingerprint(taskID) else { return }
        try? FileManager.default.removeItem(at: directory.appendingPathComponent("\(taskID).json"))
    }

    private func count(_ name: String) -> Int {
        (try? String(contentsOf: directory.appendingPathComponent(name), encoding: .utf8)).flatMap(Int.init) ?? 0
    }

    private func write(_ data: Data, _ name: String) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent(name)
        #if canImport(Darwin)
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: file, options: .atomic)
        #endif
    }
}
