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
                body: try JSONEncoder().encode(request), idempotent: false, additionalSuccessStatuses: [409, 503],
                // Saving writes to GitHub and has taken 26 s; the usual 30 s would call a saved answer lost.
                timeout: .seconds(90), limitToConfiguredTimeout: false)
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
    /// The oldest request for this test sent without a certain answer: it may still be saved.
    public internal(set) var unanswered: FactoryVerdictRequest?
    /// When the report he answered from was built. An older one says nothing about this answer.
    public internal(set) var seenAt: String?
    /// Requests sent since, also without a certain answer.
    public internal(set) var alsoUnanswered: [FactoryVerdictRequest]?
    /// An answer the service saved for this test while this one still waited, so this one gives way to it.
    public internal(set) var savedInstead: FactoryVerdictRequest?

    public var id: String { request.requestId }
    public var projectID: String { request.project }

    /// While it waits, sends or is saved, the test is off the list.
    public var hidesTest: Bool { phase == .holding || phase == .sending || phase == .saved }

    /// Every request for this test that may still be saved, oldest first.
    var inDoubt: [FactoryVerdictRequest] {
        get { (unanswered.map { [$0] } ?? []) + (alsoUnanswered ?? []) }
        set {
            unanswered = newValue.first
            alsoUnanswered = newValue.count > 1 ? Array(newValue.dropFirst()) : nil
        }
    }

    func isSameTest(as other: Self) -> Bool {
        projectID == other.projectID && issue == other.issue && request.revision == other.request.revision
    }

    /// The last reply was lost, so asking again with the same request finds out; the server saves it once.
    var isRecoverable: Bool { phase == .unconfirmed || (phase == .unavailable && inDoubt.contains(request)) }

    public var draft: FactoryFailureDraft? { request.draft }

    /// The failed answers sent for this test, this one first: what he wrote.
    var sentWords: [FactoryVerdictRequest] {
        ([request] + inDoubt.filter { $0.requestId != id }).filter { $0.verdict == .failed }
    }

    /// The latest failed answer sent for this test.
    var wordsRequest: FactoryVerdictRequest? { sentWords.first }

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

/// A test Dan answered that a report has since confirmed, so an older list does not offer it again. It holds no words.
public struct FactorySettledVerdict: Codable, Equatable, Sendable {
    public let project: String
    public let issue: Int
    public let revision: String
    /// When the report he answered from was built.
    public let seenAt: String?
}

public protocol FactoryVerdictStorage: Sendable {
    func load() -> [FactoryVerdictEntry]
    func save(_ entries: [FactoryVerdictEntry])
    func loadSettled() -> [FactorySettledVerdict]
    func save(settled: [FactorySettledVerdict])
    /// Whether the server refused the account, so nothing may be sent yet.
    func loadRefused() -> Bool
    func save(refused: Bool)
}

public final class FactoryMemoryVerdictStorage: FactoryVerdictStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [FactoryVerdictEntry]
    private var settled: [FactorySettledVerdict] = []
    private var refused = false

    public init(_ entries: [FactoryVerdictEntry] = []) { self.entries = entries }

    public func load() -> [FactoryVerdictEntry] { lock.withLock { entries } }

    public func save(_ entries: [FactoryVerdictEntry]) { lock.withLock { self.entries = entries } }

    public func loadSettled() -> [FactorySettledVerdict] { lock.withLock { settled } }

    public func save(settled: [FactorySettledVerdict]) { lock.withLock { self.settled = settled } }

    public func loadRefused() -> Bool { lock.withLock { refused } }

    public func save(refused: Bool) { lock.withLock { self.refused = refused } }
}

/// Unsent and unconfirmed verdicts, notes included, in a private protected file outside backups, with the confirmed
/// ones beside it. Both survive a lapsed session and are removed on sign-out.
public struct FactoryFileVerdictStorage: FactoryVerdictStorage {
    private let file: URL
    private var settledFile: URL { file.deletingPathExtension().appendingPathExtension("settled.json") }
    private var refusedFile: URL { file.deletingPathExtension().appendingPathExtension("refused.json") }

    public init(file: URL = FactoryFileVerdictStorage.defaultFile()) { self.file = file }

    public static func defaultFile() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("JarvisFactory", isDirectory: true).appendingPathComponent("verdicts.json")
    }

    public func load() -> [FactoryVerdictEntry] { read(file) }

    public func save(_ entries: [FactoryVerdictEntry]) { write(entries, to: file) }

    public func loadSettled() -> [FactorySettledVerdict] { read(settledFile) }

    public func save(settled: [FactorySettledVerdict]) { write(settled, to: settledFile) }

    public func loadRefused() -> Bool { !(read(refusedFile) as [Bool]).isEmpty }

    public func save(refused: Bool) { write(refused ? [true] : [], to: refusedFile) }

    private func read<Value: Decodable>(_ file: URL) -> [Value] {
        guard let data = try? Data(contentsOf: file) else { return [] }
        return (try? JSONDecoder().decode([Value].self, from: data)) ?? []
    }

    private func write<Value: Encodable>(_ values: [Value], to file: URL) {
        guard !values.isEmpty, let data = try? JSONEncoder().encode(values) else {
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

/// The toast: what happened or is on its way, with Undo while the newest verdict still waits.
public struct FactoryVerdictNotice: Equatable, Identifiable, Sendable {
    public let id: UUID
    public let text: String
    public let undoID: String?

    init(_ text: String, undoID: String? = nil, id: UUID = UUID()) {
        self.id = id
        self.text = text
        self.undoID = undoID
    }
}

@MainActor @Observable
public final class FactoryVerdictStore {
    public static let hold: Duration = .seconds(5)
    static let noticeLife: Duration = .seconds(4)
    private static let progressID = UUID()

    /// Something to tell about an answer.
    private struct Message {
        let text: String
        var isProblem = false
        /// The "project#issue" it is about, and whether it holds only while that may still be saved.
        var about: String?
        var isDoubt = false
    }

    public private(set) var entries: [FactoryVerdictEntry]
    /// The server refused this account's projects. Nothing is sent, however the app is entered or restarted, until
    /// `allow`.
    @ObservationIgnored public private(set) var isRefused: Bool
    public private(set) var notice: FactoryVerdictNotice?
    /// The server answered or an answer is in doubt, so the project is read again, at or after `since`. `reached` is
    /// true when the server itself answered.
    @ObservationIgnored public var onAnswer: (@MainActor (_ projectID: String, _ since: Date, _ reached: Bool) -> Void)?

    /// Words typed or kept in memory, by test: "project#issue#revision".
    private var drafts: [String: FactoryFailureDraft] = [:]
    /// The newest test each "project#issue" has been seen with.
    private var offered: [String: String] = [:]
    /// Answers a report has confirmed; an older list must not offer them again, also after a restart.
    private var settled: [FactorySettledVerdict]
    private static let maximumSettled = 200
    /// Lost answers being asked about again.
    private var checking: Set<String> = []
    /// Sends a returning connection overtook.
    @ObservationIgnored private var overtaken: Set<String> = []
    /// What the service has finally said about a request: saved by a receipt, or refused by a `409`.
    @ObservationIgnored private var concluded: [String: FactoryVerdictEntry.Phase] = [:]
    /// The entry each waiting answer took the place of, for Undo.
    @ObservationIgnored private var replaced: [String: FactoryVerdictEntry] = [:]
    /// What happened while a newer verdict's Undo was up.
    @ObservationIgnored private var covered: Message?
    /// What the notice on screen says, when it is not an Undo.
    @ObservationIgnored private var shown: Message?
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
        isRefused = storage.loadRefused()
        settled = storage.loadSettled()
        // What still waited when the app closed had been decided, so it is sent once connected.
        entries = storage.load().map { entry in
            var entry = entry
            if entry.phase == .holding { entry.phase = .sending }
            // An earlier build kept one request as possibly saved, at times a refused one and not the answer's own.
            if entry.phase == .stale, entry.unanswered?.requestId == entry.id { entry.unanswered = nil }
            if entry.phase == .unconfirmed, !entry.inDoubt.contains(entry.request) {
                entry.inDoubt.append(entry.request)
            }
            return entry
        }
        for index in entries.indices {
            if entries[index].phase == .sending, let saved = entries[index].savedInstead { giveWay(index, to: saved) }
        }
    }

    /// The owner is signed in: what still has to be sent goes now, and lost answers are asked about, with the same
    /// requests. Nothing goes while the account is refused.
    public func connect(_ sender: any FactoryVerdictSending) {
        guard !isRefused else { return }
        self.sender = sender
        for entry in entries where entry.phase == .sending { send(entry.id) }
        recover()
    }

    /// Asks again about answers whose reply was lost, with the identical request, so nothing is saved twice.
    public func recover() {
        guard sender != nil else { return }
        for entry in entries where entry.isRecoverable && sends[entry.id] == nil {
            checking.insert(entry.id)
            send(entry.id)
        }
    }

    public func isChecking(_ id: String) -> Bool { checking.contains(id) }

    /// The event stream returned. Lost answers are asked about now. One still on its way may have lost its reply with
    /// the old connection, so it is asked about once if it ends unconfirmed.
    public func reconnected() {
        overtaken.formUnion(sends.keys)
        recover()
    }

    /// Access lapsed: nothing is sent or applied until the owner is back.
    public func disconnect() {
        sender = nil
        generation += 1
        sends.values.forEach { $0.cancel() }
        sends = [:]
        checking = []
        overtaken = []
    }

    /// The server refused the account's projects: what waits is kept and not sent.
    public func refuse() {
        setRefused(true)
        disconnect()
    }

    /// The account is let in again, or signs in anew; the next `connect` sends what waited.
    public func allow() { setRefused(false) }

    /// How new the project list must be. A refused queue waits for the server's own answer, so a copy that Home or the
    /// badge read meanwhile will not do; otherwise `since`, and the kept copy is reused.
    public func listRequirement(since: Date, now: Date = Date()) -> Date { isRefused ? now : since }

    /// Only the server's answer lifts a refusal, never a kept copy, and it then connects once. A warm-up, which only
    /// reads, passes no sender.
    public func listRead(_ update: JarvisRepositoryUpdate<[FactoryProject]>, sender: (any FactoryVerdictSending)?) {
        guard isRefused, case .fresh = update else { return }
        allow()
        if let sender { connect(sender) }
    }

    private func setRefused(_ value: Bool) {
        guard isRefused != value else { return }
        isRefused = value
        storage.save(refused: value)
    }

    /// Sign-out: nothing decided here is ever sent by a later session.
    public func clear() {
        disconnect()
        allow()
        holds.values.forEach { $0.cancel() }
        holds = [:]
        entries = []
        drafts = [:]
        offered = [:]
        settled = []
        concluded = [:]
        replaced = [:]
        covered = nil
        shown = nil
        notice = nil
        persist()
    }

    /// The one line about answers: the newest Undo, else the latest outcome, else what is still on its way. It comes
    /// from the outbox and the server's receipts, never from a refresh.
    public var toast: FactoryVerdictNotice? {
        let onTheWay = entries.filter { $0.phase != .kept && ($0.phase == .sending || checking.contains($0.id)) }
        if let notice {
            guard let undoID = notice.undoID, !onTheWay.isEmpty else { return notice }
            return FactoryVerdictNotice(
                "\(notice.text) \u{B7} \(onTheWay.count) more sending", undoID: undoID, id: notice.id)
        }
        guard let first = onTheWay.first else { return nil }
        let text = onTheWay.count > 1 ? "Sending \(onTheWay.count) answers\u{2026}"
            : "\(checking.contains(first.id) ? "Checking" : "Sending") #\(first.issue)\u{2026}"
        return FactoryVerdictNotice(text, id: Self.progressID)
    }

    /// The report without what Dan has answered: waiting, on its way, saved, or confirmed since it was built. `issue`
    /// keeps one row shown a moment longer.
    public func answering(_ report: FactoryOverview, except issue: Int? = nil) -> FactoryOverview {
        report.answering(
            entries.filter { $0.issue != issue }, settled: settled.filter { $0.issue != issue })
    }

    /// Issues Dan has answered that the Board and Tasks must not offer, by the same rule as `answering`: on their way,
    /// saved or confirmed, until `report` names a different test. A newer copy of the board alone brings none back.
    public func answered(project: String, report: FactoryOverview?) -> Set<Int> {
        let answers = entries.filter { $0.projectID == project && $0.hidesTest }
            .map { (issue: $0.issue, revision: $0.request.revision, seenAt: $0.seenAt) }
            + settled.filter { $0.project == project }
            .map { (issue: $0.issue, revision: $0.revision, seenAt: $0.seenAt) }
        return Set(answers.filter {
            report?.offersNewerTest($0.issue, than: $0.revision, since: $0.seenAt) != true
        }.map(\.issue))
    }

    public func entry(project: String, issue: Int) -> FactoryVerdictEntry? {
        entries.last { $0.projectID == project && $0.issue == issue && $0.phase != .kept }
    }

    /// Words sent for this item that nothing has shown to have arrived.
    public func keptWords(project: String, issue: Int) -> [FactoryFailureDraft] {
        var words: [FactoryFailureDraft] = []
        for entry in entries where entry.phase == .kept && entry.projectID == project && entry.issue == issue {
            if let draft = entry.draft, !words.contains(draft) { words.append(draft) }
        }
        return words
    }

    /// What the failed sheet starts with for one test (the newest one seen, unless named): an unsent draft, else words
    /// for that test not shown to have arrived. Words of another test are never filled in.
    public func draft(project: String, issue: Int, revision: String? = nil) -> FactoryFailureDraft {
        let test = revision ?? offered[Self.key(project, issue)]
        if let written = drafts[Self.draftKey(project, issue, test)] { return written }
        let isTest = { (other: FactoryVerdictEntry) in test == nil || other.request.revision == test }
        if let current = entry(project: project, issue: issue), current.phase != .saved, isTest(current),
           let words = current.draft {
            return words
        }
        return entries.last {
            $0.phase == .kept && $0.projectID == project && $0.issue == issue && isTest($0)
        }?.draft ?? FactoryFailureDraft()
    }

    public func keep(_ draft: FactoryFailureDraft, project: String, issue: Int, revision: String? = nil) {
        drafts[Self.draftKey(project, issue, revision ?? offered[Self.key(project, issue)])] = draft
    }

    /// Records a verdict. It waits `hold` for Undo, and the one before it is sent now. False when nothing was recorded.
    @discardableResult
    public func record(
        _ verdict: FactoryVerdict, on item: FactoryOverviewItem, project: String,
        draft: FactoryFailureDraft? = nil, isOnline: Bool, requestID: UUID = UUID(), reportedAt: String? = nil
    ) -> Bool {
        guard item.canAnswer, let revision = item.test?.revision else { return false }
        offered[Self.key(project, item.issue.number)] = revision
        if let draft { keep(draft, project: project, issue: item.issue.number, revision: revision) }
        guard isOnline else {
            show("Needs a connection.")
            return false
        }
        let previous = entry(project: project, issue: item.issue.number)
        if let previous, previous.hidesTest, previous.request.revision == revision { return false }
        var request = FactoryVerdictRequest(
            project: project, revision: revision, requestID: requestID, verdict: verdict, draft: draft)
        let doubts = previous?.inDoubt.filter { $0.revision == revision } ?? []
        // The same answer after a lost reply is the same request, so the server saves it once.
        let earlier = doubts + [previous.flatMap { $0.phase == .stale ? nil : $0.request }].compactMap { $0 }
        if let same = earlier.first(where: { $0.isSameAnswer(as: request) }) { request = same }
        guard request.isValid else { return false }
        flush()
        // What he wrote stays on the phone when a different answer takes its place, until something shows it arrived.
        if let previous, previous.phase != .saved { protect(previous, replacedBy: request) }
        entries.removeAll { $0.projectID == project && $0.issue == item.issue.number && $0.phase != .kept }
        settled.removeAll { $0.project == project && $0.issue == item.issue.number }
        if let previous, previous.id != request.requestId { checking.remove(previous.id) }
        var waiting = FactoryVerdictEntry(
            issue: item.issue.number, request: request, phase: .holding, seenAt: reportedAt)
        waiting.inDoubt = doubts
        entries.append(waiting)
        replaced[request.requestId] = previous
        // An approval keeps what he wrote for a failed one of this test, in case it does not go through.
        let key = Self.draftKey(project, item.issue.number, revision)
        let written = previous.flatMap { $0.request.revision == revision ? $0.draft : nil }
            ?? doubts.compactMap(\.draft).first
        drafts[key] = verdict == .failed ? nil : drafts[key] ?? written
        persist()
        let id = request.requestId
        if let current = notice, current.undoID == nil { covered = shown ?? Message(text: current.text) }
        let number = item.issue.number
        notice = FactoryVerdictNotice(
            verdict == .approved ? "Approving #\(number)" : "Sending back #\(number)", undoID: id)
        startHold(id)
        return true
    }

    private func startHold(_ id: String) {
        holds[id] = Task { [weak self, sleep] in
            guard (try? await sleep(Self.hold)) != nil else { return }
            self?.commit(id)
        }
    }

    /// The sheet's test changed under it, so nothing was recorded. What he wrote stays with the test he wrote it for.
    public func changedUnderfoot(_ draft: FactoryFailureDraft, project: String, issue: Int, revision: String) {
        protect(FactoryVerdictRequest(
            project: project, revision: revision, requestID: UUID(), verdict: .failed, draft: draft), issue: issue)
        persist()
        show("It changed. Check it again.", about: Self.key(project, issue))
    }

    @discardableResult
    public func undo(_ id: String) -> Bool {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase == .holding }) else { return false }
        holds.removeValue(forKey: id)?.cancel()
        let waiting = entries[index]
        let about = Self.key(waiting.projectID, waiting.issue)
        if let draft = waiting.draft, waiting.savedInstead?.draft != draft {
            drafts[Self.draftKey(waiting.projectID, waiting.issue, waiting.request.revision)] = draft
        }
        let before = replaced.removeValue(forKey: id)
        if let saved = waiting.savedInstead {
            // The test already has a saved answer, so there is nothing to go back to.
            giveWay(index, to: saved)
        } else {
            entries.remove(at: index)
            if let before, ![.holding, .sending, .saved].contains(before.phase) { restore(before) }
        }
        // What the Undo covered about this issue may be old news, so it says where the answer stands now. When his
        // choice gave way to a saved answer, that is said whatever else waits.
        if covered?.about == about { covered = nil }
        if let current = entry(project: waiting.projectID, issue: waiting.issue), current.isSameTest(as: waiting),
           let news = news(of: current),
           waiting.savedInstead != nil || news.isProblem || covered?.isProblem != true {
            covered = news
        }
        clearUndo(id)
        persist()
        return true
    }

    /// The answer as it stood before Undo's one, less what the service has closed since.
    private func restore(_ before: FactoryVerdictEntry) {
        var before = before
        // Only its own copy of the words goes: words an earlier answer holds stay where he can see them.
        entries.removeAll { $0.phase == .kept && $0.id == before.id }
        before.inDoubt.removeAll { concluded[$0.requestId] != nil }
        if let answer = concluded[before.id] { before.phase = answer }
        // Its check may still be out, and the reply is for this answer again.
        if sends[before.id] != nil { checking.insert(before.id) }
        entries.append(before)
    }

    public func commit(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase == .holding }) else { return }
        holds.removeValue(forKey: id)?.cancel()
        replaced[id] = nil
        if let saved = entries[index].savedInstead {
            giveWay(index, to: saved)
            // The choice he watched run out is not what was saved, so what was saved is what is said.
            covered = news(of: entries[index])
        } else {
            entries[index].phase = .sending
        }
        clearUndo(id)
        persist()
        send(id)
    }

    /// The saved answer takes the place of another one for its test, which is not sent. Its words stay.
    private func giveWay(_ index: Int, to saved: FactoryVerdictRequest) {
        let other = entries[index]
        entries[index] = .init(issue: other.issue, request: saved, phase: .saved, seenAt: other.seenAt)
        protect(other, replacedBy: saved)
        holds.removeValue(forKey: other.id)?.cancel()
        checking.remove(other.id)
    }

    /// A receipt for an answer he has since replaced: the service has it, so it is the answer for its test.
    private func accept(_ sent: FactoryVerdictEntry) {
        guard let index = entries.lastIndex(where: {
            $0.projectID == sent.projectID && $0.issue == sent.issue && $0.phase != .kept
        }) else {
            entries.append(.init(issue: sent.issue, request: sent.request, phase: .saved, seenAt: sent.seenAt))
            return
        }
        // A newer test of the same work keeps its own answer.
        guard entries[index].isSameTest(as: sent), entries[index].phase != .saved else { return }
        if entries[index].phase == .holding {
            // The waiting choice keeps its Undo and gives way when it would be sent.
            entries[index].savedInstead = sent.request
        } else {
            giveWay(index, to: sent.request)
        }
    }

    /// Leaving the Factory or the app sends what still waits.
    public func flush() {
        for entry in entries where entry.phase == .holding { commit(entry.id) }
    }

    public func waitForSends() async {
        for task in Array(sends.values) { await task.value }
    }

    /// A fresh report says what is handled and which test is offered now; an old verdict is never sent for a newer one.
    /// It proves no delivery of his words unless its feedback holds them. A report built before the one he answered
    /// from is ignored.
    public func reconcile(_ report: FactoryOverview) {
        let before = entries
        let settledBefore = settled
        // A newer test of the same work is a new one to answer.
        settled.removeAll {
            $0.project == report.project.id && report.offersNewerTest($0.issue, than: $0.revision, since: $0.seenAt)
        }
        for item in report.items {
            if let revision = item.test?.revision { offered[Self.key(report.project.id, item.issue.number)] = revision }
        }
        for entry in before where entry.projectID == report.project.id {
            let item = report.items.first { $0.issue.number == entry.issue }
            if entry.phase == .kept {
                if let item, let words = entry.draft, Self.holds(item, words) {
                    forget(words, project: entry.projectID, issue: entry.issue, revision: entry.request.revision)
                }
                continue
            }
            // The receipt has already answered this one. It resolves when its Undo runs out or is taken, so what is said
            // does not depend on whether a report or the clock comes first.
            if entry.savedInstead != nil { continue }
            if report.isOlder(than: entry.seenAt) { continue }
            guard let item else {
                // Gone from the list proves nothing about delivery, so only what holds no words and no doubt goes.
                let unsent = entry.phase == .holding || entry.phase == .sending
                let nothingToLose = !unsent && entry.unanswered == nil && entry.wordsRequest == nil
                if !report.truncated && (entry.phase == .saved || nothingToLose) {
                    if entry.phase == .saved { confirm(entry, revision: nil) }
                    remove(entry.id)
                }
                continue
            }
            if let answered = item.verdict {
                if entry.phase != .sending {
                    confirm(entry, revision: item.test?.revision)
                    settle(entry, answered, item)
                } else {
                    // The test is answered, and words the report shows have arrived; the send still reports for itself.
                    confirm(entry, revision: item.test?.revision)
                    for words in entry.sentWords where words.requestId != entry.id {
                        guard let draft = words.draft, Self.holds(item, draft) else { continue }
                        forget(draft, project: words.project, issue: entry.issue, revision: words.revision)
                    }
                }
            } else if let revision = item.test?.revision, revision != entry.request.revision {
                switch entry.phase {
                case .holding:
                    holds.removeValue(forKey: entry.id)?.cancel()
                    if let index = entries.firstIndex(where: { $0.id == entry.id && $0.phase == .holding }) {
                        entries[index].phase = .stale
                    }
                    show(
                        "#\(entry.issue) changed. Check it again.", isProblem: true,
                        about: Self.key(entry.projectID, entry.issue), replacingUndo: entry.id)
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
        dropFalseWarning()
        if entries != before || settled != settledBefore { persist() }
    }

    private func confirm(_ entry: FactoryVerdictEntry, revision: String?) {
        settled.removeAll { $0.project == entry.projectID && $0.issue == entry.issue }
        settled.append(.init(
            project: entry.projectID, issue: entry.issue, revision: revision ?? entry.request.revision,
            seenAt: entry.seenAt))
        settled.removeFirst(max(settled.count - Self.maximumSettled, 0))
    }

    /// The report shows an answer. Without a receipt it does not say whose, so nothing is called saved by him.
    private func settle(_ entry: FactoryVerdictEntry, _ answered: FactoryVerdict, _ item: FactoryOverviewItem) {
        remove(entry.id)
        guard entry.phase != .saved else { return }
        for words in entry.sentWords {
            guard let draft = words.draft else { continue }
            if Self.holds(item, draft) {
                forget(draft, project: words.project, issue: entry.issue, revision: words.revision)
            } else {
                protect(words, issue: entry.issue)
            }
        }
        let marked = "#\(entry.issue) marked \(answered == .approved ? "approved" : "failed")"
        let about = Self.key(entry.projectID, entry.issue)
        if let words = entry.wordsRequest?.draft, !Self.holds(item, words) {
            let other = answered == .failed && item.testFeedback != nil ? " with other feedback" : ""
            show("\(marked)\(other). Your words are kept here.", isProblem: true, about: about)
        } else if entry.unanswered != nil {
            show(entry.wordsRequest == nil ? "\(marked)." : "\(marked) with the same feedback.", about: about)
        }
    }

    /// Words shown to have arrived are cleared from the phone, in memory and on disk.
    private func forget(_ words: FactoryFailureDraft, project: String, issue: Int, revision: String) {
        let written = Self.draftKey(project, issue, revision)
        if drafts[written].map({ Self.same($0, words) }) == true { drafts[written] = nil }
        entries.removeAll {
            $0.phase == .kept && $0.projectID == project && $0.issue == issue && $0.request.revision == revision
                && $0.draft.map { Self.same($0, words) } == true
        }
        // Another answer, waiting or set aside for Undo, no longer holds them for later either.
        let arrived = { (request: FactoryVerdictRequest, own: String) in
            request.requestId != own && request.revision == revision
                && request.draft.map { Self.same($0, words) } == true
        }
        for index in entries.indices where entries[index].projectID == project && entries[index].issue == issue {
            let own = entries[index].id
            entries[index].inDoubt.removeAll { arrived($0, own) }
        }
        for (id, before) in replaced where before.projectID == project && before.issue == issue {
            var before = before
            let own = before.id
            before.inDoubt.removeAll { arrived($0, own) }
            replaced[id] = before
        }
    }

    /// Stays in the protected file, outside every other store, until proof of arrival or sign-out.
    private func protect(_ entry: FactoryVerdictEntry, replacedBy request: FactoryVerdictRequest? = nil) {
        for words in entry.sentWords where request.map({ words.isSameAnswer(as: $0) }) != true {
            protect(words, issue: entry.issue)
        }
    }

    private func protect(_ words: FactoryVerdictRequest, issue: Int) {
        guard let draft = words.draft, !entries.contains(where: {
            $0.phase == .kept && $0.projectID == words.project && $0.issue == issue
                && $0.request.revision == words.revision && $0.draft == draft
        }) else { return }
        entries.append(.init(issue: issue, request: words, phase: .kept))
    }

    private static func same(_ one: FactoryFailureDraft, _ other: FactoryFailureDraft) -> Bool {
        one.reasons == other.reasons && one.trimmedNote == other.trimmedNote
    }

    private static func holds(_ item: FactoryOverviewItem, _ words: FactoryFailureDraft) -> Bool {
        guard item.verdict == .failed, let feedback = item.testFeedback else { return false }
        let note = feedback.note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return Set(feedback.reasons) == Set(words.reasons.map(\.rawValue)) && note == (words.trimmedNote ?? "")
    }

    private func remove(_ id: String) {
        holds.removeValue(forKey: id)?.cancel()
        entries.removeAll { $0.id == id && $0.phase != .kept }
        checking.remove(id)
        clearUndo(id)
    }

    private func send(_ id: String) {
        guard let sender, sends[id] == nil, let index = entries.firstIndex(where: {
            $0.id == id && ($0.phase == .sending || checking.contains(id) && $0.isRecoverable)
        }) else { return }
        let entry = entries[index]
        // Marked before it leaves, so a restart mid-flight still knows it may be saved.
        let wasInDoubt = entry.inDoubt.contains(entry.request)
        if !wasInDoubt { entries[index].inDoubt.append(entry.request) }
        persist()
        let generation = generation
        let sentAt = Date()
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
            self?.finish(entry, phase, wasInDoubt: wasInDoubt, sentAt: sentAt, generation: generation)
        }
    }

    private func finish(
        _ sent: FactoryVerdictEntry, _ phase: FactoryVerdictEntry.Phase, wasInDoubt: Bool, sentAt: Date,
        generation: Int
    ) {
        guard generation == self.generation else { return }
        let id = sent.id
        sends[id] = nil
        let askAgain = overtaken.remove(id) != nil
        let wasCheck = checking.remove(id) != nil
        // A receipt or a `409` is the last word on a request, also after Dan has chosen again or taken that back.
        let isFinal = phase == .saved || phase == .stale
        if isFinal { conclude(sent, phase) }
        guard let index = entries.firstIndex(where: { $0.id == id && $0.phase != .kept }) else {
            if phase == .saved {
                accept(sent)
                persist()
                // Saved although he has chosen again since, so he is told.
                var saved = sent
                saved.phase = .saved
                if let news = news(of: saved) { show(news) }
                onAnswer?(sent.projectID, sentAt, true)
            }
            return
        }
        switch entries[index].phase {
        case .sending: break
        // Found saved while the same answer waited again for Undo: there is nothing left to undo.
        case .holding where phase == .saved:
            holds.removeValue(forKey: id)?.cancel()
            clearUndo(id)
        // The request this waiting answer would repeat is refused for good, so it goes out as a new one.
        case .holding where phase == .stale:
            renew(index)
            return
        case .unconfirmed, .unavailable:
            guard wasCheck || isFinal else { return }
        case .refused, .noAccess:
            guard isFinal else { return }
        default: return
        }
        entries[index].phase = phase
        // These are certain that this attempt saved nothing; an earlier attempt of the request may still have.
        if !wasInDoubt && [.unavailable, .refused, .noAccess].contains(phase) {
            entries[index].inDoubt.removeAll { $0.requestId == id }
        }
        if phase == .saved {
            // This receipt proves nothing about words sent before under another answer.
            for other in entries[index].inDoubt where !other.isSameAnswer(as: entries[index].request) {
                protect(other, issue: entries[index].issue)
            }
            entries[index].inDoubt = []
        }
        let entry = entries[index]
        persist()
        // The connection came back while this attempt was out, so its lost reply is asked about once, identically.
        if askAgain && entry.isRecoverable {
            checking.insert(id)
            send(id)
        }
        // Still unknown after asking again: the row already says so.
        if wasCheck && (phase == .unconfirmed || phase == .unavailable) { return }
        let about = Self.key(entry.projectID, entry.issue)
        if let news = news(of: entry) {
            show(news)
            onAnswer?(entry.projectID, phase == .saved ? sentAt : Date(), isFinal)
        } else if phase == .unavailable {
            show("Jarvis is unavailable. #\(entry.issue) not saved.", isProblem: true, about: about)
        } else {
            show("#\(entry.issue) not saved. It\u{2019}s back in your list.", isProblem: true, about: about)
        }
    }

    /// A request with a final answer is no longer possibly saved, so it is never sent or reused again. A receipt also
    /// proves its words arrived.
    private func conclude(_ sent: FactoryVerdictEntry, _ answer: FactoryVerdictEntry.Phase) {
        concluded[sent.id] = answer
        for index in entries.indices { entries[index].inDoubt.removeAll { $0.requestId == sent.id } }
        if answer == .saved, let words = sent.draft {
            forget(words, project: sent.projectID, issue: sent.issue, revision: sent.request.revision)
        }
        dropFalseWarning()
        persist()
    }

    private func dropFalseWarning() {
        if let shown, notice?.undoID == nil, !isStillTrue(shown) { notice = nil }
    }

    /// Where an answer stands, when that is something to tell him.
    private func news(of entry: FactoryVerdictEntry) -> Message? {
        let about = Self.key(entry.projectID, entry.issue)
        switch entry.phase {
        case .saved:
            let answer = entry.request.verdict == .approved ? "approved" : "sent back"
            return Message(text: "Saved: #\(entry.issue) \(answer)", about: about)
        case .stale:
            return Message(
                text: "#\(entry.issue) changed or already answered. Check it again.", isProblem: true, about: about)
        default:
            guard entry.mayStillSave else { return nil }
            return Message(
                text: "#\(entry.issue) not confirmed. It may still go through.", isProblem: true, about: about,
                isDoubt: true)
        }
    }

    private func isStillTrue(_ message: Message) -> Bool {
        !message.isDoubt || entries.contains {
            $0.phase != .kept && Self.key($0.projectID, $0.issue) == message.about && $0.mayStillSave
        }
    }

    /// The waiting answer under a new request, with its own five seconds of Undo.
    private func renew(_ index: Int) {
        let old = entries[index]
        let request = FactoryVerdictRequest(
            project: old.projectID, revision: old.request.revision, requestID: UUID(), verdict: old.request.verdict,
            draft: old.draft)
        holds.removeValue(forKey: old.id)?.cancel()
        var renewed = FactoryVerdictEntry(issue: old.issue, request: request, phase: .holding, seenAt: old.seenAt)
        renewed.inDoubt = old.inDoubt
        renewed.savedInstead = old.savedInstead
        entries[index] = renewed
        replaced[request.requestId] = replaced.removeValue(forKey: old.id)
        if let current = notice, current.undoID == old.id {
            notice = FactoryVerdictNotice(current.text, undoID: request.requestId)
        }
        persist()
        startHold(request.requestId)
    }

    private func show(
        _ text: String, isProblem: Bool = false, about: String? = nil, replacingUndo: String? = nil
    ) {
        show(Message(text: text, isProblem: isProblem, about: about), replacingUndo: replacingUndo)
    }

    /// A newer verdict's Undo is never covered: what happened is said once it is gone, a problem before a success.
    private func show(_ message: Message, replacingUndo: String? = nil) {
        if let undoID = notice?.undoID, undoID != replacingUndo {
            if message.isProblem || covered?.isProblem != true { covered = message }
            return
        }
        let next = FactoryVerdictNotice(message.text)
        notice = next
        shown = message
        Task { [weak self, sleep] in
            guard (try? await sleep(Self.noticeLife)) != nil, self?.notice?.id == next.id else { return }
            self?.notice = nil
        }
    }

    private func clearUndo(_ id: String) {
        guard notice?.undoID == id else { return }
        notice = nil
        if let waiting = covered {
            covered = nil
            if isStillTrue(waiting) { show(waiting) }
        }
    }

    private func persist() {
        storage.save(entries)
        storage.save(settled: settled)
    }

    private static func key(_ project: String, _ issue: Int) -> String { "\(project)#\(issue)" }

    private static func draftKey(_ project: String, _ issue: Int, _ revision: String?) -> String {
        "\(key(project, issue))#\(revision ?? "")"
    }
}

public extension FactoryOverview {
    /// Built before `moment`, the server time of a report already read.
    internal func isOlder(than moment: String?) -> Bool {
        guard let built = FactoryOverviewTime.date(generatedAt),
              let other = moment.flatMap(FactoryOverviewTime.date) else { return false }
        return built < other
    }

    /// This report names a different test of the issue than the one an answer for `revision` covers.
    func offersNewerTest(_ issue: Int, than revision: String, since seenAt: String?) -> Bool {
        guard !isOlder(than: seenAt),
              let named = items.first(where: { $0.issue.number == issue })?.test?.revision else { return false }
        return named != revision
    }

    /// Tests Dan has answered leave To test and its counts, also in a report from before his answer, and stay out while
    /// a report cannot name the test's revision. A different revision brings the test back. Where it goes is the
    /// server's to say.
    func answering(_ entries: [FactoryVerdictEntry], settled: [FactorySettledVerdict] = []) -> FactoryOverview {
        let answers = entries.filter { $0.projectID == project.id && $0.hidesTest }
            .map { (issue: $0.issue, revision: $0.request.revision, seenAt: $0.seenAt) }
            + settled.filter { $0.project == project.id }
            .map { (issue: $0.issue, revision: $0.revision, seenAt: $0.seenAt) }
        var result = self
        for answer in answers {
            guard let index = result.items.firstIndex(where: {
                $0.issue.number == answer.issue && $0.tone == .test && $0.verdict == nil
            }), !offersNewerTest(answer.issue, than: answer.revision, since: answer.seenAt) else { continue }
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

public extension FactoryBoard {
    /// Tests Dan has just answered are not offered on the Board or Tasks while the board still carries their label.
    func answering(_ issues: Set<Int>) -> FactoryBoard {
        guard !issues.isEmpty else { return self }
        return FactoryBoard(
            project: project, fetchedAt: fetchedAt, stale: stale,
            columns: columns.map { column in
                FactoryBoardColumn(id: column.id, cards: column.cards.filter { card in
                    !(issues.contains(card.issue.number) && FactoryAwaitingTest.marks(card.issue))
                })
            })
    }
}
