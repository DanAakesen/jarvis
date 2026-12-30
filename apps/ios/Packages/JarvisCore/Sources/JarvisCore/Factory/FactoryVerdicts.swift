import Foundation
import Observation

// Dan's verdict on a tested item (#2946). It is bound to the project, the issue and the tested revision, waits a few
// seconds for Undo, then is sent. A lost answer resends the same request, so the server saves it once.

public enum FactoryVerdict: String, Codable, Sendable {
    case approved, failed
}

public enum FactoryFailureReason: String, Codable, CaseIterable, Identifiable, Sendable {
    case notThere = "not_there"
    case doesNotWork = "doesnt_work"
    case looksWrong = "looks_wrong"
    case crashes
    case tooSlow = "too_slow"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .notThere: "Not there"
        case .doesNotWork: "Doesn\u{2019}t work"
        case .looksWrong: "Looks wrong"
        case .crashes: "Crashes"
        case .tooSlow: "Too slow"
        }
    }
}

/// What Dan picked and wrote for a failed test.
public struct FactoryFailureDraft: Codable, Equatable, Sendable {
    /// The longest note the service accepts, in UTF-16 units. A longer one stays in the draft and is not sent.
    public static let maximumNote = 2_000

    public var reasons: Set<FactoryFailureReason>
    public var note: String

    public init(reasons: Set<FactoryFailureReason> = [], note: String = "") {
        self.reasons = reasons
        self.note = note
    }

    public var trimmedNote: String? {
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }

    /// How far the note is over the limit, so the sheet can say it.
    public var noteOverflow: Int { max((trimmedNote?.utf16.count ?? 0) - Self.maximumNote, 0) }

    public var isSendable: Bool { (!reasons.isEmpty || trimmedNote != nil) && noteOverflow == 0 }
}

/// The body of `POST /factory/issues/:number/verdict`. A retry sends exactly this again.
public struct FactoryVerdictRequest: Codable, Equatable, Sendable {
    public let project: String
    public let revision: String
    public let requestId: String
    public let verdict: FactoryVerdict
    public let reasons: [FactoryFailureReason]
    public let note: String?

    public init(
        project: String, revision: String, requestID: UUID, verdict: FactoryVerdict, draft: FactoryFailureDraft? = nil
    ) {
        let draft = verdict == .failed ? draft : nil
        self.project = project
        self.revision = revision
        requestId = requestID.uuidString.lowercased()
        self.verdict = verdict
        reasons = draft.map { draft in FactoryFailureReason.allCases.filter(draft.reasons.contains) } ?? []
        note = draft?.trimmedNote
    }

    public var isValid: Bool {
        isValidFactoryID(project) && !revision.isEmpty && (verdict == .approved || !reasons.isEmpty || note != nil)
            && (note?.utf16.count ?? 0) <= FactoryFailureDraft.maximumNote
    }

    public var draft: FactoryFailureDraft? {
        verdict == .failed ? .init(reasons: Set(reasons), note: note ?? "") : nil
    }

    func isSameAnswer(as other: Self) -> Bool {
        project == other.project && revision == other.revision && verdict == other.verdict && reasons == other.reasons
            && note == other.note
    }
}

public struct FactoryVerdictReceipt: Decodable, Equatable, Sendable {
    public let requestId: String
    public let verdict: FactoryVerdict
    public let issue: Int
    public let project: String
}

public enum FactoryVerdictFailure: Error, Equatable, Sendable {
    /// The test changed since it was read, or it already has an answer.
    case stale
    case refused
    case noAccess
    /// The service said it saved nothing of this attempt.
    case unavailable
    /// The answer was lost: it may or may not be saved.
    case unconfirmed

    init(_ error: JarvisClientError) {
        self = switch error {
        case .httpStatus(409): .stale
        case .httpStatus(408): .unconfirmed
        case .httpStatus(400..<500), .invalidRequest: .refused
        case .notOwner, .signInRequired: .noAccess
        default: .unconfirmed
        }
    }
}

public protocol FactoryVerdictSending: Sendable {
    /// Returns once the server confirms this exact request is saved; throws `FactoryVerdictFailure`.
    func sendVerdict(_ request: FactoryVerdictRequest, issue: Int) async throws -> FactoryVerdictReceipt
}

extension JarvisFactoryClient: FactoryVerdictSending {
    public func sendVerdict(_ request: FactoryVerdictRequest, issue: Int) async throws -> FactoryVerdictReceipt {
        guard request.isValid, issue > 0 else { throw FactoryVerdictFailure.refused }
        struct Refusal: Decodable { let code: String? }
        do {
            // One attempt, so the outcome describes it: an automatic retry could hide a lost first answer behind a
            // "nothing saved". Dan's retry sends the same request id.
            let response = try await client.performAuthenticatedRequest(
                method: .post, path: ["factory", "issues", String(issue), "verdict"],
                body: try JSONEncoder().encode(request), idempotent: false, additionalSuccessStatuses: [409, 503])
            guard response.body.count <= Self.maximumResponseBytes else { throw FactoryVerdictFailure.unconfirmed }
            switch response.statusCode {
            case 200:
                guard let receipt = try? JSONDecoder().decode(FactoryVerdictReceipt.self, from: response.body) else {
                    throw FactoryVerdictFailure.unconfirmed
                }
                return receipt
            case 409:
                throw FactoryVerdictFailure.stale
            case 503:
                // A gateway's 503 can follow a request the service received; only its own word says nothing was saved.
                let code = (try? JSONDecoder().decode(Refusal.self, from: response.body))?.code
                throw code == "unavailable" ? FactoryVerdictFailure.unavailable : .unconfirmed
            default:
                throw FactoryVerdictFailure.unconfirmed
            }
        } catch let error as JarvisClientError {
            throw FactoryVerdictFailure(error)
        }
    }
}

public struct FactoryVerdictEntry: Codable, Equatable, Identifiable, Sendable {
    public enum Phase: String, Codable, Sendable {
        /// Waiting for Undo, then sending, then confirmed by the server.
        case holding, sending, saved
        case stale, refused, noAccess, unavailable, unconfirmed
        /// Words that were sent and nothing has shown to have arrived. Never sent again by itself.
        case kept
    }

    public let issue: Int
    public let request: FactoryVerdictRequest
    public internal(set) var phase: Phase
    /// The first request for this test that was sent without a certain answer: it may still be saved.
    public internal(set) var unanswered: FactoryVerdictRequest?

    public var id: String { request.requestId }
    public var projectID: String { request.project }

    /// While it waits, sends or is saved, the test is off the list.
    public var hidesTest: Bool { phase == .holding || phase == .sending || phase == .saved }

    public var draft: FactoryFailureDraft? { request.draft }

    /// The latest failed answer sent for this test, the one holding what he wrote.
    var wordsRequest: FactoryVerdictRequest? {
        [request, unanswered].compactMap { $0 }.first { $0.verdict == .failed }
    }

    /// Back on the list, though an answer for it may still be saved.
    public var mayStillSave: Bool {
        unanswered != nil && [.refused, .noAccess, .unavailable, .unconfirmed].contains(phase)
    }

    /// The row's words for a verdict that is not confirmed.
    public var problem: String? {
        switch phase {
        case .stale: "Check again"
        case .refused, .noAccess, .unavailable, .unconfirmed: mayStillSave ? "Not confirmed" : "Not saved, try again"
        case .holding, .sending, .saved, .kept: nil
        }
    }

    public var explanation: String? {
        if mayStillSave, let unanswered {
            return unanswered.verdict == .approved
                ? "Your approval may still go through. Approve again to check."
                : "Your failed result may still go through. Send it again to check."
        }
        return switch phase {
        case .stale: "This changed or already has an answer. Check it again."
        case .refused: "Jarvis did not accept it. Nothing changed."
        case .noAccess: "Jarvis did not allow it. Nothing changed."
        case .unavailable: "Jarvis was unavailable. Nothing was saved."
        case .holding, .sending, .saved, .unconfirmed, .kept: nil
        }
    }
}

public protocol FactoryVerdictStorage: Sendable {
    func load() -> [FactoryVerdictEntry]
    func save(_ entries: [FactoryVerdictEntry])
}

public final class FactoryMemoryVerdictStorage: FactoryVerdictStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [FactoryVerdictEntry]

    public init(_ entries: [FactoryVerdictEntry] = []) { self.entries = entries }

    public func load() -> [FactoryVerdictEntry] { lock.withLock { entries } }

    public func save(_ entries: [FactoryVerdictEntry]) { lock.withLock { self.entries = entries } }
}

/// Unsent and unconfirmed verdicts, notes included, in a private protected file outside backups. It survives a lapsed
/// session and is removed on sign-out.
public struct FactoryFileVerdictStorage: FactoryVerdictStorage {
    private let file: URL

    public init(file: URL = FactoryFileVerdictStorage.defaultFile()) { self.file = file }

    public static func defaultFile() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("JarvisFactory", isDirectory: true).appendingPathComponent("verdicts.json")
    }

    public func load() -> [FactoryVerdictEntry] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([FactoryVerdictEntry].self, from: data)) ?? []
    }

    public func save(_ entries: [FactoryVerdictEntry]) {
        guard !entries.isEmpty, let data = try? JSONEncoder().encode(entries) else {
            try? FileManager.default.removeItem(at: file)
            return
        }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        var options: Data.WritingOptions = .atomic
        #if os(iOS)
        options.insert(.completeFileProtectionUntilFirstUserAuthentication)
        #endif
        guard (try? data.write(to: file, options: options)) != nil else { return }
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        var url = file
        try? url.setResourceValues(values)
    }
}

/// The toast: what happened, with Undo while the verdict still waits.
public struct FactoryVerdictNotice: Equatable, Identifiable, Sendable {
    public let id: UUID
    public let text: String
    public let undoID: String?

    init(_ text: String, undoID: String? = nil) {
        id = UUID()
        self.text = text
        self.undoID = undoID
    }
}

@MainActor @Observable
public final class FactoryVerdictStore {
    public static let hold: Duration = .seconds(5)
    static let noticeLife: Duration = .seconds(4)

    public private(set) var entries: [FactoryVerdictEntry]
    public private(set) var notice: FactoryVerdictNotice?
    /// The server answered for a project, so it is read again.
    @ObservationIgnored public var onAnswer: (@MainActor (_ projectID: String) -> Void)?

    private var drafts: [String: FactoryFailureDraft] = [:]
    @ObservationIgnored private let storage: any FactoryVerdictStorage
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var sender: (any FactoryVerdictSending)?
    @ObservationIgnored private var holds: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var sends: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var generation = 0

    public init(
        storage: any FactoryVerdictStorage,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.storage = storage
        self.sleep = sleep
        // What still waited when the app closed had been decided, so it is sent once connected.
        entries = storage.load().map { entry in
            var entry = entry
            if entry.phase == .holding { entry.phase = .sending }
            return entry
        }
    }

    /// The owner is signed in: what still has to be sent goes now, with the same requests.
    public func connect(_ sender: any FactoryVerdictSending) {
        self.sender = sender
        for entry in entries where entry.phase == .sending { send(entry.id) }
    }

    /// Access lapsed: nothing is sent or applied until the owner is back.
    public func disconnect() {
        sender = nil
        generation += 1
        sends.values.forEach { $0.cancel() }
        sends = [:]
    }

    /// Sign-out: nothing decided here is ever sent by a later session.
    public func clear() {
        disconnect()
        holds.values.forEach { $0.cancel() }
        holds = [:]
        entries = []
        drafts = [:]
        notice = nil
        persist()
    }

    public func entry(project: String, issue: Int) -> FactoryVerdictEntry? {
        entries.last { $0.projectID == project && $0.issue == issue && $0.phase != .kept }
    }

    /// Words sent for this item that nothing has shown to have arrived.
    public func keptWords(project: String, issue: Int) -> [FactoryFailureDraft] {
        entries.filter { $0.phase == .kept && $0.projectID == project && $0.issue == issue }.compactMap(\.draft)
    }

    /// What the failed sheet starts with: an unsent draft, else the words of a verdict that did not go through.
    public func draft(project: String, issue: Int) -> FactoryFailureDraft {
        drafts[Self.key(project, issue)] ?? entry(project: project, issue: issue)?.draft
            ?? keptWords(project: project, issue: issue).last ?? FactoryFailureDraft()
    }

    public func keep(_ draft: FactoryFailureDraft, project: String, issue: Int) {
        drafts[Self.key(project, issue)] = draft
    }

    /// Records a verdict. It waits `hold` for Undo, and the one before it is sent now. False when nothing was recorded.
    @discardableResult
    public func record(
        _ verdict: FactoryVerdict, on item: FactoryOverviewItem, project: String,
        draft: FactoryFailureDraft? = nil, isOnline: Bool, requestID: UUID = UUID()
    ) -> Bool {
        guard item.canAnswer, let revision = item.test?.revision else { return false }
        if let draft { keep(draft, project: project, issue: item.issue.number) }
        guard isOnline else {
            show("Needs a connection.")
            return false
        }
        let previous = entry(project: project, issue: item.issue.number)
        if let previous, previous.hidesTest, previous.request.revision == revision { return false }
        var request = FactoryVerdictRequest(
            project: project, revision: revision, requestID: requestID, verdict: verdict, draft: draft)
        let unanswered = previous?.unanswered.flatMap { $0.revision == revision ? $0 : nil }
        // The same answer after a lost reply is the same request, so the server saves it once.
        let earlier = [unanswered, previous.flatMap { $0.phase == .stale ? nil : $0.request }].compactMap { $0 }
        if let same = earlier.first(where: { $0.isSameAnswer(as: request) }) { request = same }
        guard request.isValid else { return false }
        flush()
        // An answer to a newer test is no proof that what he wrote for the older one arrived.
        if let previous, previous.request.revision != revision, previous.phase != .saved { protect(previous) }
        entries.removeAll { $0.projectID == project && $0.issue == item.issue.number && $0.phase != .kept }
        entries.append(.init(issue: item.issue.number, request: request, phase: .holding, unanswered: unanswered))
        // An approval keeps what he wrote for a failed one of this test, in case it does not go through.
        let key = Self.key(project, item.issue.number)
        let written = previous.flatMap { $0.request.revision == revision ? $0.draft : nil } ?? unanswered?.draft
        drafts[key] = verdict == .failed ? nil : drafts[key] ?? written
        persist()
        let id = request.requestId
        notice = FactoryVerdictNotice(verdict == .approved ? "Approved" : "Sent back to the queue", undoID: id)
        holds[id] = Task { [weak self, sleep] in
            guard (try? await sleep(Self.hold)) != nil else { return }
            self?.commit(id)
        }
        return true
    }

    /// The sheet's test changed under it, so nothing was recorded; what he wrote is kept.
    public func changedUnderfoot() { show("It changed. Check it again.") }

    @discardableResult
    public func undo(_ id: String) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase == .holding }) else { return false }
        holds.removeValue(forKey: id)?.cancel()
        let entry = entries.remove(at: index)
        if let draft = entry.draft { drafts[Self.key(entry.projectID, entry.issue)] = draft }
        // Undo takes back the waiting answer, never one that may already be saved.
        if let unanswered = entry.unanswered {
            entries.append(.init(issue: entry.issue, request: unanswered, phase: .unconfirmed, unanswered: unanswered))
        }
        if notice?.undoID == id { notice = nil }
        persist()
        return true
    }

    public func commit(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase == .holding }) else { return }
        holds.removeValue(forKey: id)?.cancel()
        entries[index].phase = .sending
        if notice?.undoID == id { notice = nil }
        persist()
        send(id)
    }

    /// Leaving the Factory or the app sends what still waits.
    public func flush() {
        for entry in entries where entry.phase == .holding { commit(entry.id) }
    }

    public func waitForSends() async {
        for task in Array(sends.values) { await task.value }
    }

    /// A fresh report says what is handled and which test is offered now; an old verdict is never sent for a newer one.
    /// It proves no delivery of his words unless its feedback holds them.
    public func reconcile(_ report: FactoryOverview) {
        let before = entries
        for entry in before where entry.projectID == report.project.id {
            let item = report.items.first { $0.issue.number == entry.issue }
            if entry.phase == .kept {
                if let item, let words = entry.draft, Self.holds(item, words) { entries.removeAll { $0 == entry } }
                continue
            }
            guard let item else {
                // Gone from the list proves nothing about delivery, so only what holds no words and no doubt goes.
                let unsent = entry.phase == .holding || entry.phase == .sending
                let nothingToLose = !unsent && entry.unanswered == nil && entry.wordsRequest == nil
                if !report.truncated && (entry.phase == .saved || nothingToLose) { remove(entry.id) }
                continue
            }
            if let answered = item.verdict {
                if entry.phase != .sending { settle(entry, answered, item) }
            } else if let revision = item.test?.revision, revision != entry.request.revision {
                switch entry.phase {
                case .holding:
                    holds.removeValue(forKey: entry.id)?.cancel()
                    if let index = entries.firstIndex(where: { $0.id == entry.id && $0.phase == .holding }) {
                        entries[index].phase = .stale
                    }
                    show("It changed. Check it again.", replacingUndo: entry.id)
                case .saved:
                    remove(entry.id)
                case .unconfirmed, .unavailable, .refused, .noAccess:
                    remove(entry.id)
                    protect(entry)
                case .sending, .stale, .kept:
                    break
                }
            }
        }
        if entries != before { persist() }
    }

    /// The report shows an answer. Without a receipt it does not say whose, so nothing is called saved by him.
    private func settle(_ entry: FactoryVerdictEntry, _ answered: FactoryVerdict, _ item: FactoryOverviewItem) {
        remove(entry.id)
        guard entry.phase != .saved else { return }
        let marked = "Marked \(answered == .approved ? "approved" : "failed")"
        if let words = entry.wordsRequest?.draft, !Self.holds(item, words) {
            protect(entry)
            let other = answered == .failed && item.testFeedback != nil ? " with other feedback" : ""
            show("\(marked)\(other). Your words are kept here.")
        } else if entry.unanswered != nil {
            show(entry.wordsRequest == nil ? "\(marked)." : "\(marked) with the same feedback.")
        }
    }

    /// Stays in the protected file, outside every other store, until proof of arrival or sign-out.
    private func protect(_ entry: FactoryVerdictEntry) {
        guard let words = entry.wordsRequest,
              !keptWords(project: entry.projectID, issue: entry.issue).contains(where: { $0 == words.draft })
        else { return }
        entries.append(.init(issue: entry.issue, request: words, phase: .kept))
    }

    private static func holds(_ item: FactoryOverviewItem, _ words: FactoryFailureDraft) -> Bool {
        guard item.verdict == .failed, let feedback = item.testFeedback else { return false }
        let note = feedback.note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return Set(feedback.reasons) == Set(words.reasons.map(\.rawValue)) && note == (words.trimmedNote ?? "")
    }

    private func remove(_ id: String) {
        holds.removeValue(forKey: id)?.cancel()
        entries.removeAll { $0.id == id && $0.phase != .kept }
        if notice?.undoID == id { notice = nil }
    }

    private func send(_ id: String) {
        guard let sender, sends[id] == nil,
              let index = entries.firstIndex(where: { $0.id == id && $0.phase == .sending }) else { return }
        let entry = entries[index]
        // Marked before it leaves, so a restart mid-flight still knows it may be saved.
        let earlier = entry.unanswered
        entries[index].unanswered = earlier ?? entry.request
        persist()
        let generation = generation
        sends[id] = Task { [weak self] in
            let phase: FactoryVerdictEntry.Phase
            do {
                let receipt = try await sender.sendVerdict(entry.request, issue: entry.issue)
                phase = receipt.requestId.lowercased() == entry.id && receipt.verdict == entry.request.verdict
                    && receipt.issue == entry.issue && receipt.project == entry.projectID ? .saved : .unconfirmed
            } catch FactoryVerdictFailure.stale {
                phase = .stale
            } catch FactoryVerdictFailure.refused {
                phase = .refused
            } catch FactoryVerdictFailure.noAccess {
                phase = .noAccess
            } catch FactoryVerdictFailure.unavailable {
                phase = .unavailable
            } catch {
                phase = .unconfirmed
            }
            self?.finish(id, phase, earlier: earlier, generation: generation)
        }
    }

    private func finish(
        _ id: String, _ phase: FactoryVerdictEntry.Phase, earlier: FactoryVerdictRequest?, generation: Int
    ) {
        guard generation == self.generation else { return }
        sends[id] = nil
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase == .sending }) else { return }
        entries[index].phase = phase
        // Any other answer is certain that this attempt saved nothing; it says nothing about an earlier one.
        if phase == .saved { entries[index].unanswered = nil }
        else if phase != .unconfirmed { entries[index].unanswered = earlier }
        let entry = entries[index]
        persist()
        if phase == .saved {
            // A receipt is proof: these words arrived, and an answer once in doubt is now his.
            entries.removeAll {
                $0.phase == .kept && $0.projectID == entry.projectID && $0.issue == entry.issue && $0.draft == entry.draft
            }
            persist()
            if earlier != nil {
                show("Your \(entry.request.verdict == .approved ? "approval" : "failed result") was saved.")
            }
            onAnswer?(entry.projectID)
        } else if phase == .stale {
            show("Changed or already answered. Check it again.")
            onAnswer?(entry.projectID)
        } else if entry.mayStillSave {
            show("Not confirmed. It may still go through.")
            onAnswer?(entry.projectID)
        } else if phase == .unavailable {
            show("Jarvis is unavailable. Nothing was saved.")
        } else {
            show("Couldn\u{2019}t save. It\u{2019}s back in your list.")
        }
    }

    /// A newer verdict's Undo is never covered; its row still says what went wrong.
    private func show(_ text: String, replacingUndo: String? = nil) {
        if let undoID = notice?.undoID, undoID != replacingUndo { return }
        let next = FactoryVerdictNotice(text)
        notice = next
        Task { [weak self, sleep] in
            guard (try? await sleep(Self.noticeLife)) != nil, self?.notice?.id == next.id else { return }
            self?.notice = nil
        }
    }

    private func persist() { storage.save(entries) }

    private static func key(_ project: String, _ issue: Int) -> String { "\(project)#\(issue)" }
}

public extension FactoryOverview {
    /// Tests Dan has just answered leave To test and its counts. Where they go is the server's to say.
    func answering(_ entries: [FactoryVerdictEntry]) -> FactoryOverview {
        var result = self
        for entry in entries where entry.projectID == project.id && entry.hidesTest {
            guard let index = result.items.firstIndex(where: {
                $0.issue.number == entry.issue && $0.canAnswer && $0.test?.revision == entry.request.revision
            }) else { continue }
            let item = result.items.remove(at: index)
            result.counts.tests = max((result.counts.tests ?? 0) - 1, 0)
            for device in item.devices {
                switch device {
                case .iphone: result.testDevices?.iphone -= 1
                case .windows: result.testDevices?.windows -= 1
                case .watch: result.testDevices?.watch -= 1
                case .backend: result.testDevices?.backend -= 1
                case .other: result.testDevices?.other -= 1
                }
            }
        }
        return result
    }
}
