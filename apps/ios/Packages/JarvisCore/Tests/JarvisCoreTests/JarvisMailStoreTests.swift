import XCTest
@testable import JarvisCore

/// A small Gmail that answers like the service: revisions per change, a revision only for a fully reversible write,
/// drafts blocking whole-thread changes, and a saved copy that can lag.
private actor FakeGmail: JarvisMailAdapter {
    struct Message {
        var id: String
        var labels: Set<String>
        var from = "maja@example.com"
        var isPending = false
        var at = "2026-12-28T09:24:00Z"
    }

    struct Conversation {
        var messages: [Message]
        var version = 1
    }

    nonisolated let accountId: String
    nonisolated var mirror: any JarvisMailMirror { Mirror(gmail: self) }

    init(accountId: String = "acct") {
        self.accountId = accountId
    }

    private var order: [String] = []
    private var conversations: [String: Conversation] = [:]
    private var savedCopy: [String: Conversation]?
    private(set) var actions: [String] = []
    private(set) var sent: [String] = []
    private var drafts: [String: [String: Any]] = [:]
    private var receipts: [String: String] = [:]
    var isOffline = false
    var loseNextSend = false
    private var account = "acct"
    private var dropNextSend = false
    private var isHoldingSend = false
    private var isHoldingDrafts = false
    private var isHoldingDetail = false
    private var nextUncertain = false
    /// The message layouts the service holds; a message without one has only text.
    private var layouts: [String: String] = [:]
    private(set) var layoutReads: [String] = []
    private var failsLayouts = false
    private var isHoldingLayout = false
    private(set) var labelReads = 0
    private var rowsPerPage: Int?
    private var uncounted: Set<String> = []
    private var failsLabels = false
    private var holdsNextLabels = false
    private var isHoldingLabels = false
    /// Every list request in order, as "inbox:all" or "inbox:unread"; " gmail" for a direct read.
    private(set) var listReads: [String] = []
    private(set) var statusReads = 0
    private var heldLists: Set<String> = []
    private var holdsNextList = false
    private var isHoldingList = false
    private var failsLists = false
    /// Gmail's drafts, in order: which message of which conversation each one is.
    private var draftOrder: [String] = []
    private var draftPlaces: [String: (thread: String, message: String)] = [:]
    private var failsDrafts = false
    private(set) var createdDrafts = 0
    private(set) var draftReads = 0

    /// A draft written in the provider app, alone or in a conversation.
    func addDraft(_ draftId: String, thread: String, message: String) {
        if conversations[thread] == nil {
            order.append(thread)
            conversations[thread] = Conversation(messages: [])
        }
        conversations[thread]?.messages.append(Message(id: message, labels: ["DRAFT"]))
        conversations[thread]?.version += 1
        drafts[draftId] = ["draftId": draftId, "revision": "\(message)-1", "mode": "compose",
                           "to": [["email": "a@example.com"]], "cc": [], "bcc": [], "subject": "Subject \(thread)",
                           "text": "Written elsewhere \(message)", "attachments": []]
        draftPlaces[draftId] = (thread, message)
        draftOrder.append(draftId)
    }

    /// Discarded in the provider app.
    func discardDraft(_ draftId: String) {
        drafts[draftId] = nil
        draftOrder.removeAll { $0 == draftId }
        guard let place = draftPlaces.removeValue(forKey: draftId) else { return }
        conversations[place.thread]?.messages.removeAll { $0.id == place.message }
        conversations[place.thread]?.version += 1
        if conversations[place.thread]?.messages.isEmpty == true {
            conversations[place.thread] = nil
            order.removeAll { $0 == place.thread }
        }
    }

    /// The service cannot read drafts just now.
    func failDrafts(_ value: Bool) { failsDrafts = value }
    /// Gmail's copy has a content gap, so the service will neither read nor write it (422).
    private var unreadable: Set<String> = []
    func setUnreadable(_ draftId: String, _ value: Bool) {
        if value { unreadable.insert(draftId) } else { unreadable.remove(draftId) }
    }
    private func whole(_ draftId: String) throws {
        if unreadable.contains(draftId) {
            throw JarvisMailError(.content, message: "incomplete content", status: 422, reason: "incomplete_content")
        }
    }
    private(set) var patches = 0
    /// Gmail stores a written draft with its own line endings and adds names to addresses.
    private var rewrites = false
    func rewriteDrafts() { rewrites = true }
    private func rewrite(_ object: inout [String: Any]) {
        guard rewrites, let text = object["text"] as? String else { return }
        object["text"] = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\n", with: "\r\n")
            + (text.hasSuffix("\n") ? "" : "\r\n")
        object["to"] = (object["to"] as? [[String: Any]])?.map { $0.merging(["name": "Anna"]) { first, _ in first } }
    }

    private func draftsAnswer() throws {
        try online()
        if failsDrafts {
            throw JarvisMailError(.unavailable, message: "Mail is unavailable right now.", status: 502)
        }
    }

    private func draftPage(_ name: String) async throws -> JarvisMailPage {
        try draftsAnswer()
        return try await listed(name) {
            let items = draftOrder.compactMap { id -> [String: Any]? in
                guard let place = draftPlaces[id], let value = conversations[place.thread] else { return nil }
                var item = summary(place.thread, value)
                item["draftId"] = id
                item["messageId"] = place.message
                return item
            }
            return try decode(JarvisMailPage.self, [
                "items": items, "nextCursor": NSNull(), "syncCursor": NSNull(), "stale": false,
                "fetchedAt": "2026-12-28T10:00:00Z",
            ])
        }
    }

    /// The named list answers with what was true when asked, once released.
    func holdList(_ name: String) { heldLists.insert(name) }
    func releaseList(_ name: String) { heldLists.remove(name) }
    /// Only the next list read waits; later ones for the same list answer at once.
    func holdNextList() { holdsNextList = true }
    func releaseNextList() { isHoldingList = false }
    func failLists(_ value: Bool) { failsLists = value }
    private var listRefusal: JarvisMailError.Code?
    func refuseNextList(_ code: JarvisMailError.Code) { listRefusal = code }
    func clearListReads() { listReads = [] }

    private func listed(_ name: String, _ answer: () throws -> JarvisMailPage) async throws -> JarvisMailPage {
        listReads.append(name)
        if let code = listRefusal {
            listRefusal = nil
            throw JarvisMailError(code, message: "-")
        }
        let page = try answer()
        if failsLists { throw JarvisMailError(.server, message: "Mail could not be read.") }
        if holdsNextList {
            holdsNextList = false
            isHoldingList = true
            while isHoldingList { try await Task.sleep(for: .milliseconds(5)) }
        }
        let key = name.replacingOccurrences(of: " gmail", with: "")
        while heldLists.contains(key) { try await Task.sleep(for: .milliseconds(5)) }
        return page
    }

    private func name(_ place: JarvisMailPlace, _ unreadOnly: Bool) -> String {
        let folder = switch place {
        case .folder(let folder): folder.rawValue
        case .label(let id): id
        }
        return folder + (unreadOnly ? ":unread" : ":all")
    }

    /// Short list pages, to spread conversations over several of them.
    func paginate(_ size: Int) { rowsPerPage = size }
    /// Labels the service cannot count just now.
    func uncount(_ ids: Set<String>) { uncounted = ids }
    func failLabels(_ value: Bool) { failsLabels = value }
    private var refusal: JarvisMailError.Code?
    func refuseNextLabels(_ code: JarvisMailError.Code) { refusal = code }
    /// The next label read answers what was true when asked, once released.
    func holdNextLabels() { holdsNextLabels = true }
    func releaseLabels() { isHoldingLabels = false }

    func setLayout(_ html: String, of messageId: String) { layouts[messageId] = html }
    func failLayouts(_ value: Bool) { failsLayouts = value }
    func holdLayout() { isHoldingLayout = true }
    func releaseLayout() { isHoldingLayout = false }

    func presentation(messageId: String, threadId: String) async throws -> String? {
        layoutReads.append(messageId)
        while isHoldingLayout { try await Task.sleep(for: .milliseconds(5)) }
        if failsLayouts { throw JarvisMailError(.notFound, message: "-", status: 404) }
        return layouts[messageId]
    }

    func add(_ thread: String, _ messages: [Message]) {
        order.append(thread)
        conversations[thread] = Conversation(messages: messages)
    }

    func deliver(_ thread: String, _ message: Message) {
        conversations[thread]?.messages.append(message)
        conversations[thread]?.version += 1
    }

    func change(_ thread: String, add: Set<String> = [], remove: Set<String> = []) {
        guard var value = conversations[thread] else { return }
        for index in value.messages.indices {
            value.messages[index].labels.formUnion(add)
            value.messages[index].labels.subtract(remove)
        }
        value.version += 1
        conversations[thread] = value
    }

    func freezeSavedCopy() { savedCopy = conversations }
    func setOffline(_ value: Bool) { isOffline = value }
    func loseSendAnswer() { loseNextSend = true }
    /// The next send never arrives and its answer is lost, so the service has no record of it.
    func dropSend() { dropNextSend = true }
    func holdSend() { isHoldingSend = true }
    func releaseSend() { isHoldingSend = false }
    /// Holds the conversation load, not the read of one message's revision.
    func holdDetail() { isHoldingDetail = true }
    func releaseDetail() { isHoldingDetail = false }
    func failSends() { receipts = receipts.mapValues { _ in "failed" } }
    func switchAccount(to name: String = "other") { account = name }
    /// Draft reads and writes wait here, as a slow network would.
    func holdDrafts() { isHoldingDrafts = true }
    func releaseDrafts() {
        isHoldingDrafts = false
        isHoldingOneDraft = false
    }
    /// Only the next draft read or write waits; later ones answer at once.
    private var holdsNextDraft = false
    private var isHoldingOneDraft = false
    func holdNextDraftCall() { holdsNextDraft = true }
    /// The next write reaches Gmail but its answer is lost.
    private var losesPatchAnswer = false
    func losePatchAnswer() { losesPatchAnswer = true }
    private var readFailures: [JarvisMailError] = []
    func failNextReads(_ errors: [JarvisMailError]) { readFailures = errors }
    private(set) var patchAttempts = 0
    private(set) var waitingDraftCalls = 0
    private func held() async throws {
        if holdsNextDraft {
            holdsNextDraft = false
            isHoldingOneDraft = true
            waitingDraftCalls += 1
            while isHoldingOneDraft { try await Task.sleep(for: .milliseconds(5)) }
            return
        }
        guard isHoldingDrafts else { return }
        waitingDraftCalls += 1
        while isHoldingDrafts { try await Task.sleep(for: .milliseconds(5)) }
    }
    /// Edited in the provider app.
    func editDraft(_ draftId: String, subject: String? = nil, text: String? = nil) {
        if let subject { drafts[draftId]?["subject"] = subject }
        if let text { drafts[draftId]?["text"] = text }
        let revision = drafts[draftId]?["revision"] as? String ?? ""
        drafts[draftId]?["revision"] = revision + "e"
    }
    func attachFile(_ draftId: String, name: String) {
        drafts[draftId]?["attachments"] = [["id": "a1", "name": name, "mimeType": "application/pdf", "size": 10]]
    }
    func draftText(_ draftId: String) -> String? { drafts[draftId]?["text"] as? String }
    func draftSubject(_ draftId: String) -> String? { drafts[draftId]?["subject"] as? String }
    /// The next action reaches Gmail but its answer is uncertain.
    func makeNextUncertain() { nextUncertain = true }
    func labels(of thread: String) -> Set<String> {
        Set(conversations[thread]?.messages.flatMap(\.labels) ?? [])
    }
    func messageLabels(_ id: String) -> Set<String> {
        conversations.values.flatMap(\.messages).first { $0.id == id }?.labels ?? []
    }
    /// Read on another device: one message, not its conversation.
    func readElsewhere(_ id: String) {
        for (thread, var value) in conversations {
            guard let index = value.messages.firstIndex(where: { $0.id == id }) else { continue }
            value.messages[index].labels.remove("UNREAD")
            value.version += 1
            conversations[thread] = value
        }
    }

    private func online() throws {
        if isOffline { throw JarvisMailError(.network, message: "offline") }
    }

    private func revision(_ id: String, _ value: Conversation) -> String { "\(id)-\(value.version)" }

    private func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func summary(_ id: String, _ value: Conversation) -> [String: Any] {
        let labels = Set(value.messages.flatMap(\.labels))
        let last = value.messages.last!
        return ["threadId": id, "messageId": last.id, "revision": revision(id, value), "subject": "Subject \(id)",
                "snippet": "Hi", "from": ["email": last.from, "name": "Maja"], "at": last.at,
                "labelIds": Array(labels), "unread": labels.contains("UNREAD"), "starred": labels.contains("STARRED"),
                "important": false, "hasAttachments": false, "count": value.messages.count]
    }

    private func body(_ id: String, _ value: Conversation) throws -> [String: Any] {
        ["thread": summary(id, value), "bodyStates": value.messages.filter(\.isPending).map { message -> [String: Any] in
            ["messageId": message.id, "state": "pending"]
        }, "messages": value.messages.map { message -> [String: Any] in
            ["threadId": id, "messageId": message.id, "revision": "\(message.id)-\(value.version)",
             "subject": "Subject \(id)", "from": ["email": message.from, "name": "Maja"], "at": "2026-12-28T09:24:00Z",
             "labelIds": Array(message.labels), "to": [["email": "dan@example.com"]], "cc": [], "replyTo": [],
             "text": "Hello", "attachments": []]
        }]
    }

    /// A row speaks for its folder; the conversation detail for every message. A conversation is listed when any of
    /// its messages is in the folder, as Gmail searches.
    private func page(_ source: [String: Conversation], _ place: JarvisMailPlace, unreadOnly: Bool,
                      complete: Bool, cursor: String?) throws -> JarvisMailPage {
        func isListed(_ labels: Set<String>) -> Bool {
            let isBinned = labels.contains("TRASH") || labels.contains("SPAM")
            return switch place {
            case .folder(.inbox): labels.contains("INBOX")
            case .folder(.spam): labels.contains("SPAM") && !labels.contains("TRASH")
            case .folder(.trash): labels.contains("TRASH")
            case .folder(.archive): !isBinned && labels.isDisjoint(with: ["INBOX", "SENT", "DRAFT"])
            case .folder(.waiting): !isBinned && labels.contains("SENT")
            default: false
            }
        }
        let items = order.compactMap { id -> [String: Any]? in
            guard let value = source[id], value.messages.contains(where: { isListed($0.labels) }) else { return nil }
            // Waiting speaks for the whole conversation; every other folder for its own messages.
            let isUnread = value.messages.contains { message in
                message.labels.contains("UNREAD")
                    && (place == .folder(.waiting) ? message.labels.isDisjoint(with: ["TRASH", "SPAM"])
                        : isListed(message.labels))
            }
            guard !unreadOnly || isUnread else { return nil }
            var item = summary(id, value)
            item["unread"] = isUnread
            return item
        }
        let start = cursor.flatMap(Int.init) ?? 0
        let end = min(items.count, start + (rowsPerPage ?? items.count))
        var object: [String: Any] = ["items": Array(items[min(start, end)..<end]),
                                     "nextCursor": end < items.count ? String(end) : NSNull() as Any,
                                     "syncCursor": NSNull(), "stale": false, "fetchedAt": "2026-12-28T10:00:00Z"]
        if complete { object["complete"] = true }
        return try decode(JarvisMailPage.self, object)
    }

    func status() async throws -> JarvisMailStatus {
        statusReads += 1
        try online()
        let all = ["read", "modify", "labels", "drafts", "send", "attachments", "assist"]
        return try decode(JarvisMailStatus.self, [
            "accountId": account, "state": "ready", "undoSeconds": 10,
            "capabilities": Dictionary(uniqueKeysWithValues: all.map { ($0, true) }),
        ])
    }

    /// Gmail counts unread messages, never conversations.
    func labels() async throws -> [JarvisMailLabel] {
        try online()
        labelReads += 1
        if failsLabels { throw JarvisMailError(.unavailable, message: "-") }
        if let code = refusal {
            refusal = nil
            throw JarvisMailError(code, message: "-")
        }
        let messages = conversations.values.flatMap(\.messages)
        let uncounted = uncounted
        if holdsNextLabels {
            holdsNextLabels = false
            isHoldingLabels = true
            while isHoldingLabels { try await Task.sleep(for: .milliseconds(5)) }
        }
        return try ["INBOX", "SPAM"].map { id in
            let unread: Any = uncounted.contains(id) ? NSNull()
                : messages.filter { $0.labels.isSuperset(of: [id, "UNREAD"]) }.count
            return try decode(JarvisMailLabel.self,
                              ["id": id, "name": id, "type": "system", "unread": unread, "revision": "r"])
        }
    }

    func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage {
        try online()
        let unreadOnly = query.search == "is:unread"
        if query.place == .folder(.drafts) { return try await draftPage(name(query.place, unreadOnly) + " gmail") }
        return try await listed(name(query.place, unreadOnly) + " gmail") {
            try page(conversations, query.place, unreadOnly: unreadOnly, complete: false, cursor: query.cursor)
        }
    }

    func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
        try online()
        let unreadOnly = filter == .unread
        return try await listed(name(.folder(.inbox), unreadOnly) + " gmail") {
            try page(conversations, .folder(.inbox), unreadOnly: unreadOnly, complete: false, cursor: cursor)
        }
    }

    func savedPage(_ place: JarvisMailPlace, unreadOnly: Bool, cursor: String?) async throws -> JarvisMailPage {
        try online()
        return try await listed(name(place, unreadOnly)) {
            try page(savedCopy ?? conversations, place, unreadOnly: unreadOnly, complete: true, cursor: cursor)
        }
    }

    func detail(threadId: String, messageId: String?) async throws -> JarvisMailDetail {
        try online()
        guard let value = conversations[threadId] else { throw JarvisMailError(.notFound, message: "gone") }
        return try decode(JarvisMailDetail.self, body(threadId, value))
    }

    func savedDetail(_ threadId: String) async throws -> JarvisMailDetail {
        while isHoldingDetail { try await Task.sleep(for: .milliseconds(5)) }
        try online()
        guard let value = (savedCopy ?? conversations)[threadId] else {
            throw JarvisMailError(.notFound, message: "gone")
        }
        return try decode(JarvisMailDetail.self, body(threadId, value))
    }

    func changes(cursor: String) async throws -> JarvisMailChanges { throw JarvisMailError(.notFound, message: "-") }

    func act(_ items: [JarvisMailActionItem], _ action: JarvisMailAction, labelId: String?,
             key: String) async throws -> [JarvisMailActionResult] {
        if holdsAct {
            holdsAct = false
            isHoldingAct = true
            while isHoldingAct { try await Task.sleep(for: .milliseconds(5)) }
        }
        try online()
        actions.append("\(action.rawValue) " + items.map { $0.threadId + ($0.messageId.map { "/" + $0 } ?? "") }
            .joined(separator: ","))
        let change = JarvisMailLabelChange(action, labelId: labelId)
        return items.map { item in
            func result(_ status: JarvisMailActionStatus, error: String? = nil, revision: String? = nil) -> JarvisMailActionResult {
                JarvisMailActionResult(threadId: item.threadId, messageId: item.messageId, status: status,
                                       error: error, revision: revision)
            }
            guard var value = conversations[item.threadId] else { return result(.failed) }
            let indices = value.messages.indices.filter { item.messageId == nil || value.messages[$0].id == item.messageId }
            let current = item.messageId.map { "\($0)-\(value.version)" } ?? revision(item.threadId, value)
            guard current == item.expectedRevision else { return result(.conflict) }
            if item.messageId == nil && value.messages.contains(where: { $0.labels.contains("DRAFT") }) {
                return result(.conflict, error: "draft_present")
            }
            if indices.allSatisfy({ change.applied(to: value.messages[$0].labels) == value.messages[$0].labels }) {
                return result(.unchanged, revision: current)
            }
            let reversible = indices.allSatisfy {
                change.add.isDisjoint(with: value.messages[$0].labels) && change.remove.isSubset(of: value.messages[$0].labels)
            }
            for index in indices { value.messages[index].labels = change.applied(to: value.messages[index].labels) }
            value.version += 1
            conversations[item.threadId] = value
            if nextUncertain {
                nextUncertain = false
                return result(.uncertain)
            }
            let next = item.messageId.map { "\($0)-\(value.version)" } ?? revision(item.threadId, value)
            return result(.applied, revision: reversible ? next : nil)
        }
    }

    private func draft(_ id: String) throws -> JarvisMailDraft {
        guard let object = drafts[id] else {
            throw JarvisMailError(.notFound, message: "That is no longer there.", status: 404, reason: "missing")
        }
        return try decode(JarvisMailDraft.self, object)
    }

    private func addresses(_ values: [JarvisMailAddress]) -> [[String: Any]] { values.map { ["email": $0.email] } }

    func createDraft(_ input: JarvisMailDraftCreate, key: String) async throws -> JarvisMailDraft {
        try online()
        createdDrafts += 1
        let id = "draft\(drafts.count + 1)"
        let recipients = input.to.map(addresses) ?? (input.mode == .reply ? [["email": "maja@example.com"]] : [])
        var object: [String: Any] = ["draftId": id, "revision": "\(id)-1", "mode": input.mode.rawValue,
                                     "to": recipients, "cc": input.cc.map(addresses) ?? [], "bcc": [],
                                     "subject": input.subject ?? "Re: Subject t1", "text": input.text ?? "",
                                     "attachments": []]
        rewrite(&object)
        drafts[id] = object
        return try draft(id)
    }

    func getDraft(_ draftId: String) async throws -> JarvisMailDraft {
        try await held()
        try draftsAnswer()
        draftReads += 1
        if !readFailures.isEmpty { throw readFailures.removeFirst() }
        try whole(draftId)
        return try draft(draftId)
    }

    func patchDraft(_ draftId: String, revision: String, _ patch: JarvisMailDraftPatch,
                    key: String) async throws -> JarvisMailDraft {
        patchAttempts += 1
        try await held()
        try draftsAnswer()
        _ = try draft(draftId)
        try whole(draftId)
        guard var object = drafts[draftId], object["revision"] as? String == revision else {
            throw JarvisMailError(.conflict, message: "changed", status: 409)
        }
        patches += 1
        if let to = patch.to { object["to"] = addresses(to) }
        if let text = patch.text { object["text"] = text }
        if let subject = patch.subject { object["subject"] = subject }
        object["revision"] = revision + "+"
        rewrite(&object)
        drafts[draftId] = object
        if losesPatchAnswer {
            losesPatchAnswer = false
            throw JarvisMailError(.network, message: "lost", outcomeUnknown: true)
        }
        return try draft(draftId)
    }

    private var isHoldingUpload = false
    func holdUploads(_ holds: Bool) { isHoldingUpload = holds }
    private var uploadsSucceed = false
    func allowUploads() { uploadsSucceed = true }
    private(set) var uploadAttempts = 0

    func upload(_ file: JarvisMailUpload, key: String) async throws -> JarvisMailAttachment {
        uploadAttempts += 1
        while isHoldingUpload { try await Task.sleep(for: .milliseconds(5)) }
        guard uploadsSucceed else { throw JarvisMailError(.invalid, message: "-") }
        return try decode(JarvisMailAttachment.self,
                          ["id": "u1", "name": file.name, "mimeType": file.mimeType, "size": 1])
    }

    func download(messageId: String, attachmentId: String) async throws -> Data { Data() }

    private func receipt(_ sendId: String, _ status: String) throws -> JarvisMailReceipt {
        let until = ISO8601DateFormatter().string(from: Date().addingTimeInterval(10))
        return try decode(JarvisMailReceipt.self, ["sendId": sendId, "status": status, "cancelUntil": until])
    }

    private(set) var sendCalls = 0
    private var holdsLookup = false
    private(set) var isHoldingLookup = false
    func holdNextLookup() { holdsLookup = true }
    func releaseLookup() { isHoldingLookup = false }
    private var holdsAct = false
    private(set) var isHoldingAct = false
    func holdNextAct() { holdsAct = true }
    func releaseAct() { isHoldingAct = false }

    func send(draftId: String, revision: String, key: String) async throws -> JarvisMailReceipt {
        sendCalls += 1
        try online()
        while isHoldingSend { try await Task.sleep(for: .milliseconds(5)) }
        if dropNextSend {
            dropNextSend = false
            throw JarvisMailError(.network, message: "lost", outcomeUnknown: true)
        }
        _ = try draft(draftId)
        guard drafts[draftId]?["revision"] as? String == revision else {
            throw JarvisMailError(.conflict, message: "changed", status: 409)
        }
        if receipts[key] == nil {
            sent.append(revision)
            receipts[key] = "queued"
        }
        if loseNextSend {
            loseNextSend = false
            throw JarvisMailError(.network, message: "lost", outcomeUnknown: true)
        }
        return try receipt(key, receipts[key]!)
    }

    func receipt(sendId: String) async throws -> JarvisMailReceipt {
        try online()
        guard let status = receipts[sendId] else { throw JarvisMailError(.notFound, message: "-", status: 404) }
        return try receipt(sendId, status)
    }

    func cancel(sendId: String, key: String) async throws -> JarvisMailReceipt {
        receipts[sendId] = "cancelled"
        return try receipt(sendId, "cancelled")
    }

    func receiptByKey(_ key: String) async throws -> JarvisMailReceipt {
        if holdsLookup {
            holdsLookup = false
            isHoldingLookup = true
            while isHoldingLookup { try await Task.sleep(for: .milliseconds(5)) }
        }
        return try await receipt(sendId: key)
    }
    func queuedSends() async throws -> [JarvisMailReceipt] { [] }
    func sendLookup(draftId: String, revision: String) async throws -> JarvisMailReceipt? { nil }

    func replySuggestion(threadId: String, messageId: String, revision: String, key: String) async throws -> String {
        guard try await currentRevision(threadId: threadId, messageId: messageId) == revision else {
            throw JarvisMailError(.conflict, message: "changed", status: 409)
        }
        return "Yes, Friday works."
    }

    private struct Mirror: JarvisMailMirror {
        let gmail: FakeGmail
        func state() async throws -> JarvisMailSyncState { throw JarvisMailError(.notFound, message: "-") }
        func refresh() async throws -> JarvisMailSyncState { throw JarvisMailError(.throttled, message: "-") }
        func refreshThread(_ threadId: String) async throws -> JarvisMailBodiesRefresh {
            throw JarvisMailError(.notFound, message: "-")
        }
        func labels() async throws -> [JarvisMailLabel] { [] }
        func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage {
            try await gmail.savedPage(query.place, unreadOnly: query.search == "is:unread", cursor: query.cursor)
        }
        func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
            try await gmail.savedPage(.folder(.inbox), unreadOnly: filter == .unread, cursor: cursor)
        }
        func detail(threadId: String) async throws -> JarvisMailDetail { try await gmail.savedDetail(threadId) }
        func changes(cursor: String, limit: Int) async throws -> JarvisMailChanges {
            throw JarvisMailError(.notFound, message: "-")
        }
        func download(messageId: String, attachmentId: String) async throws -> Data { Data() }
    }
}

private final class SavedInbox: JarvisMailSnapshotKeeping, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: JarvisMailSnapshot?
    func load() async -> JarvisMailSnapshot? { lock.withLock { snapshot } }
    func save(_ value: JarvisMailSnapshot) async { lock.withLock { snapshot = value } }
}

private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var value = Date()
    var now: Date { lock.withLock { value } }
    func advance(_ seconds: TimeInterval) { lock.withLock { value.addTimeInterval(seconds) } }
}

/// Ends the session as soon as a key is stored, before its request can leave.
private final class EndingSends: JarvisMailPendingSendStore, @unchecked Sendable {
    private let kept = MemorySends()
    private let session: JarvisMailSession
    init(_ session: JarvisMailSession) { self.session = session }
    func load() -> [JarvisMailPendingSend] { kept.load() }
    func save(_ sends: [JarvisMailPendingSend]) {
        kept.save(sends)
        if !sends.isEmpty { session.end() }
    }
}

/// The app's client over a server whose stored sign-in can be slow to read.
private actor SlowSignIn: HTTPTransport, TokenStore, AccessTokenProvider {
    private var holdsRead = false
    private(set) var isHolding = false
    private(set) var writes = 0
    private var losesSends = false
    private var sent: String?
    private var isRecorded = false
    func holdNextRead() { holdsRead = true }
    func release() { isHolding = false }
    /// The service takes a send, but its answer never arrives.
    func loseSends() { losesSends = true }
    /// The receipt of a taken send can be read now.
    func record() { isRecorded = true }
    func read() async throws -> String? {
        if holdsRead {
            holdsRead = false
            isHolding = true
            while isHolding { try await Task.sleep(for: .milliseconds(5)) }
        }
        return "js.signed-in"
    }
    func write(_ token: String) async throws {}
    func delete() async throws {}
    func currentToken(for request: HTTPRequest) async throws -> String { throw JarvisClientError.signInRequired }
    func requestSignIn() async {}
    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        if request.method != .get {
            writes += 1
            if losesSends {
                sent = request.headers["Idempotency-Key"]
                throw HTTPTransportFailure.network
            }
        } else if let sent, isRecorded, request.url.lastPathComponent == sent {
            return HTTPResponse(statusCode: 200, body: Data("""
            {"sendId":"\(sent)","status":"sent","cancelUntil":"2026-12-28T09:00:10.000Z"}
            """.utf8))
        }
        return HTTPResponse(statusCode: 404, body: Data(#"{"error":"missing","message":"missing"}"#.utf8))
    }
}

private final class MemorySends: JarvisMailPendingSendStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [JarvisMailPendingSend] = []
    func load() -> [JarvisMailPendingSend] { lock.withLock { values } }
    func save(_ sends: [JarvisMailPendingSend]) { lock.withLock { values = sends } }
}

private final class MemoryFollowed: JarvisMailFollowedSendKeeping, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]
    func load() -> [String: String] { lock.withLock { values } }
    func save(_ sends: [String: String]) { lock.withLock { values = sends } }
}

private final class MemoryDrafts: JarvisMailDraftKeeping, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: JarvisMailDraftRecord] = [:]
    private var written: [String] = []
    var keys: [String] { lock.withLock { values.keys.sorted() } }
    func load(_ key: String) -> JarvisMailDraftRecord? { lock.withLock { values[key] } }
    func save(_ record: JarvisMailDraftRecord, key: String) {
        lock.withLock {
            values[key] = record
            written.removeAll { $0 == key }
            written.insert(key, at: 0)
        }
    }
    func remove(_ key: String) {
        lock.withLock {
            values[key] = nil
            written.removeAll { $0 == key }
        }
    }
    func all() -> [(key: String, record: JarvisMailDraftRecord)] {
        lock.withLock { written.compactMap { key in values[key].map { (key, $0) } } }
    }
}

private typealias Message = FakeGmail.Message

@MainActor
final class JarvisMailStoreTests: XCTestCase {
    /// The two drafts as Gmail names them (#2966).
    private let firstDraft = "s:1234567890123456789"
    private let secondDraft = "s:-1234567890123456789"

    private func withTwoDrafts(_ drafts: any JarvisMailDraftKeeping = MemoryDrafts(),
                               pending: MemorySends = MemorySends()) async -> (FakeGmail, JarvisMailStore) {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.addDraft(firstDraft, thread: "t1", message: "d1")
        await gmail.addDraft(secondDraft, thread: "new", message: "d2")
        let store = await draftStore(gmail, drafts, pending: pending)
        await store.show(.folder(.drafts))
        return (gmail, store)
    }

    private func draftStore(_ gmail: FakeGmail, _ drafts: any JarvisMailDraftKeeping,
                            pending: MemorySends = MemorySends()) async -> JarvisMailStore {
        let backend = JarvisMailBackend(status: { try await gmail.status() },
                                        adapter: { $0 == gmail.accountId ? gmail : FakeGmail(accountId: $0) },
                                        pendingSends: pending, followedSends: MemoryFollowed())
        let store = JarvisMailStore(backend: backend, drafts: drafts, sleep: { _ in throw CancellationError() })
        await store.connect()
        return store
    }

    private func waits(_ what: String, _ condition: () -> Bool) async throws {
        for _ in 0..<400 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail(what)
    }

    private func draftIDs(_ store: JarvisMailStore) -> [String] { store.rows.compactMap(\.draftId) }

    func testReturningAfterADiscardElsewhereShowsOnlyWhatGmailStillHas() async throws {
        let (gmail, store) = await withTwoDrafts()
        XCTAssertEqual(draftIDs(store), [firstDraft, secondDraft])

        await gmail.discardDraft(firstDraft)
        await store.activate()
        XCTAssertEqual(draftIDs(store), [secondDraft], "coming back moments later still asks Gmail")

        // A failed read keeps what was shown and says so; it is not an empty folder.
        await gmail.failDrafts(true)
        await store.activate()
        XCTAssertEqual(draftIDs(store), [secondDraft])
        XCTAssertEqual(store.listError, "Mail is unavailable right now.")
        await gmail.failDrafts(false)

        store.openDraft(secondDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("the surviving draft opens") { composer.saveState == .saved }
        XCTAssertEqual(composer.body, "Written elsewhere d2")
        store.closeComposer()

        await gmail.discardDraft(secondDraft)
        await store.activate()
        XCTAssertEqual(draftIDs(store), [])
        XCTAssertFalse(store.isLoading, "a confirmed empty folder")
        XCTAssertNil(store.listError)
    }

    func testAFirstDraftsReadThatFailsRecoversOnTheNextReturn() async throws {
        let gmail = FakeGmail()
        await gmail.addDraft(firstDraft, thread: "new", message: "d1")
        let store = await draftStore(gmail, MemoryDrafts())
        await gmail.failDrafts(true)
        await store.show(.folder(.drafts))
        XCTAssertEqual(store.phase, .failed("Mail is unavailable right now."))
        await gmail.failDrafts(false)
        await store.activate()
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(draftIDs(store), [firstDraft])
    }

    func testADiscardAtTheEndOfDraftsClearsItsMarkInTheInboxAtOnce() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        await gmail.addDraft(firstDraft, thread: "t1", message: "d1")
        await gmail.addDraft(secondDraft, thread: "t2", message: "d2")
        let store = await draftStore(gmail, MemoryDrafts())
        XCTAssertTrue(try row(store, "t2").isDraft)
        await store.show(.folder(.drafts))
        // The saved copy has not learned of the discard.
        await gmail.freezeSavedCopy()
        await gmail.discardDraft(secondDraft)
        await store.sync()
        await store.show(.folder(.inbox))
        XCTAssertFalse(try row(store, "t2").isDraft)
        XCTAssertTrue(try row(store, "t1").isDraft)
    }

    func testAStaleRowOfADiscardedDraftGoesAndNothingIsKeptOrRetried() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        await gmail.discardDraft(firstDraft)
        store.openDraft(firstDraft)
        try await waits("the compose closes") { store.composer == nil }
        XCTAssertEqual(store.notice?.text, "That draft was removed or sent in Gmail.")
        try await waits("the row goes") { draftIDs(store) == [secondDraft] }
        await store.activate()
        XCTAssertEqual(drafts.keys, [], "no empty draft is left on the iPhone")
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)

        // An outage is not a removal: the draft stays and says why.
        await gmail.failDrafts(true)
        store.openDraft(secondDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("the failure shows") { composer.error != nil }
        XCTAssertEqual(composer.error, "Mail is unavailable right now.")
        XCTAssertEqual(composer.draftId, secondDraft)
        XCTAssertEqual(draftIDs(store), [secondDraft])
    }

    func testUnsavedTextOfADiscardedDraftStaysOnTheIPhoneAndIsNeverPutBackByItself() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        store.openDraft(firstDraft)
        var composer = try XCTUnwrap(store.composer)
        try await waits("loaded") { composer.saveState == .saved }
        composer.body = "Changed on the iPhone"
        await gmail.discardDraft(firstDraft)
        store.closeComposer()
        try await waits("told") { store.notice?.text.contains("kept") == true }
        try await waits("the row goes") { draftIDs(store) == [secondDraft] }
        await store.activate()

        store.composeNew()
        composer = try XCTUnwrap(store.composer)
        XCTAssertEqual(composer.body, "Changed on the iPhone")
        XCTAssertNil(composer.draftId)

        // After a restart it is still only on the iPhone, through autosave, closing and returning.
        let again = await draftStore(gmail, drafts)
        again.composeNew()
        composer = try XCTUnwrap(again.composer)
        XCTAssertEqual(composer.body, "Changed on the iPhone")
        let saved = await composer.save()
        XCTAssertFalse(saved)
        composer.body = "Changed again"
        again.closeComposer()
        await again.activate()
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)

        // Reviewing it to send is Dan's own choice to make a draft of it.
        again.composeNew()
        composer = try XCTUnwrap(again.composer)
        XCTAssertEqual(composer.body, "Changed again")
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testKeptTextNeverReplacesAnUnsentNewMessage() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        store.composeNew()
        try XCTUnwrap(store.composer).body = "Another unsent message"
        await gmail.failDrafts(true)
        await gmail.setOffline(true)
        store.closeComposer()
        try await waits("kept") { store.notice?.text == "Draft kept on this iPhone" }
        await gmail.setOffline(false)
        await gmail.failDrafts(false)

        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("loaded") { composer.saveState == .saved }
        composer.body = "Changed on the iPhone"
        await gmail.discardDraft(firstDraft)
        let saved = await composer.save()
        XCTAssertFalse(saved)
        XCTAssertTrue(store.composer === composer, "still on screen with its text")
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Your text is kept on this iPhone.")
        store.closeComposer()
        store.composeNew()
        XCTAssertEqual(store.composer?.body, "Another unsent message")
    }

    func testSendingADiscardedDraftSendsNothing() async throws {
        let (gmail, store) = await withTwoDrafts()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("loaded") { composer.saveState == .saved }
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        await gmail.discardDraft(firstDraft)
        await store.send()
        let sent = await gmail.sent
        XCTAssertEqual(sent, [])
        XCTAssertNil(store.composer)
        XCTAssertEqual(store.notice?.text, "Not sent. That draft was removed or sent in Gmail.")
    }

    func testTheOpenConversationDropsADraftDiscardedElsewhere() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.addDraft(firstDraft, thread: "t1", message: "d1")
        let store = await draftStore(gmail, MemoryDrafts())
        await store.open(try row(store, "t1")).value
        XCTAssertEqual(store.conversation?.messages.map(\.messageId), ["m1", "d1"])
        await gmail.freezeSavedCopy()

        // A Drafts list that cannot be read does not say the draft changed or was sent.
        await gmail.failDrafts(true)
        await store.openDraft(messageId: "d1")
        XCTAssertEqual(store.notice?.text, "Mail is unavailable right now.")
        await gmail.failDrafts(false)

        await gmail.discardDraft(firstDraft)
        await store.activate()
        XCTAssertEqual(store.conversation?.messages.map(\.messageId), ["m1"])
        try await waits("the row loses its mark") { store.rows.first?.isDraft == false }
        store.closeConversation()
        await store.open(try row(store, "t1")).value
        XCTAssertEqual(store.conversation?.messages.map(\.messageId), ["m1"], "the behind copy does not bring it back")

        // Another launch, the saved copy still behind: opening asks Gmail about the draft it shows.
        let fresh = await draftStore(gmail, MemoryDrafts())
        await fresh.open(try row(fresh, "t1")).value
        XCTAssertEqual(fresh.conversation?.messages.map(\.messageId), ["m1"])
        let actions = await gmail.actions
        XCTAssertEqual(actions, [], "nothing is marked or changed")
    }

    func testReplyAfterItsDraftWasDiscardedElsewhereStartsAfresh() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let drafts = MemoryDrafts()
        // Once with the compose still held, once after a restart with only what the iPhone kept.
        for restarts in [false, true] {
            var store = await draftStore(gmail, drafts)
            await store.open(try row(store, "t1")).value
            let message = try XCTUnwrap(store.conversation?.latest)
            store.reply(.reply, to: message)
            let composer = try XCTUnwrap(store.composer)
            composer.body = "On my way"
            let saved = await composer.save()
            XCTAssertTrue(saved)
            store.closeComposer()
            await gmail.discardDraft(try XCTUnwrap(composer.draftId))
            if restarts {
                store = await draftStore(gmail, drafts)
                await store.open(try row(store, "t1")).value
            }
            store.reply(.reply, to: message)
            try await waits("a fresh reply") { store.composer?.draftId == nil && store.composer?.body == "" }
            XCTAssertEqual(drafts.keys, [], "the discarded text is not kept")
            store.closeComposer()
        }
    }

    func testTappingADraftThatIsGoneTakesItOutOfTheConversation() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.addDraft(firstDraft, thread: "t1", message: "d1")
        let store = await draftStore(gmail, MemoryDrafts())
        await store.open(try row(store, "t1")).value
        await gmail.discardDraft(firstDraft)
        await store.openDraft(messageId: "d1")
        XCTAssertEqual(store.notice?.text, "That draft changed or was sent. Open Drafts to find it.")
        XCTAssertEqual(store.conversation?.messages.map(\.messageId), ["m1"])
        XCTAssertNil(store.composer)
    }
    // MARK: Recovering only Dan's own unsaved work (#2966)

    private func loaded(_ store: JarvisMailStore, _ draftId: String) async throws -> JarvisMailComposer {
        store.openDraft(draftId)
        let composer = try XCTUnwrap(store.composer)
        try await waits("loaded \(draftId)") { composer.saveState == .saved }
        return composer
    }

    /// A body typed with no connection, so it is only on the iPhone.
    private func editOffline(_ gmail: FakeGmail, _ store: JarvisMailStore, _ draftId: String,
                             body: String) async throws {
        let composer = try await loaded(store, draftId)
        composer.body = body
        await gmail.setOffline(true)
        store.closeComposer()
        try await waits("kept") { store.notice?.text == "Draft kept on this iPhone" }
        await gmail.setOffline(false)
    }

    private func untilDraftCallWaits(_ gmail: FakeGmail) async throws {
        for _ in 0..<400 {
            if await gmail.waitingDraftCalls > 0 { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("no draft call is waiting")
    }

    func testALateRemovalAfterAnAccountSwitchStaysWithItsOwnAccount() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        let composer = try await loaded(store, firstDraft)
        composer.body = "Only for the first account"
        await gmail.holdDrafts()
        let saving = Task { await composer.save() }
        try await untilDraftCallWaits(gmail)
        await gmail.switchAccount()
        await store.connect()
        await gmail.discardDraft(firstDraft)
        await gmail.releaseDrafts()
        let saved = await saving.value
        XCTAssertFalse(saved)
        XCTAssertNil(store.notice, "the other account hears nothing of it")
        store.composeNew()
        XCTAssertEqual(store.composer?.body, "")
        store.closeComposer()
        XCTAssertEqual(drafts.keys.filter { !$0.hasPrefix(gmail.accountId + "/") }, [])

        await gmail.switchAccount(to: gmail.accountId)
        await store.connect()
        store.composeNew()
        XCTAssertEqual(store.composer?.body, "Only for the first account")
    }

    func testReopeningNeverWritesOldTextOverNewerGmailText() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let drafts = MemoryDrafts()
        var store = await draftStore(gmail, drafts)
        await store.open(try row(store, "t1")).value
        let message = try XCTUnwrap(store.conversation?.latest)
        store.reply(.reply, to: message)
        var composer = try XCTUnwrap(store.composer)
        composer.body = "Written on the iPhone"
        let created = await composer.save()
        XCTAssertTrue(created)
        let id = try XCTUnwrap(composer.draftId)
        store.closeComposer()

        // From Reply and from Drafts, held and after a restart.
        for (round, restarts) in [false, true].enumerated() {
            for fromDrafts in [false, true] {
                let newer = "Edited in Gmail \(round) \(fromDrafts)"
                await gmail.editDraft(id, text: newer)
                if restarts {
                    store = await draftStore(gmail, drafts)
                    await store.open(try row(store, "t1")).value
                }
                if fromDrafts { store.openDraft(id) } else { store.reply(.reply, to: message) }
                composer = try XCTUnwrap(store.composer)
                try await waits("Gmail's text, \(newer)") { composer.body == newer }
                _ = await composer.save()
                store.closeComposer()
                await store.activate()
                let text = await gmail.draftText(id)
                XCTAssertEqual(text, newer)
            }
        }
    }

    func testAnUnsavedFieldIsKeptWhileTheOthersFollowGmail() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        try await editOffline(gmail, store, firstDraft, body: "Offline body")
        await gmail.editDraft(firstDraft, subject: "Subject from Gmail")

        let again = await draftStore(gmail, drafts)
        again.openDraft(firstDraft)
        let composer = try XCTUnwrap(again.composer)
        try await waits("merged") { composer.subject == "Subject from Gmail" }
        XCTAssertEqual(composer.body, "Offline body")
        let saved = await composer.save()
        XCTAssertTrue(saved)
        let text = await gmail.draftText(firstDraft), subject = await gmail.draftSubject(firstDraft)
        XCTAssertEqual(text, "Offline body")
        XCTAssertEqual(subject, "Subject from Gmail")
    }

    func testASaveRefusedBecauseGmailMovedNeverPutsOldFieldsBack() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        await gmail.editDraft(firstDraft, subject: "Subject from Gmail")
        composer.body = "Mine"
        let refused = await composer.save()
        XCTAssertFalse(refused)
        let saved = await composer.save()
        XCTAssertTrue(saved)
        let text = await gmail.draftText(firstDraft), subject = await gmail.draftSubject(firstDraft)
        XCTAssertEqual(text, "Mine")
        XCTAssertEqual(subject, "Subject from Gmail")
    }

    func testTextChangedInBothPlacesIsNotWrittenUntilReviewIsPressedAgain() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        try await editOffline(gmail, store, firstDraft, body: "Offline body")
        await gmail.editDraft(firstDraft, text: "Gmail body")

        var again = await draftStore(gmail, drafts)
        again.openDraft(firstDraft)
        var composer = try XCTUnwrap(again.composer)
        try await waits("told") { composer.error?.hasPrefix("Also changed in Gmail") == true }
        XCTAssertEqual(composer.body, "Offline body")
        composer.body = "Offline body, more"
        var saved = await composer.save()
        XCTAssertFalse(saved)
        again.closeComposer()
        await again.activate()

        again = await draftStore(gmail, drafts)
        again.openDraft(firstDraft)
        composer = try XCTUnwrap(again.composer)
        try await waits("still told") { composer.error?.hasPrefix("Also changed in Gmail") == true }
        saved = await composer.save()
        XCTAssertFalse(saved)
        await composer.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8),
                              choice: composer.attachChoice())
        XCTAssertEqual(composer.error, "Also changed in Gmail. Review first, then attach.")
        var text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Gmail body")

        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.step, .edit)
        XCTAssertEqual(composer.error, "Press Review again to replace Gmail's newer text with this.")
        text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Gmail body")
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Offline body, more")
        let sent = await gmail.sent
        XCTAssertEqual(sent, [])
    }

    func testTypingWhileADraftLoadsNeitherWipesTheOtherFieldsNorWritesByItself() async throws {
        let (gmail, store) = await withTwoDrafts()
        await gmail.holdDrafts()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await untilDraftCallWaits(gmail)
        composer.body = "Typed early"
        await gmail.releaseDrafts()
        try await waits("read") { composer.subject == "Subject t1" }
        XCTAssertEqual(composer.to, "a@example.com")
        XCTAssertEqual(composer.body, "Typed early")
        let saved = await composer.save()
        XCTAssertFalse(saved, "Gmail's text was never seen")
        let text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Written elsewhere d1")

        // Where Gmail had nothing, there is nothing to lose.
        await gmail.editDraft(secondDraft, text: "")
        await gmail.holdDrafts()
        store.closeComposer()
        store.openDraft(secondDraft)
        let empty = try XCTUnwrap(store.composer)
        empty.body = "Into an empty draft"
        await gmail.releaseDrafts()
        try await waits("read") { empty.subject == "Subject new" }
        let written = await empty.save()
        XCTAssertTrue(written)
    }

    func testASendRefusedBecauseGmailMovedShowsGmailsText() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        composer.body = "Mine"
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        await gmail.editDraft(firstDraft, text: "Newer")
        await store.send()
        let sent = await gmail.sent
        XCTAssertEqual(sent, [])
        XCTAssertEqual(composer.body, "Newer")
        XCTAssertEqual(composer.step, .edit)
    }

    func testRemovingAFileKeepsTextGmailDoesNotHaveYet() async throws {
        let (gmail, store) = await withTwoDrafts()
        await gmail.attachFile(firstDraft, name: "plan.pdf")
        let composer = try await loaded(store, firstDraft)
        composer.body = "Not saved yet"
        await composer.remove(try XCTUnwrap(composer.attachments.first))
        XCTAssertEqual(composer.body, "Not saved yet")
    }

    func testTextLeftUnsavedBeforeARestartIsFoundAfterItsDraftIsDiscarded() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        try await editOffline(gmail, store, firstDraft, body: "Written offline")
        await gmail.discardDraft(firstDraft)

        let again = await draftStore(gmail, drafts)
        XCTAssertEqual(again.notice?.text, "Removed or sent in Gmail. Your text is kept under Compose.")
        XCTAssertNil(again.composer)
        again.composeNew()
        XCTAssertEqual(again.composer?.body, "Written offline")
        XCTAssertNil(again.composer?.draftId)
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
    }

    func testReviewPressedWhileTheDraftIsStillBeingReadNeverOverwritesGmail() async throws {
        let (gmail, store) = await withTwoDrafts()
        try await editOffline(gmail, store, firstDraft, body: "Offline body")
        await gmail.editDraft(firstDraft, text: "Newer Gmail body")
        await gmail.holdDrafts()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await untilDraftCallWaits(gmail)
        let reviewing = Task { await composer.review() }
        // A second tap while the first still waits is not an answer to a warning Dan has not seen.
        let again = Task { await composer.review() }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.releaseDrafts()
        var reviewed = await reviewing.value
        let tappedTwice = await again.value
        XCTAssertFalse(reviewed)
        XCTAssertFalse(tappedTwice)
        XCTAssertEqual(composer.error, "Press Review again to replace Gmail's newer text with this.")
        var text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Newer Gmail body")

        // Telling him was for that Gmail revision; a newer one is told again.
        await gmail.editDraft(firstDraft, text: "Newer still")
        reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Newer still")
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Offline body")
    }

    func testReviewPressedWhileASaveFindsTheDraftRemovedOnlySaysSo() async throws {
        let (gmail, store) = await withTwoDrafts()
        await gmail.attachFile(firstDraft, name: "plan.pdf")
        let composer = try await loaded(store, firstDraft)
        composer.body = "See the plan"
        await gmail.holdDrafts()
        let autosave = Task { await composer.save() }
        try await untilDraftCallWaits(gmail)
        await gmail.discardDraft(firstDraft)
        let reviewing = Task { await composer.review() }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.releaseDrafts()
        _ = await autosave.value
        var reviewed = await reviewing.value
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.error, "Press Review again to make a new Gmail draft, without plan.pdf.")
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testAttachingWhileTheDraftIsStillBeingReadNeverWritesOverGmail() async throws {
        let (gmail, store) = await withTwoDrafts()
        try await editOffline(gmail, store, firstDraft, body: "Offline body")
        await gmail.editDraft(firstDraft, text: "Newer Gmail body")
        await gmail.holdDrafts()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await untilDraftCallWaits(gmail)
        let attaching = Task {
            await composer.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8),
                                  choice: composer.attachChoice())
        }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.releaseDrafts()
        await attaching.value
        XCTAssertEqual(composer.error, "Also changed in Gmail. Review first, then attach.")
        let text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Newer Gmail body")
    }

    func testARemovalFoundWhileReviewWaitsIsOnlyShownAndTheNextReviewRecovers() async throws {
        let (gmail, store) = await withTwoDrafts()
        try await editOffline(gmail, store, firstDraft, body: "Offline body")
        await gmail.holdDrafts()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await untilDraftCallWaits(gmail)
        let reviewing = Task { await composer.review() }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.discardDraft(firstDraft)
        await gmail.releaseDrafts()
        var reviewed = await reviewing.value
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Your text is kept on this iPhone.")
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testAttachOnAShownRemovalWithNothingLostMakesANewDraft() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        composer.body = "Mine"
        await gmail.discardDraft(firstDraft)
        let saved = await composer.save()
        XCTAssertFalse(saved)
        await composer.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8),
                              choice: composer.attachChoice())
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
        XCTAssertNotNil(composer.draftId)
    }

    /// A picker or a loading photo keeps what the editor showed when it opened (#2966).
    func testAPickerOpenWhileTheDraftIsRemovedRecreatesNothing() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        composer.body = "Mine"
        let choice = composer.attachChoice()
        await gmail.discardDraft(firstDraft)
        let saved = await composer.save()
        XCTAssertFalse(saved)
        await composer.attach(name: "photo.jpg", mimeType: "image/jpeg", data: Data("x".utf8), choice: choice)
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        XCTAssertEqual(composer.error,
                       "Removed or sent in Gmail. Your text is kept on this iPhone, without photo.jpg.")
        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testAPickedFileNeverGoesToAnotherCompose() async throws {
        let (gmail, store) = await withTwoDrafts()
        let first = try await loaded(store, firstDraft)
        let choice = first.attachChoice()
        store.closeComposer()
        let second = try await loaded(store, secondDraft)
        await second.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8), choice: choice)
        XCTAssertNil(second.error, "nothing was tried")
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
    }

    func testAttachThatWaitsIntoARemovalRecreatesNothing() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        composer.body = "Mine"
        await gmail.holdDrafts()
        let autosave = Task { await composer.save() }
        try await untilDraftCallWaits(gmail)
        await gmail.discardDraft(firstDraft)
        let attaching = Task {
            await composer.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8),
                                  choice: composer.attachChoice())
        }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.releaseDrafts()
        _ = await autosave.value
        await attaching.value
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        XCTAssertEqual(composer.error,
                       "Removed or sent in Gmail. Your text is kept on this iPhone, without a.txt.")
    }

    func testFilesOfADraftRemovedWhileTheAppWasClosedAreStillNamed() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        await gmail.attachFile(firstDraft, name: "plan.pdf")
        try await editOffline(gmail, store, firstDraft, body: "Written offline")
        await gmail.discardDraft(firstDraft)

        let again = await draftStore(gmail, drafts)
        again.composeNew()
        let composer = try XCTUnwrap(again.composer)
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Your text is kept on this iPhone, without plan.pdf.")
        await composer.attach(name: "a.txt", mimeType: "text/plain", data: Data("x".utf8),
                              choice: composer.attachChoice())
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Review first, then attach.")
        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.error, "Press Review again to make a new Gmail draft, without plan.pdf.")
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testEveryRemovedTextCanBeResumedNotOnlyFive() async throws {
        let gmail = FakeGmail()
        let ids = (1...7).map { "s:\($0)" }
        for (index, id) in ids.enumerated() { await gmail.addDraft(id, thread: "t\(index)", message: "d\(index)") }
        let drafts = MemoryDrafts()
        let store = await draftStore(gmail, drafts)
        for id in ids {
            let composer = try await loaded(store, id)
            composer.body = "Mine \(id)"
            await gmail.discardDraft(id)
            let saved = await composer.save()
            XCTAssertFalse(saved)
            store.closeComposer()
        }
        let again = await draftStore(gmail, drafts)
        var found: Set<String> = []
        for _ in ids {
            again.composeNew()
            let composer = try XCTUnwrap(again.composer)
            found.insert(composer.body)
            composer.to = ""
            composer.subject = ""
            composer.body = ""
            again.closeComposer()
        }
        XCTAssertEqual(found, Set(ids.map { "Mine \($0)" }))
        XCTAssertEqual(drafts.keys, [])
    }

    func testFilesRemovedWithTheDraftAreNamedBeforeItCanBeReviewed() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        await gmail.attachFile(firstDraft, name: "plan.pdf")
        var composer = try await loaded(store, firstDraft)
        composer.body = "See the plan"
        await gmail.discardDraft(firstDraft)
        let saved = await composer.save()
        XCTAssertFalse(saved)
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Your text is kept on this iPhone, without plan.pdf.")
        store.closeComposer()

        let again = await draftStore(gmail, drafts)
        again.composeNew()
        composer = try XCTUnwrap(again.composer)
        XCTAssertEqual(composer.error, "Removed or sent in Gmail. Your text is kept on this iPhone, without plan.pdf.")
        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.error, "Press Review again to make a new Gmail draft, without plan.pdf.")
        var created = await gmail.createdDrafts
        XCTAssertEqual(created, 0)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    // MARK: Opening the draft Dan tapped (#2966)

    private let notWholeNote = "Open it in Gmail Drafts. Nothing was changed."
    private let keptNotWholeNote =
        "Jarvis can't show this whole draft. Your text stays on this iPhone; open the draft in Gmail Drafts."

    func testADraftTheServiceCannotReadIsNeverShownAsAnEmptyMessage() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        await gmail.setUnreadable(firstDraft, true)
        store.openDraft(firstDraft)
        var composer = try XCTUnwrap(store.composer)
        try await waits("failed") { composer.error != nil }
        XCTAssertTrue(composer.isAwaitingDraft)
        XCTAssertTrue(composer.isUnreadable, "reading it again would be refused the same way")
        XCTAssertEqual(composer.title, "Draft")
        XCTAssertEqual(composer.error, notWholeNote)
        XCTAssertFalse(composer.canReview)
        store.closeComposer()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertNil(store.notice, "nothing was typed, so nothing is kept")
        XCTAssertEqual(drafts.keys, [])

        // The other draft still opens, and this one once Gmail's copy can be read.
        let other = try await loaded(store, secondDraft)
        XCTAssertEqual(other.body, "Written elsewhere d2")
        store.closeComposer()
        store.openDraft(firstDraft)
        composer = try XCTUnwrap(store.composer)
        try await waits("failed again") { composer.error != nil }
        await gmail.setUnreadable(firstDraft, false)
        await store.activate()
        XCTAssertFalse(composer.isAwaitingDraft)
        XCTAssertFalse(composer.isUnreadable)
        XCTAssertNil(composer.error)
        XCTAssertEqual(composer.body, "Written elsewhere d1")
        let patches = await gmail.patches, created = await gmail.createdDrafts
        XCTAssertEqual(patches, 0)
        XCTAssertEqual(created, 0)

        // A gap found while writing keeps the text here and says why.
        await gmail.setUnreadable(firstDraft, true)
        composer.body = "Typed"
        let written = await composer.save()
        XCTAssertFalse(written)
        XCTAssertEqual(composer.saveState, .failed(keptNotWholeNote))
        XCTAssertEqual(composer.body, "Typed")
    }

    func testTextKeptOnTheIPhoneSurvivesADraftJarvisCannotShow() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        try await editOffline(gmail, store, firstDraft, body: "Typed offline")
        await gmail.setUnreadable(firstDraft, true)

        var again = await draftStore(gmail, drafts)
        again.openDraft(firstDraft)
        var composer = try XCTUnwrap(again.composer)
        try await waits("told") { composer.error != nil }
        XCTAssertFalse(composer.isAwaitingDraft, "his text is shown, never an empty editor")
        XCTAssertEqual(composer.body, "Typed offline")
        XCTAssertEqual(composer.error, keptNotWholeNote)
        composer.body = "Typed offline, more"
        let saved = await composer.save()
        XCTAssertFalse(saved)
        let reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        again.closeComposer()
        try await waits("kept") { again.notice?.text == "Draft kept on this iPhone" }
        let patches = await gmail.patches, created = await gmail.createdDrafts
        XCTAssertEqual(patches, 0)
        XCTAssertEqual(created, 0)

        await gmail.setUnreadable(firstDraft, false)
        again = await draftStore(gmail, drafts)
        again.openDraft(firstDraft)
        composer = try XCTUnwrap(again.composer)
        await composer.load()
        XCTAssertEqual(composer.body, "Typed offline, more")
        XCTAssertNil(composer.error)
    }

    /// Read, closed, then changed in Gmail: the next tap must not show or review the copy from before (#2966).
    func testReopeningAfterGmailMadeItUnreadableShowsNoStaleEditor() async throws {
        let (gmail, store) = await withTwoDrafts()
        await gmail.editDraft(firstDraft, subject: "", text: "")
        var composer = try await loaded(store, firstDraft)
        store.closeComposer()

        for unreadable in [true, false] {
            if unreadable {
                await gmail.setUnreadable(firstDraft, true)
            } else {
                await gmail.failDrafts(true)
            }
            store.openDraft(firstDraft)
            composer = try XCTUnwrap(store.composer)
            try await waits("told") { composer.error != nil }
            XCTAssertTrue(composer.isAwaitingDraft, "no editor from the earlier copy")
            XCTAssertEqual(composer.isUnreadable, unreadable)
            XCTAssertFalse(composer.canReview)
            let reviewed = await composer.review()
            XCTAssertFalse(reviewed)
            store.closeComposer()
            await gmail.setUnreadable(firstDraft, false)
            await gmail.failDrafts(false)
        }

        await gmail.editDraft(firstDraft, text: "Changed in Gmail")
        composer = try await loaded(store, firstDraft)
        XCTAssertEqual(composer.body, "Changed in Gmail")
        let patches = await gmail.patches
        XCTAssertEqual(patches, 0)
    }

    func testAFailedReadBlocksReviewAndWritesUntilGmailIsReadAgain() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        // Gmail's copy turns unreadable while writing; reverting the text must not let the old copy be reviewed.
        await gmail.setUnreadable(firstDraft, true)
        composer.body = "Changed here"
        var written = await composer.save()
        XCTAssertFalse(written)
        composer.body = "Written elsewhere d1"
        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        XCTAssertEqual(composer.step, .edit)
        XCTAssertEqual(composer.error, keptNotWholeNote)

        await gmail.setUnreadable(firstDraft, false)
        composer.body = "Changed here"
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        let text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Changed here")
        written = await composer.save()
        XCTAssertTrue(written)
    }

    func testReopeningWithUnsavedTextKeepsItAndRecoversWhenGmailCanBeReadAgain() async throws {
        let (gmail, store) = await withTwoDrafts()
        try await editOffline(gmail, store, firstDraft, body: "Typed offline")
        await gmail.setUnreadable(firstDraft, true)
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("told") { composer.error != nil }
        XCTAssertEqual(composer.body, "Typed offline")
        var reviewed = await composer.review()
        XCTAssertFalse(reviewed)
        var patches = await gmail.patches
        XCTAssertEqual(patches, 0)

        await gmail.setUnreadable(firstDraft, false)
        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        patches = await gmail.patches
        XCTAssertEqual(patches, 1)
        let text = await gmail.draftText(firstDraft)
        XCTAssertEqual(text, "Typed offline")
    }

    func testReplyingAgainShowsGmailsDraftOrNothing() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let store = await draftStore(gmail, MemoryDrafts())
        await store.open(try row(store, "t1")).value
        let message = try XCTUnwrap(store.conversation?.latest)
        store.reply(.reply, to: message)
        var composer = try XCTUnwrap(store.composer)
        composer.body = "Sent from here"
        let created = await composer.save()
        XCTAssertTrue(created)
        let id = try XCTUnwrap(composer.draftId)
        store.closeComposer()

        await gmail.setUnreadable(id, true)
        store.reply(.reply, to: message)
        composer = try XCTUnwrap(store.composer)
        try await waits("told") { composer.error != nil }
        XCTAssertTrue(composer.isAwaitingDraft)
        XCTAssertFalse(composer.canReview)
        store.closeComposer()

        await gmail.setUnreadable(id, false)
        await gmail.editDraft(id, text: "Changed in Gmail")
        store.reply(.reply, to: message, suggest: true)
        composer = try XCTUnwrap(store.composer)
        try await waits("read and suggested") { composer.suggestion != nil }
        XCTAssertEqual(composer.body, "Changed in Gmail")
        XCTAssertEqual(composer.title, "Reply")
    }

    /// The replaced compose is still reading; what it finds must not touch the new one's kept text.
    func testAReplacedComposeChangesNothingWhenItsReadReturns() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        let replaced = try await loaded(store, firstDraft)
        await gmail.holdDrafts()
        let reading = Task { await replaced.load() }
        try await untilDraftCallWaits(gmail)
        store.closeComposer()
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        XCTAssertFalse(composer === replaced)
        composer.body = "Typed while loading"
        composer.persist()
        await gmail.discardDraft(firstDraft)
        await gmail.releaseDrafts()
        _ = await reading.value
        await composer.load()
        XCTAssertNil(store.notice, "only the compose on screen speaks for the draft")
        XCTAssertEqual(composer.body, "Typed while loading")
        XCTAssertTrue(composer.isRemoved)
        store.closeComposer()
        store.composeNew()
        XCTAssertEqual(store.composer?.body, "Typed while loading")
    }

    // MARK: Switching away while Gmail is slow (#2966)

    /// How a held request is finally answered.
    private enum LateAnswer: CaseIterable { case saved, lost, missing, unreadable, unavailable }

    private func arrange(_ answer: LateAnswer, _ gmail: FakeGmail) async {
        switch answer {
        case .saved: break
        case .lost: await gmail.losePatchAnswer()
        case .missing: await gmail.discardDraft(firstDraft)
        case .unreadable: await gmail.setUnreadable(firstDraft, true)
        case .unavailable: await gmail.failDrafts(true)
        }
    }

    private func recover(_ gmail: FakeGmail) async {
        await gmail.setUnreadable(firstDraft, false)
        await gmail.failDrafts(false)
    }

    private func untilGmailHas(_ gmail: FakeGmail, _ text: String, _ note: String) async throws {
        for _ in 0..<400 {
            if await gmail.draftText(firstDraft) == text { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        let held = await gmail.draftText(firstDraft)
        XCTFail("\(note): Gmail has \(held ?? "nothing")")
    }

    func testTextRevertedWhileAnAutosaveWritesIsNeverLost() async throws {
        for answer in LateAnswer.allCases {
            let (gmail, store) = await withTwoDrafts()
            let composer = try await loaded(store, firstDraft)
            let original = composer.body
            composer.body = "B"
            await gmail.holdNextDraftCall()
            let autosave = Task { await composer.save() }
            try await untilDraftCallWaits(gmail)
            composer.body = original
            store.closeComposer()
            store.openDraft(firstDraft)
            let reopened = try XCTUnwrap(store.composer)
            XCTAssertTrue(reopened === composer, "\(answer): the write is still on its way")
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            _ = await autosave.value
            await reopened.settle()
            if answer == .missing {
                XCTAssertTrue(reopened.isRemoved, "\(answer)")
                XCTAssertEqual(reopened.body, original)
                continue
            }
            await recover(gmail)
            await reopened.load()
            _ = await reopened.save()
            try await untilGmailHas(gmail, original, "\(answer)")
            XCTAssertEqual(reopened.body, original, "\(answer)")
            let reviewed = await reopened.review()
            XCTAssertTrue(reviewed, "\(answer): \(reopened.error ?? "")")
        }
    }

    func testTextRevertedDuringAWriteSurvivesARestart() async throws {
        for answer in [LateAnswer.saved, .lost] {
            let drafts = MemoryDrafts()
            let (gmail, store) = await withTwoDrafts(drafts)
            let composer = try await loaded(store, firstDraft)
            let original = composer.body
            composer.body = "B"
            await gmail.holdNextDraftCall()
            let autosave = Task { await composer.save() }
            try await untilDraftCallWaits(gmail)
            composer.body = original
            store.closeComposer()
            // The app is closed: only what was stored survives, while the request still reaches Gmail.
            composer.retire()
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            _ = await autosave.value
            try await untilGmailHas(gmail, "B", "\(answer)")

            let again = await draftStore(gmail, drafts)
            again.openDraft(firstDraft)
            let restored = try XCTUnwrap(again.composer)
            XCTAssertEqual(restored.body, original, "\(answer)")
            await restored.load()
            XCTAssertNil(restored.error, "\(answer): his own write is not someone else's change")
            _ = await restored.save()
            try await untilGmailHas(gmail, original, "\(answer)")
            XCTAssertEqual(restored.body, original, "\(answer)")
        }
    }

    func testAClosedLoadingComposeNeverOverwritesNewerTyping() async throws {
        for answer in [LateAnswer.saved, .missing, .unreadable, .unavailable] {
            let drafts = MemoryDrafts()
            let (gmail, store) = await withTwoDrafts(drafts)
            await gmail.holdNextDraftCall()
            store.openDraft(firstDraft)
            let closed = try XCTUnwrap(store.composer)
            try await untilDraftCallWaits(gmail)
            store.closeComposer()
            let composer = try await loaded(store, firstDraft)
            composer.body = "Newer typing"
            composer.persist()
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            await closed.settle()
            XCTAssertEqual(drafts.load("\(gmail.accountId)/draft:\(firstDraft)")?.body, "Newer typing", "\(answer)")
            XCTAssertEqual(composer.body, "Newer typing")
            XCTAssertNil(store.notice, "\(answer): only the compose on screen speaks")

            await recover(gmail)
            if answer == .missing {
                _ = await composer.save()
                XCTAssertTrue(composer.isRemoved)
                XCTAssertEqual(composer.body, "Newer typing")
            } else {
                _ = await composer.save()
                try await untilGmailHas(gmail, "Newer typing", "\(answer)")
            }
        }
    }

    func testAFailedReadAfterAConflictBlocksReviewUntilGmailIsRead() async throws {
        let unreadable = JarvisMailError(.content, message: "incomplete content", status: 422,
                                         reason: "incomplete_content")
        let unavailable = JarvisMailError(.unavailable, message: "Mail is unavailable right now.", status: 502)
        let missing = JarvisMailError(.notFound, message: "-", status: 404, reason: "missing")
        for failure in [unreadable, unavailable, missing] {
            let (gmail, store) = await withTwoDrafts()
            let composer = try await loaded(store, firstDraft)
            let original = composer.body
            await gmail.editDraft(firstDraft, text: "Changed in Gmail")
            await gmail.failNextReads([failure, failure])
            composer.body = "Mine"
            let saved = await composer.save()
            XCTAssertFalse(saved)
            if failure == missing {
                XCTAssertTrue(composer.isRemoved, "his text is kept, the draft is gone")
                XCTAssertEqual(composer.body, "Mine")
                continue
            }
            composer.body = original
            var reviewed = await composer.review()
            XCTAssertFalse(reviewed, "\(failure.code): the old copy is not reviewed")
            XCTAssertEqual(composer.step, .edit)
            reviewed = await composer.review()
            XCTAssertTrue(reviewed, "\(failure.code)")
            XCTAssertEqual(composer.body, "Changed in Gmail")
        }
    }

    func testAFileIsNotRemovedFromACopyWhoseReadJustFailed() async throws {
        for answer in [LateAnswer.unreadable, .unavailable] {
            let (gmail, store) = await withTwoDrafts()
            await gmail.attachFile(firstDraft, name: "plan.pdf")
            let composer = try await loaded(store, firstDraft)
            let file = try XCTUnwrap(composer.attachments.first)
            await gmail.holdNextDraftCall()
            let reading = Task { await composer.load() }
            try await untilDraftCallWaits(gmail)
            let removing = Task { await composer.remove(file) }
            try await Task.sleep(for: .milliseconds(20))
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            _ = await reading.value
            await removing.value
            var attempts = await gmail.patchAttempts
            XCTAssertEqual(attempts, 0, "\(answer)")
            await recover(gmail)
            await composer.remove(file)
            attempts = await gmail.patchAttempts
            XCTAssertEqual(attempts, 1, "\(answer): once Gmail is read again it is removed")
        }
    }

    func testSendWaitsForAReadAndSendsNothingWhenItFails() async throws {
        let (gmail, store) = await withTwoDrafts()
        let composer = try await loaded(store, firstDraft)
        composer.body = "Mine"
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        await gmail.holdNextDraftCall()
        let reading = Task { await composer.load() }
        try await untilDraftCallWaits(gmail)
        let sending = Task { await store.send() }
        try await Task.sleep(for: .milliseconds(20))
        await gmail.setUnreadable(firstDraft, true)
        await gmail.releaseDrafts()
        _ = await reading.value
        await sending.value
        let sent = await gmail.sent
        XCTAssertEqual(sent, [])
        XCTAssertEqual(composer.step, .edit)
        XCTAssertNotNil(composer.error, "nothing sent is never silent")
    }

    // MARK: Replacing a removed draft, and sign-out (#2966)

    func testTheReplacementOfARemovedDraftIsSentExactlyOnce() async throws {
        for answer in [LateAnswer.unreadable, .unavailable, .lost] {
            for hasFile in [false, true] {
                let note = "\(answer), file: \(hasFile)"
                let (gmail, store) = await withTwoDrafts()
                if hasFile { await gmail.attachFile(firstDraft, name: "plan.pdf") }
                let composer: JarvisMailComposer
                if answer == .lost {
                    composer = try await loaded(store, firstDraft)
                    composer.body = "Mine"
                    await gmail.losePatchAnswer()
                    let saved = await composer.save()
                    XCTAssertFalse(saved)
                } else {
                    try await editOffline(gmail, store, firstDraft, body: "Mine")
                    await arrange(answer, gmail)
                    store.openDraft(firstDraft)
                    composer = try XCTUnwrap(store.composer)
                    try await waits("failed read") { composer.error != nil }
                    await recover(gmail)
                }
                await gmail.discardDraft(firstDraft)
                var reviewed = await composer.review()
                XCTAssertFalse(reviewed, note)
                XCTAssertTrue(composer.isRemoved, note)
                reviewed = await composer.review()
                XCTAssertTrue(reviewed, "\(note): \(composer.error ?? "")")
                XCTAssertEqual(composer.body, "Mine", note)
                XCTAssertNotEqual(composer.draftId, firstDraft, note)
                let revision = try XCTUnwrap(composer.revision, note)
                await store.send()
                await store.send()
                let sent = await gmail.sent
                XCTAssertEqual(sent, [revision], "\(note): \(composer.error ?? "no error")")
            }
        }
    }

    /// A new sign-in over the same stored drafts, typing newer text than what was on its way.
    private func signInAgain(_ gmail: FakeGmail, _ drafts: any JarvisMailDraftKeeping) async throws -> JarvisMailComposer {
        let next = await draftStore(gmail, drafts)
        next.openDraft(firstDraft)
        let composer = try XCTUnwrap(next.composer)
        try await waits("shown") { !composer.isAwaitingDraft }
        composer.body = "Latest in new session"
        composer.persist()
        return composer
    }

    private func storedBody(_ drafts: any JarvisMailDraftKeeping, _ composer: JarvisMailComposer) -> String? {
        drafts.load(composer.key)?.body
    }

    func testAReadFromBeforeSignOutNeverOverwritesNewerTyping() async throws {
        for answer in [LateAnswer.saved, .missing, .unreadable, .unavailable] {
            let drafts = MemoryDrafts()
            let (gmail, store) = await withTwoDrafts(drafts)
            try await editOffline(gmail, store, firstDraft, body: "Unsaved previous session")
            await gmail.holdNextDraftCall()
            store.openDraft(firstDraft)
            let prior = try XCTUnwrap(store.composer)
            try await untilDraftCallWaits(gmail)
            store.reset()
            let newer = try await signInAgain(gmail, drafts)
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            await prior.settle()
            XCTAssertEqual(storedBody(drafts, newer), "Latest in new session", "\(answer)")
        }
    }

    func testAnAutosaveFromBeforeSignOutNeverOverwritesNewerTyping() async throws {
        for answer in LateAnswer.allCases {
            let drafts = MemoryDrafts()
            let (gmail, store) = await withTwoDrafts(drafts)
            let prior = try await loaded(store, firstDraft)
            prior.body = "On its way"
            await gmail.holdNextDraftCall()
            let autosave = Task { await prior.save() }
            try await untilDraftCallWaits(gmail)
            store.reset()
            let newer = try await signInAgain(gmail, drafts)
            await arrange(answer, gmail)
            await gmail.releaseDrafts()
            _ = await autosave.value
            await prior.settle()
            XCTAssertEqual(storedBody(drafts, newer), "Latest in new session", "\(answer)")
        }
    }

    func testAConflictReadFromBeforeSignOutNeverOverwritesNewerTyping() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        let prior = try await loaded(store, firstDraft)
        await gmail.editDraft(firstDraft, text: "Changed in Gmail")
        prior.body = "Old session"
        await gmail.holdNextDraftCall()
        let autosave = Task { await prior.save() }
        try await untilDraftCallWaits(gmail)
        store.reset()
        let newer = try await signInAgain(gmail, drafts)
        await gmail.releaseDrafts()
        _ = await autosave.value
        XCTAssertEqual(storedBody(drafts, newer), "Latest in new session")
    }

    func testTextTypedJustBeforeSignOutIsStillThere() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        let composer = try await loaded(store, firstDraft)
        composer.body = "Not yet autosaved"
        store.reset()
        composer.body = "Typed into a sheet on its way out"
        composer.persist()
        XCTAssertEqual(storedBody(drafts, composer), "Not yet autosaved")
        let next = await draftStore(gmail, drafts)
        next.openDraft(firstDraft)
        XCTAssertEqual(next.composer?.body, "Not yet autosaved")
    }

    func testNothingIsWrittenOrSentForAComposeFromBeforeSignOut() async throws {
        enum Work: CaseIterable { case send, removeFile, attach }
        for work in Work.allCases {
            let (gmail, store) = await withTwoDrafts()
            await gmail.attachFile(firstDraft, name: "plan.pdf")
            await gmail.allowUploads()
            let composer = try await loaded(store, firstDraft)
            let file = try XCTUnwrap(composer.attachments.first)
            let reviewed = await composer.review()
            XCTAssertTrue(reviewed)
            await gmail.holdNextDraftCall()
            let reading = Task { await composer.load() }
            try await untilDraftCallWaits(gmail)
            let working = Task {
                switch work {
                case .send: await store.send()
                case .removeFile: await composer.remove(file)
                case .attach:
                    await composer.attach(name: "a.pdf", mimeType: "application/pdf", data: Data([1]),
                                          choice: composer.attachChoice())
                }
            }
            try await Task.sleep(for: .milliseconds(20))
            store.reset()
            await gmail.releaseDrafts()
            _ = await reading.value
            await working.value
            let sent = await gmail.sent, writes = await gmail.patchAttempts
            XCTAssertEqual(sent, [], "\(work)")
            XCTAssertEqual(writes, 0, "\(work)")
        }
    }

    func testAReplyStillAttachingIsTheSameComposeFromDrafts() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let store = await draftStore(gmail, MemoryDrafts())
        await store.open(try row(store, "t1")).value
        store.reply(.reply, to: try XCTUnwrap(store.conversation?.latest))
        let composer = try XCTUnwrap(store.composer)
        composer.body = "On my way"
        let saved = await composer.save()
        XCTAssertTrue(saved)
        await gmail.holdUploads(true)
        let choice = composer.attachChoice()
        let attaching = Task {
            await composer.attach(name: "a.pdf", mimeType: "application/pdf", data: Data([1]), choice: choice)
        }
        try await waits("uploading") { composer.uploading > 0 }
        store.closeComposer()
        store.openDraft(try XCTUnwrap(composer.draftId))
        XCTAssertTrue(store.composer === composer, "one compose per Gmail draft while a file is on its way")
        await gmail.holdUploads(false)
        await attaching.value
    }

    // MARK: Sign-out over the app's draft files (#2966)

    /// The files the app keeps drafts in, in a folder of their own.
    private func draftFolder() -> (JarvisDraftStore, JarvisMailDraftFiles) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("mail-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let folder = JarvisDraftStore(directory: directory, account: "owner")
        return (folder, JarvisMailDraftFiles(store: folder))
    }

    /// The app's sign-out boundary, or a store that is only dropped or replaced while its drafts are unbound.
    private enum SignOut: CaseIterable { case boundary, unbindOnly, resetFirst }

    private func signOut(_ how: SignOut, _ store: JarvisMailStore, _ folder: JarvisDraftStore) {
        switch how {
        case .boundary: JarvisMailStore.endSessions(unbinding: folder)
        case .unbindOnly: folder.bind(account: nil)
        case .resetFirst:
            store.reset()
            folder.bind(account: nil)
        }
        folder.bind(account: "owner")
    }

    func testNothingFromAnEndedSignInReachesTheNextOne() async throws {
        for how in SignOut.allCases {
            for answer in LateAnswer.allCases {
                for isWriting in [false, true] {
                    let note = "\(how) \(answer), writing: \(isWriting)"
                    let (folder, files) = draftFolder()
                    let (gmail, store) = await withTwoDrafts(files)
                    let prior: JarvisMailComposer
                    var autosave: Task<Bool, Never>?
                    if isWriting {
                        prior = try await loaded(store, firstDraft)
                        prior.body = "From before"
                        await gmail.holdNextDraftCall()
                        autosave = Task { await prior.save() }
                    } else {
                        try await editOffline(gmail, store, firstDraft, body: "From before")
                        await gmail.holdNextDraftCall()
                        store.openDraft(firstDraft)
                        prior = try XCTUnwrap(store.composer)
                    }
                    try await untilDraftCallWaits(gmail)
                    signOut(how, store, folder)
                    let newer = try await signInAgain(gmail, files)
                    await arrange(answer, gmail)
                    await gmail.releaseDrafts()
                    _ = await autosave?.value
                    await prior.settle()
                    XCTAssertEqual(storedBody(files, newer), "Latest in new session", note)

                    await recover(gmail)
                    let writes = await gmail.patchAttempts
                    prior.body = "Typed into the old sheet"
                    _ = await prior.save()
                    let reviewed = await prior.review()
                    XCTAssertFalse(reviewed, note)
                    let after = await gmail.patchAttempts
                    XCTAssertEqual(after, writes, note)
                    XCTAssertEqual(storedBody(files, newer), "Latest in new session", note)
                }
            }
        }
    }

    func testAStoreSignOutDidNotResetSendsAndWritesNothing() async throws {
        let (folder, files) = draftFolder()
        let (gmail, store) = await withTwoDrafts(files)
        await gmail.attachFile(firstDraft, name: "plan.pdf")
        await gmail.allowUploads()
        let composer = try await loaded(store, firstDraft)
        let file = try XCTUnwrap(composer.attachments.first)
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        signOut(.unbindOnly, store, folder)
        let before = files.all().map(\.record)
        await store.send()
        await composer.remove(file)
        await composer.attach(name: "a.pdf", mimeType: "application/pdf", data: Data([1]),
                              choice: composer.attachChoice())
        composer.loseDraft()
        store.composeNew()
        let stale = try XCTUnwrap(store.composer)
        stale.to = "kim@example.com"
        stale.body = "From the old store"
        stale.persist()
        let created = await stale.save(force: true)
        XCTAssertFalse(created)
        let sent = await gmail.sent, writes = await gmail.patchAttempts
        XCTAssertEqual(sent, [])
        XCTAssertEqual(writes, 0)
        XCTAssertEqual(files.all().map(\.record), before)
    }

    func testAnEditChangedBackBeforeSignOutStaysChangedBack() async throws {
        for how in [SignOut.boundary, .resetFirst] {
            let (folder, files) = draftFolder()
            let (gmail, store) = await withTwoDrafts(files)
            let text = await gmail.draftText(firstDraft)
            let original = try XCTUnwrap(text)
            try await editOffline(gmail, store, firstDraft, body: "Withdrawn")
            await gmail.holdNextDraftCall()
            store.openDraft(firstDraft)
            let prior = try XCTUnwrap(store.composer)
            try await untilDraftCallWaits(gmail)
            prior.body = original
            signOut(how, store, folder)
            await gmail.releaseDrafts()
            await prior.settle()
            let next = await draftStore(gmail, files)
            next.openDraft(firstDraft)
            let reopened = try XCTUnwrap(next.composer)
            await reopened.load()
            _ = await reopened.save()
            XCTAssertEqual(reopened.body, original, "\(how)")
            let held = await gmail.draftText(firstDraft)
            XCTAssertEqual(held, original, "\(how)")
        }
    }

    func testANewMessageEmptiedBeforeSignOutDoesNotReturn() async throws {
        let (folder, files) = draftFolder()
        let (gmail, store) = await withTwoDrafts(files)
        store.composeNew()
        store.composer?.body = "Never mind"
        store.composer?.persist()
        store.composer?.body = ""
        signOut(.boundary, store, folder)
        let next = await draftStore(gmail, files)
        next.composeNew()
        XCTAssertEqual(next.composer?.body, "")
    }

    func testTypingSurvivesSignOutAndTheSameStoreKeepsStoringAfterwards() async throws {
        let (folder, files) = draftFolder()
        let (gmail, store) = await withTwoDrafts(files)
        let composer = try await loaded(store, firstDraft)
        composer.body = "Typed, not yet saved"
        signOut(.boundary, store, folder)
        XCTAssertNil(store.composer)
        await store.connect()
        store.openDraft(firstDraft)
        let again = try XCTUnwrap(store.composer)
        XCTAssertEqual(again.body, "Typed, not yet saved")
        await again.load()
        again.body = "After signing in again"
        again.persist()
        XCTAssertEqual(files.load(again.key)?.body, "After signing in again")
        _ = await again.save()
        try await untilGmailHas(gmail, "After signing in again", "the same store")
    }

    // MARK: Writes waiting when a sign-in ends (#2966)

    private func until(_ what: String, _ condition: @Sendable () async -> Bool) async throws {
        for _ in 0..<400 {
            if await condition() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("Timed out: \(what)")
    }

    func testAnUnconfirmedSendRetriedAcrossSignOutIsSentOnlyByANewPress() async throws {
        for how in SignOut.allCases {
            for viaRetry in [true, false] {
                let note = "\(how), retry notice: \(viaRetry)"
                let (folder, files) = draftFolder()
                let pending = MemorySends()
                let (gmail, store) = await withTwoDrafts(files, pending: pending)
                let composer = try await loaded(store, firstDraft)
                var reviewed = await composer.review()
                XCTAssertTrue(reviewed, note)
                let revision = try XCTUnwrap(composer.revision)
                await gmail.dropSend()
                await store.send()
                let offered = try XCTUnwrap(store.sendNotice, note)
                if !viaRetry {
                    let reopened = try await loaded(store, firstDraft)
                    reviewed = await reopened.review()
                    XCTAssertTrue(reviewed, note)
                }
                await gmail.holdNextLookup()
                let trying = Task {
                    if viaRetry { await store.performNoticeAction(offered) } else { await store.send() }
                }
                try await until("lookup") { await gmail.isHoldingLookup }
                signOut(how, store, folder)
                let next = await draftStore(gmail, files, pending: pending)
                await gmail.releaseLookup()
                await trying.value
                var calls = await gmail.sendCalls, sent = await gmail.sent
                XCTAssertEqual(calls, 1, "the old press posts nothing more: \(note)")
                XCTAssertEqual(sent, [], note)
                XCTAssertEqual(pending.load().count, 1, "still unconfirmed, not forgotten: \(note)")

                let again = try XCTUnwrap(next.sendNotice, note)
                guard case .sendAgain = again.action else { return XCTFail("No retry offered: \(note)") }
                await next.performNoticeAction(again)
                calls = await gmail.sendCalls
                sent = await gmail.sent
                XCTAssertEqual(calls, 2, note)
                XCTAssertEqual(sent, [revision], note)
                XCTAssertEqual(pending.load(), [], note)
            }
        }
    }

    func testASendOnItsWayAtSignOutIsFoundByTheNextSignInNotSentAgain() async throws {
        let (folder, files) = draftFolder()
        let pending = MemorySends()
        let (gmail, store) = await withTwoDrafts(files, pending: pending)
        let composer = try await loaded(store, firstDraft)
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        await gmail.holdSend()
        let sending = Task { await store.send() }
        try await until("posting") { await gmail.sendCalls == 1 }
        signOut(.boundary, store, folder)
        await gmail.releaseSend()
        await sending.value
        XCTAssertEqual(pending.load().count, 1, "the ended session settles nothing")
        let next = await draftStore(gmail, files, pending: pending)
        let calls = await gmail.sendCalls
        XCTAssertEqual(calls, 1)
        XCTAssertEqual(pending.load(), [])
        XCTAssertNotNil(next.sendNotice, "the next sign-in says how it went")
    }

    func testAnEndedSessionPostsNothingAndLeavesThePendingListAlone() async throws {
        let gmail = FakeGmail()
        let revision = String(repeating: "1", count: 64)
        let pending = MemorySends()
        let session = JarvisMailSession()
        session.end()
        let ended = JarvisMailSendCoordinator(mail: session.holding(gmail), store: pending, session: session)
        for isCancel in [false, true] {
            do {
                if isCancel {
                    _ = try await ended.cancel(sendId: JarvisMailKey.new())
                } else {
                    _ = try await ended.send(draftId: firstDraft, revision: revision)
                }
                XCTFail("An ended session acted")
            } catch {
                XCTAssertTrue(error is JarvisMailSessionEnded, "\(error)")
            }
        }
        XCTAssertEqual(pending.load(), [])

        // Ends between storing a new key and the request: nothing leaves, and the list is left as it is.
        let late = JarvisMailSession()
        let ending = EndingSends(late)
        let coordinator = JarvisMailSendCoordinator(mail: late.holding(gmail), store: ending, session: late)
        do {
            _ = try await coordinator.send(draftId: firstDraft, revision: revision)
            XCTFail("An ended session sent")
        } catch {
            XCTAssertTrue(error is JarvisMailSessionEnded, "\(error)")
        }
        XCTAssertEqual(ending.load().count, 1)
        let calls = await gmail.sendCalls
        XCTAssertEqual(calls, 0)
    }

    func testAnEndedSessionNeverTakesTheKeyTheNextOneIsUsing() async throws {
        let server = SlowSignIn()
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: try XCTUnwrap(URL(string: "https://jarvis.invalid/api"))),
            transport: server, tokenStore: server, accessTokenProvider: server)
        let mail = JarvisMailClient(client: client, accountId: FakeGmail().accountId)
        let pending = MemorySends()
        let earlier = JarvisMailSession()
        let first = JarvisMailSendCoordinator(mail: earlier.holding(mail), store: pending, session: earlier)
        await server.holdNextRead()
        let sending = Task {
            try await first.send(draftId: firstDraft, revision: String(repeating: "1", count: 64))
        }
        try await until("sign-in read") { await server.isHolding }
        let key = try XCTUnwrap(pending.load().first).key
        earlier.end()

        // Dan presses Retry in the next session; it is accepted, but no answer comes back.
        let session = JarvisMailSession()
        let next = JarvisMailSendCoordinator(mail: session.holding(mail), store: pending, session: session)
        await server.loseSends()
        let retried = try await next.retry(key: key)
        guard case .notRecorded = retried else { return XCTFail("\(retried)") }
        await server.release()
        do {
            _ = try await sending.value
            XCTFail("An ended session sent")
        } catch {
            XCTAssertTrue(error is JarvisMailSessionEnded, "\(error)")
        }
        XCTAssertEqual(pending.load().map(\.key), [key], "the next session still owns it")

        await server.record()
        let found = await next.recover()
        guard case .recorded? = found.first else { return XCTFail("The receipt is missed: \(found)") }
        XCTAssertEqual(pending.load(), [])
        let writes = await server.writes
        XCTAssertEqual(writes, 1, "delivered once")
    }

    func testNoRequestLeavesWhenTheSessionEndsWhileItsSignInIsRead() async throws {
        let server = SlowSignIn()
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: try XCTUnwrap(URL(string: "https://jarvis.invalid/api"))),
            transport: server, tokenStore: server, accessTokenProvider: server)
        let session = JarvisMailSession()
        let mail = session.holding(JarvisMailClient(client: client, accountId: FakeGmail().accountId))
        await server.holdNextRead()
        let sending = Task {
            try await mail.send(draftId: firstDraft, revision: String(repeating: "1", count: 64), key: JarvisMailKey.new())
        }
        try await until("sign-in read") { await server.isHolding }
        session.end()
        await server.release()
        do {
            _ = try await sending.value
            XCTFail("An ended session sent")
        } catch {
            XCTAssertTrue(error is JarvisMailSessionEnded, "\(error)")
        }
        let writes = await server.writes
        XCTAssertEqual(writes, 0)
    }

    func testAFileWaitingForASaveAtSignOutIsNotUploaded() async throws {
        for how in SignOut.allCases {
            let (folder, files) = draftFolder()
            let (gmail, store) = await withTwoDrafts(files)
            await gmail.allowUploads()
            let composer = try await loaded(store, firstDraft)
            composer.body = "Changed before picking the file"
            await gmail.holdNextDraftCall()
            let attaching = Task {
                await composer.attach(name: "a.pdf", mimeType: "application/pdf", data: Data([1]),
                                      choice: composer.attachChoice())
            }
            try await untilDraftCallWaits(gmail)
            signOut(how, store, folder)
            _ = await draftStore(gmail, files)
            await gmail.releaseDrafts()
            await attaching.value
            let uploads = await gmail.uploadAttempts, writes = await gmail.patchAttempts
            XCTAssertEqual(uploads, 0, "\(how)")
            XCTAssertEqual(writes, 1, "\(how): only the save already on its way")
        }
    }

    func testAChangeQueuedBehindAnotherIsDroppedAtSignOut() async throws {
        for how in SignOut.allCases {
            let (folder, files) = draftFolder()
            let gmail = FakeGmail()
            await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
            let store = await draftStore(gmail, files)
            await store.show(.folder(.inbox))
            let id = try row(store, "t2").id
            await gmail.holdNextAct()
            let first = store.perform(.star, on: [id])
            try await until("first change") { await gmail.isHoldingAct }
            let second = store.perform(.archive, on: [id])
            signOut(how, store, folder)
            await store.connect()
            await gmail.releaseAct()
            await first?.value
            await second?.value
            let actions = await gmail.actions
            XCTAssertEqual(actions, ["star t2"], "\(how)")
        }
    }

    func testAnOpenDraftThatFailedIsReadAgainOnReturn() async throws {
        let (gmail, store) = await withTwoDrafts()
        await gmail.failDrafts(true)
        store.openDraft(firstDraft)
        let composer = try XCTUnwrap(store.composer)
        try await waits("failed") { composer.error != nil }
        XCTAssertTrue(composer.isAwaitingDraft)
        XCTAssertFalse(composer.isUnreadable, "a passing failure can be tried again")
        XCTAssertEqual(composer.error, "Mail is unavailable right now.")
        await gmail.failDrafts(false)
        await store.activate()
        XCTAssertFalse(composer.isAwaitingDraft)
        XCTAssertEqual(composer.draftId, firstDraft)
        XCTAssertEqual(composer.body, "Written elsewhere d1")
    }

    func testAPhoneAppDraftOpensWithItsTextAndNothingIsWritten() async throws {
        let drafts = MemoryDrafts()
        let (gmail, store) = await withTwoDrafts(drafts)
        await gmail.editDraft(firstDraft, subject: "", text: "Line one\r\nLine two\r\n")
        await gmail.holdDrafts()
        store.openDraft(firstDraft)
        var composer = try XCTUnwrap(store.composer)
        try await untilDraftCallWaits(gmail)
        XCTAssertTrue(composer.isAwaitingDraft, "no empty editor while it is read")
        await gmail.releaseDrafts()
        try await waits("read") { !composer.isAwaitingDraft }
        XCTAssertEqual(composer.title, "Draft")
        XCTAssertEqual(composer.body, "Line one\r\nLine two\r\n")
        store.closeComposer()
        try await Task.sleep(for: .milliseconds(50))
        let again = await draftStore(gmail, drafts)
        composer = try await loaded(again, firstDraft)
        XCTAssertEqual(composer.body, "Line one\r\nLine two\r\n")
        again.closeComposer()
        try await Task.sleep(for: .milliseconds(50))
        let patches = await gmail.patches, created = await gmail.createdDrafts
        XCTAssertEqual(patches, 0)
        XCTAssertEqual(created, 0)
    }

    func testAJarvisDraftRoundTripsAfterGmailRewritesIt() async throws {
        let gmail = FakeGmail()
        await gmail.rewriteDrafts()
        let drafts = MemoryDrafts()
        let store = await draftStore(gmail, drafts)
        store.composeNew(JarvisMailLink(to: ["a@example.com"], body: "Hi\nSee you"))
        var composer = try XCTUnwrap(store.composer)
        let saved = await composer.save()
        XCTAssertTrue(saved)
        let id = try XCTUnwrap(composer.draftId)
        store.closeComposer()
        try await Task.sleep(for: .milliseconds(50))

        var again = await draftStore(gmail, drafts)
        composer = try await loaded(again, id)
        XCTAssertEqual(composer.body, "Hi\r\nSee you\r\n")
        composer.body += "At five"
        await gmail.setOffline(true)
        again.closeComposer()
        try await waits("kept") { again.notice?.text == "Draft kept on this iPhone" }
        await gmail.setOffline(false)
        // Another app saves it with other line endings: the same words, so not a change.
        await gmail.editDraft(id, text: "Hi\nSee you")
        again = await draftStore(gmail, drafts)
        again.openDraft(id)
        composer = try XCTUnwrap(again.composer)
        await composer.load()
        XCTAssertNil(composer.error)
        let written = await composer.save()
        XCTAssertTrue(written)
        let text = await gmail.draftText(id)
        XCTAssertEqual(text, "Hi\r\nSee you\r\nAt five\r\n")
        let created = await gmail.createdDrafts
        XCTAssertEqual(created, 1)
    }

    func testOpeningFromDraftsShowsTextTypedInItsReply() async throws {
        for restarts in [false, true] {
            let gmail = FakeGmail()
            await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
            let drafts = MemoryDrafts()
            var store = await draftStore(gmail, drafts)
            await store.open(try row(store, "t1")).value
            store.reply(.reply, to: try XCTUnwrap(store.conversation?.latest))
            var composer = try XCTUnwrap(store.composer)
            composer.body = "First"
            let created = await composer.save()
            XCTAssertTrue(created)
            let id = try XCTUnwrap(composer.draftId)
            composer.body = "First, then more"
            await gmail.setOffline(true)
            store.closeComposer()
            try await waits("kept") { store.notice?.text == "Draft kept on this iPhone" }
            await gmail.setOffline(false)

            if restarts { store = await draftStore(gmail, drafts) }
            store.openDraft(id)
            composer = try XCTUnwrap(store.composer)
            XCTAssertEqual(composer.body, "First, then more", "restarts \(restarts)")
            await composer.load()
            XCTAssertEqual(composer.body, "First, then more")
        }
    }

    func testADraftDiscardedInAnotherAppLeavesTheInboxRowAndStaysGone() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        await gmail.addDraft(firstDraft, thread: "t1", message: "d1")
        let written = SavedInbox()
        let store = unconnected(gmail, snapshots: written)
        await store.connect()
        await gmail.freezeSavedCopy()
        await store.activate()
        XCTAssertTrue(try row(store, "t1").isDraft, "Gmail still has it")
        let before = await written.load()

        await gmail.discardDraft(firstDraft)
        await store.activate()
        XCTAssertFalse(try row(store, "t1").isDraft)
        await store.sync()
        XCTAssertFalse(try row(store, "t1").isDraft, "the saved copy does not bring it back")
        await store.setFilter(.unread)
        await store.setFilter(.all)
        XCTAssertFalse(try row(store, "t1").isDraft)

        // After a restart, from an Inbox saved on the iPhone before the discard.
        let cache = SavedInbox()
        await cache.save(try XCTUnwrap(before))
        let again = unconnected(gmail, snapshots: cache)
        await again.activate()
        XCTAssertFalse(try row(again, "t1").isDraft)
        await again.sync()
        XCTAssertFalse(try row(again, "t1").isDraft)
    }

    private func connected(_ gmail: FakeGmail, pending: MemorySends = MemorySends(),
                           followed: MemoryFollowed = MemoryFollowed()) async -> JarvisMailStore {
        let backend = JarvisMailBackend(status: { try await gmail.status() },
                                        adapter: { $0 == gmail.accountId ? gmail : FakeGmail(accountId: $0) },
                                        pendingSends: pending, followedSends: followed)
        let store = JarvisMailStore(backend: backend, sleep: { _ in throw CancellationError() })
        await store.connect()
        return store
    }

    private func reviewedDraft(_ store: JarvisMailStore) async throws {
        store.composeNew(JarvisMailLink(to: ["a@example.com"], body: "Hi"))
        let composer = try XCTUnwrap(store.composer)
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
    }

    private func row(_ store: JarvisMailStore, _ id: String) throws -> JarvisMailRow {
        try XCTUnwrap(store.rows.first { $0.threadId == id })
    }

    private func unconnected(_ gmail: FakeGmail, clock: Clock = Clock(),
                             snapshots: SavedInbox? = nil) -> JarvisMailStore {
        let backend = JarvisMailBackend(status: { try await gmail.status() },
                                        adapter: { $0 == gmail.accountId ? gmail : FakeGmail(accountId: $0) },
                                        pendingSends: MemorySends(), followedSends: MemoryFollowed())
        return JarvisMailStore(backend: backend, snapshots: snapshots, now: { clock.now },
                               sleep: { _ in throw CancellationError() })
    }

    private func shown(_ store: JarvisMailStore) -> [String] { store.visibleRows.map(\.threadId) }

    /// Waits until that many list reads have been asked for, so a held reply is really on its way.
    private func listsAsked(_ gmail: FakeGmail, _ count: Int) async throws {
        for _ in 0..<400 {
            if await gmail.listReads.count >= count { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("the list was not asked for")
    }

    func testThePrefetchReadsOnceWithoutTouchingMailAndSwitchingOrReturningAsksNothing() async throws {
        let gmail = FakeGmail()
        await gmail.add("t0", [Message(id: "m0", labels: ["INBOX"])])
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        await gmail.setLayout("<img data-jarvis-src=\"https://images.example.test/a.png\">", of: "m1")
        let clock = Clock()
        let store = unconnected(gmail, clock: clock)

        async let prefetch: Void = store.prepareForDisplay()
        async let opening: Void = store.activate()
        _ = await (prefetch, opening)
        let status = await gmail.statusReads
        let labels = await gmail.labelReads
        var lists = await gmail.listReads
        XCTAssertEqual(status, 1)
        XCTAssertEqual(labels, 1)
        XCTAssertEqual(lists.sorted(), ["inbox:all", "inbox:unread"])
        XCTAssertEqual(store.headerInfo, "1 unread")

        for _ in 0..<2 {
            await store.setFilter(.unread)
            XCTAssertEqual(shown(store), ["t1"])
            await store.setFilter(.all)
            XCTAssertEqual(shown(store), ["t0", "t1"])
        }
        await store.setFilter(.unread)
        store.beginSearch()
        XCTAssertEqual(shown(store), ["t0", "t1"], "search starts on the whole held list")
        await store.endSearch()
        await store.activate()
        lists = await gmail.listReads
        XCTAssertEqual(lists.count, 2, "held lists are shown without being read again")

        clock.advance(JarvisMailStore.freshSeconds + 1)
        await gmail.holdList("inbox:all")
        let returning = Task { await store.activate() }
        try await listsAsked(gmail, 3)
        XCTAssertEqual(shown(store), ["t0", "t1"], "old rows stay up while they are read again")
        XCTAssertFalse(store.isLoading)
        await gmail.releaseList("inbox:all")
        await returning.value

        let actions = await gmail.actions
        let layouts = await gmail.layoutReads
        let sent = await gmail.sent
        XCTAssertEqual(actions, [])
        XCTAssertEqual(layouts, [])
        XCTAssertEqual(sent, [])
    }

    func testALateReplyLandsInItsOwnListAndAnUnansweredOneIsNeverCalledEmpty() async throws {
        let gmail = FakeGmail()
        await gmail.add("t0", [Message(id: "m0", labels: ["INBOX"])])
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        await gmail.paginate(1)
        let store = await connected(gmail)
        XCTAssertEqual(shown(store), ["t0"], "the first page holds nothing unread")

        await gmail.holdList("inbox:unread")
        let unread = Task { await store.setFilter(.unread) }
        try await listsAsked(gmail, 2)
        XCTAssertTrue(store.isLoading, "not 'Nothing unread' from a partial All")
        await store.setFilter(.all)
        await gmail.releaseList("inbox:unread")
        await unread.value
        XCTAssertEqual(shown(store), ["t0"])
        await store.setFilter(.unread)
        XCTAssertEqual(shown(store), ["t1"])
        let lists = await gmail.listReads
        XCTAssertEqual(lists, ["inbox:all", "inbox:unread"])

        // Dan empties a list with more behind it: the rest is read, not called empty.
        await store.setFilter(.all)
        await store.perform(.archive, on: ["t0"])?.value
        XCTAssertEqual(shown(store), ["t1"])
    }

    func testDansChangesReachHeldListsAtOnceAndASlowerReadNeverUndoesThem() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"], at: "2026-12-28T11:00:00Z")])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"], at: "2026-12-28T10:00:00Z")])
        let store = unconnected(gmail)
        await store.prepareForDisplay()
        await store.activate()

        /// What a filter shows the moment it is tapped, before anything is read for it.
        func tapped(_ filter: JarvisMailStore.Filter) async throws -> [String] {
            let key = filter == .unread ? "inbox:unread" : "inbox:all"
            await gmail.holdList(key)
            let task = Task { await store.setFilter(filter) }
            try await Task.sleep(for: .milliseconds(30))
            let rows = shown(store)
            await gmail.releaseList(key)
            await task.value
            return rows
        }

        await store.perform(.archive, on: ["t1"])?.value
        var unread = try await tapped(.unread)
        XCTAssertEqual(unread, [])
        XCTAssertFalse(store.isLoading, "truly empty, not loading")
        var all = try await tapped(.all)
        XCTAssertEqual(all, ["t2"])

        guard case .undo(let undo)? = store.notice?.action else { return XCTFail("no Undo") }
        await store.undo(undo)?.value
        XCTAssertEqual(shown(store), ["t1", "t2"])
        unread = try await tapped(.unread)
        XCTAssertEqual(unread, ["t1"])
        all = try await tapped(.all)
        XCTAssertEqual(all, ["t1", "t2"])

        await store.perform(.unread, on: ["t2"])?.value
        unread = try await tapped(.unread)
        XCTAssertEqual(unread, ["t1", "t2"])
        await store.perform(.read, on: ["t2"])?.value
        _ = try await tapped(.all)

        // A read of Unread asked before Dan archives answers afterwards.
        store.markListsStale()
        await gmail.clearListReads()
        await gmail.holdList("inbox:unread")
        let slow = Task { await store.setFilter(.unread) }
        try await listsAsked(gmail, 1)
        await store.setFilter(.all)
        await store.perform(.archive, on: ["t1"])?.value
        await gmail.releaseList("inbox:unread")
        await slow.value
        XCTAssertEqual(shown(store), ["t2"])
        unread = try await tapped(.unread)
        XCTAssertEqual(unread, [])
    }

    func testMailChangedElsewhereShowsInTheOtherListAfterASync() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = unconnected(gmail)
        await store.prepareForDisplay()

        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX", "UNREAD"])])
        await store.sync()
        XCTAssertEqual(store.headerInfo, "2 unread")
        await store.setFilter(.unread)
        XCTAssertEqual(shown(store), ["t1", "t2"])
    }

    func testOfflineShowsWhatIsHeldAndSignOutDropsAPrefetchOnItsWay() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let store = await connected(gmail)

        await gmail.setOffline(true)
        await store.setFilter(.unread)
        XCTAssertEqual(store.phase, .failed("offline"), "never read, so not 'Nothing unread'")
        await store.setFilter(.all)
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(shown(store), ["t1"])
        await gmail.setOffline(false)
        await store.setOnline(true)
        await store.setFilter(.unread)
        XCTAssertFalse(store.isLoading)
        XCTAssertEqual(shown(store), [])

        store.reset()
        await gmail.clearListReads()
        await gmail.holdList("inbox:all")
        let prefetch = Task { await store.prepareForDisplay() }
        try await listsAsked(gmail, 1)
        store.reset()
        await gmail.releaseList("inbox:all")
        await prefetch.value
        XCTAssertEqual(store.phase, .idle)
        XCTAssertEqual(store.rows, [])
        XCTAssertEqual(store.unreadCounts, [:])
        let lists = await gmail.listReads
        XCTAssertEqual(lists, ["inbox:all"], "nothing more is read for the signed-out account")
    }

    func testASavedInboxStillShowsAfterAnOfflineStartAndThroughTheFilters() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let written = SavedInbox()
        await unconnected(gmail, snapshots: written).prepareForDisplay()
        let inbox = await written.load()
        let saved = try XCTUnwrap(inbox)
        XCTAssertEqual(saved.rows.map(\.threadId), ["t1"])

        await gmail.setOffline(true)
        // The phone's cache is not bound yet when the prefetch runs.
        let cache = SavedInbox()
        let store = unconnected(gmail, snapshots: cache)
        await store.prepareForDisplay()
        await cache.save(saved)
        await store.activate()
        XCTAssertEqual(shown(store), ["t1"])
        await store.setFilter(.unread)
        await store.setFilter(.all)
        XCTAssertEqual(store.phase, .ready)
        XCTAssertEqual(shown(store), ["t1"])
    }

    /// Chat writes to Gmail itself, so the service's saved copy still holds what was there before.
    func testAChangeMadeInChatIsReadFromGmailOnReturnWithoutALoaderOrTheOldCount() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX", "UNREAD"])])
        let clock = Clock()
        let store = unconnected(gmail, clock: clock)
        await store.prepareForDisplay()
        await store.activate()
        await gmail.freezeSavedCopy()
        await gmail.change("t1", remove: ["UNREAD"])
        await gmail.clearListReads()
        let counted = await gmail.labelReads

        store.invalidateLists()
        XCTAssertEqual(shown(store), ["t1", "t2"])
        XCTAssertFalse(store.isLoading)
        XCTAssertNil(store.headerInfo, "the count from before the change is not shown")
        var lists = await gmail.listReads
        XCTAssertEqual(lists, [], "invalidating asks nothing")

        await gmail.holdList("inbox:all")
        let returning = Task { await store.activate() }
        try await listsAsked(gmail, 1)
        XCTAssertEqual(shown(store), ["t1", "t2"])
        XCTAssertFalse(store.isLoading)
        await gmail.releaseList("inbox:all")
        await returning.value
        lists = await gmail.listReads
        XCTAssertEqual(lists, ["inbox:all gmail", "inbox:unread gmail"])
        let recounted = await gmail.labelReads
        XCTAssertEqual(recounted, counted + 1)
        XCTAssertEqual(store.headerInfo, "1 unread")
        XCTAssertFalse(try row(store, "t1").isUnread)
        await store.setFilter(.unread)
        XCTAssertEqual(shown(store), ["t2"])

        // Once the saved copy has had time to catch up, it is read first again.
        clock.advance(JarvisMailStore.freshSeconds + 1)
        await gmail.clearListReads()
        await store.activate()
        lists = await gmail.listReads
        XCTAssertEqual(lists, ["inbox:unread"])

        store.reset()
        await gmail.clearListReads()
        store.invalidateLists()
        lists = await gmail.listReads
        XCTAssertEqual(lists, [])
        XCTAssertEqual(store.rows, [])
    }

    func testAnAnswerAskedBeforeAChangeElsewhereNeverReplacesOrPrecedesTheNewOne() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        let store = await connected(gmail)

        // The old list and counts answer after the return has read anew.
        await gmail.clearListReads()
        let asked = await gmail.labelReads
        await gmail.holdNextList()
        await gmail.holdNextLabels()
        let list = Task { await store.reload() }
        let counts = Task { await store.loadLabels() }
        try await listsAsked(gmail, 1)
        try await labelsAsked(gmail, asked + 1)
        await gmail.change("t1", remove: ["UNREAD"])
        store.invalidateLists()
        await store.activate()
        await gmail.releaseNextList()
        await gmail.releaseLabels()
        _ = await list.value
        await counts.value
        XCTAssertFalse(try row(store, "t1").isUnread)
        XCTAssertEqual(store.unreadCounts["INBOX"], 0)

        // The old answer comes first: it is asked again, never shown.
        await gmail.clearListReads()
        await gmail.holdNextList()
        let early = Task { await store.reload() }
        try await listsAsked(gmail, 1)
        await gmail.change("t1", remove: ["INBOX"])
        store.invalidateLists()
        await gmail.releaseNextList()
        _ = await early.value
        XCTAssertEqual(shown(store), ["t2"])
        let lists = await gmail.listReads
        XCTAssertEqual(lists.count, 2)

        // An unconfirmed change whose check was overtaken is not put back.
        await gmail.clearListReads()
        await gmail.makeNextUncertain()
        await gmail.holdNextList()
        let change = store.perform(.archive, on: ["t2"])
        try await listsAsked(gmail, 1)
        store.invalidateLists()
        await store.activate()
        await gmail.releaseNextList()
        await change?.value
        XCTAssertEqual(store.rows, [])
        XCTAssertEqual(store.unreadCounts["INBOX"], 0)
    }

    func testEachListKeepsItsOwnPlace() async throws {
        let gmail = FakeGmail()
        for id in ["t1", "t2", "t3"] { await gmail.add(id, [Message(id: "m" + id, labels: ["INBOX", "UNREAD"])]) }
        let store = await connected(gmail)
        store.listPosition = "t2"
        await store.setFilter(.unread)
        XCTAssertNil(store.listPosition)
        store.listPosition = "t3"
        await store.setFilter(.all)
        XCTAssertEqual(store.listPosition, "t2")
        store.listPosition = "t1"
        XCTAssertNil(store.listPosition, "at the top stays at the top when new mail arrives above")
    }

    func testOnlyDansOpenMarksReadOnceAndAManualUnreadSticks() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await store.reload()
        await store.refresh()
        var actions = await gmail.actions
        XCTAssertEqual(actions, [], "loading, reload and refresh never mark read")

        await store.open(try row(store, "t1")).value
        XCTAssertFalse(try row(store, "t1").isUnread)
        await store.perform(.unread, on: ["t1"])?.value
        await store.retryOpen()?.value
        actions = await gmail.actions
        XCTAssertEqual(actions, ["read t1", "unread t1"])
        XCTAssertTrue(try row(store, "t1").isUnread)
    }

    func testOpeningARowShownReadLeavesAMessageUnreadInAnotherFolder() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "spam", labels: ["SPAM", "UNREAD"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX", "UNREAD"]), Message(id: "filed", labels: ["UNREAD"]),
                               Message(id: "binned", labels: ["TRASH"])])
        await gmail.add("t3", [Message(id: "m3", labels: ["INBOX"])])
        let store = await connected(gmail)
        XCTAssertFalse(try row(store, "t1").isUnread)
        await store.open(try row(store, "t1")).value
        var actions = await gmail.actions
        XCTAssertEqual(actions, [])
        var spam = await gmail.messageLabels("spam")
        XCTAssertTrue(spam.contains("UNREAD"))
        let reads = await gmail.labelReads
        XCTAssertEqual(reads, 1, "nothing changed, nothing counted again")

        // A conversation unread here is read whole, as before, and stays in the Inbox beside its binned message.
        await store.open(try row(store, "t2")).value
        let filed = await gmail.messageLabels("filed")
        XCTAssertFalse(filed.contains("UNREAD"))
        XCTAssertFalse(try row(store, "t2").isUnread)

        // New mail in the folder that the row does not show yet is read by the open too.
        await gmail.deliver("t3", Message(id: "new", labels: ["INBOX", "UNREAD"]))
        await store.open(try row(store, "t3")).value
        actions = await gmail.actions
        XCTAssertEqual(actions, ["read t2", "read t3"])

        // Opened from the folder that holds it, the message is read.
        await store.show(.folder(.spam))
        await store.open(try row(store, "t1")).value
        spam = await gmail.messageLabels("spam")
        XCTAssertFalse(spam.contains("UNREAD"))
    }

    func testASavedCopyBehindOrAnAccountSwitchNeverClearsAMessageUnreadElsewhere() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"]),
                               Message(id: "spam", labels: ["SPAM", "UNREAD"])])
        let store = await connected(gmail)
        await gmail.freezeSavedCopy()
        await gmail.readElsewhere("m1")
        await store.open(try row(store, "t1")).value
        var spam = await gmail.messageLabels("spam")
        XCTAssertTrue(spam.contains("UNREAD"), "the fresh read shows nothing unread in the Inbox")

        store.closeConversation()
        await gmail.holdDetail()
        let opening = store.open(try row(store, "t1"))
        try await Task.sleep(for: .milliseconds(30))
        await gmail.switchAccount()
        await store.connect()
        await gmail.releaseDetail()
        await opening.value
        spam = await gmail.messageLabels("spam")
        XCTAssertTrue(spam.contains("UNREAD"))
    }

    func testArchiveAndWaitingReadOnlyTheirOwnUnreadMailAndKeepMixedRows() async throws {
        let gmail = FakeGmail()
        await gmail.add("a1", [Message(id: "filed", labels: []), Message(id: "reply", labels: ["SENT", "UNREAD"]),
                               Message(id: "unsent", labels: ["DRAFT", "UNREAD"])])
        await gmail.add("a2", [Message(id: "old", labels: ["UNREAD"]), Message(id: "back", labels: ["INBOX"])])
        await gmail.add("w1", [Message(id: "asked", labels: ["SENT"]), Message(id: "answer", labels: ["UNREAD"]),
                               Message(id: "junk", labels: ["TRASH"])])
        let store = await connected(gmail)
        await store.show(.folder(.archive))
        XCTAssertFalse(try row(store, "a1").isUnread)
        await store.open(try row(store, "a1")).value
        await store.retryOpen()?.value
        var actions = await gmail.actions
        XCTAssertEqual(actions, [], "unread sent and draft mail are not the Archive's")

        await store.open(try row(store, "a2")).value
        actions = await gmail.actions
        XCTAssertEqual(actions, ["read a2"])
        XCTAssertFalse(try row(store, "a2").isUnread, "the Inbox message beside it keeps the row")

        // An older list neither brings the dot back nor drops the row.
        await store.perform(.unread, on: ["a2"])?.value
        await gmail.freezeSavedCopy()
        await store.perform(.read, on: ["a2"])?.value
        await store.reload()
        XCTAssertFalse(try row(store, "a2").isUnread)

        await store.show(.folder(.waiting))
        await store.open(try row(store, "w1")).value
        actions = await gmail.actions
        XCTAssertEqual(actions.last, "read w1")
        XCTAssertFalse(try row(store, "w1").isUnread, "a binned message beside it keeps the row")
    }

    func testAnOfflineOrFailedOpenLeavesItUnreadWithoutReplaying() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await gmail.setOffline(true)
        await store.open(try row(store, "t1")).value
        XCTAssertTrue(try row(store, "t1").isUnread)
        XCTAssertTrue(store.isOffline)
        store.closeConversation()
        await gmail.setOffline(false)
        await store.setOnline(true)
        let actions = await gmail.actions
        XCTAssertEqual(actions, [])
        XCTAssertTrue(try row(store, "t1").isUnread)
    }

    func testArchiveRightAfterReadReadsAFreshRevisionAndOffersNoUnsafeUndo() async throws {
        let gmail = FakeGmail()
        // Read is not reversible here (one message already read), so its answer carries no revision.
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "m2", labels: ["INBOX", "UNREAD"]),
                               Message(id: "m3", labels: ["SENT"])])
        let store = await connected(gmail)
        _ = store.perform(.read, on: ["t1"])
        await store.perform(.archive, on: ["t1"])?.value
        let labels = await gmail.labels(of: "t1")
        XCTAssertFalse(labels.contains("INBOX"))
        XCTAssertFalse(labels.contains("UNREAD"))
        XCTAssertEqual(store.notice?.text, "Archived")
        XCTAssertNil(store.notice?.action, "a partly reversible archive offers no Undo")
        XCTAssertTrue(store.rows.isEmpty)
    }

    func testMailThatArrivedSinceTheLastChangeIsNeverActedOn() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "m2", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await store.perform(.read, on: ["t1"])?.value
        await gmail.deliver("t1", Message(id: "m3", labels: ["INBOX", "UNREAD"]))
        await store.perform(.archive, on: ["t1"])?.value
        let labels = await gmail.labels(of: "t1")
        XCTAssertTrue(labels.contains("INBOX"))
        XCTAssertEqual(store.notice?.text, "New mail arrived in this conversation, so nothing was changed.")
        XCTAssertEqual(try row(store, "t1").count, 3)
    }

    func testUndoUsesTheReturnedRevisionAndNeverOverwritesALaterChange() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        let store = await connected(gmail)

        await store.perform(.archive, on: ["t1"])?.value
        guard case .undo(let first)? = store.notice?.action else { return XCTFail("no Undo") }
        await store.undo(first)?.value
        var labels = await gmail.labels(of: "t1")
        XCTAssertTrue(labels.contains("INBOX"))

        await store.perform(.trash, on: ["t2"])?.value
        guard case .undo(let second)? = store.notice?.action else { return XCTFail("no Undo") }
        await gmail.change("t2", add: ["STARRED"])
        await store.undo(second)?.value
        labels = await gmail.labels(of: "t2")
        XCTAssertTrue(labels.contains("TRASH"), "a later change is left alone")
        XCTAssertEqual(store.notice?.text, "Could not undo. It changed since, so it was left as it is.")
    }

    func testABatchWithAnUnsafeMemberOffersNoUndoForPartOfIt() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"]), Message(id: "m3", labels: ["SENT"])])
        let store = await connected(gmail)
        await store.perform(.archive, on: ["t1", "t2"])?.value
        XCTAssertEqual(store.notice?.text, "2 conversations. Archived")
        XCTAssertNil(store.notice?.action)
    }

    func testAnUncertainChangeIsCalledUnconfirmedReadAgainAndNeverRepeated() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        let store = await connected(gmail)
        await gmail.makeNextUncertain()
        await store.perform(.archive, on: ["t1"])?.value
        XCTAssertEqual(store.notice?.text, "Jarvis could not confirm that change. Check the conversation.")
        XCTAssertNil(store.notice?.action)
        XCTAssertEqual(store.rows.map(\.threadId), ["t2"], "Gmail shows it did happen")

        await gmail.makeNextUncertain()
        await store.perform(.trash, on: ["t2"])?.value
        let actions = await gmail.actions
        XCTAssertEqual(actions, ["archive t1", "trash t2"])
    }

    func testADraftInAConversationIsStillArchivedMessageByMessage() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "d1", labels: ["DRAFT"])])
        let store = await connected(gmail)
        await store.perform(.archive, on: ["t1"])?.value
        let actions = await gmail.actions
        XCTAssertEqual(actions, ["archive t1", "archive t1/m1"])
        XCTAssertEqual(store.notice?.text, "Archived")
    }

    func testTheUnreadViewKeepsAnOpenedRowUntilTheFilterChanges() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await store.setFilter(.unread)
        await store.open(try row(store, "t1")).value
        store.closeConversation()
        await store.reload()
        XCTAssertEqual(store.visibleRows.map(\.threadId), ["t1"])
        await store.setFilter(.all)
        await store.setFilter(.unread)
        XCTAssertEqual(store.visibleRows, [])
    }

    func testABehindSavedCopyDoesNotBringBackAnArchivedRow() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        let store = await connected(gmail)
        await gmail.freezeSavedCopy()
        await store.perform(.archive, on: ["t1"])?.value
        await store.reload()
        XCTAssertEqual(store.rows, [])
    }

    func testSummarizeCarriesTheRevisionAfterReadingAndIsDroppedWhenDanMovesOn() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        let store = await connected(gmail)
        await store.open(try row(store, "t1")).value
        let shown = try XCTUnwrap(store.conversation?.latest)
        let request = await store.chatRequest(summarizing: shown)
        XCTAssertEqual(request?.words, "Summarize this message.")
        XCTAssertEqual(request?.selection, JarvisMailSelection(accountId: "acct", threadId: "t1", messageId: "m1",
                                                              revision: "m1-2"))
        await store.open(try row(store, "t2")).value
        let stale = await store.chatRequest(summarizing: shown)
        XCTAssertNil(stale)
    }

    func testTwoSummarizeQuestionsAreNamedApartFromWhatMailShows() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2a", labels: ["INBOX"], from: "noor@example.com"),
                               Message(id: "m2", labels: ["INBOX"])])
        let store = await connected(gmail)
        func selection(_ thread: String, _ message: String, account: String = "acct") -> JarvisMailSelection {
            JarvisMailSelection(accountId: account, threadId: thread, messageId: message, revision: "r")
        }
        let first = try XCTUnwrap(store.shownName(of: selection("t1", "m1")))
        let second = try XCTUnwrap(store.shownName(of: selection("t2", "m2")))
        XCTAssertTrue(first.hasPrefix("Maja · Subject t1 · "), first)
        XCTAssertTrue(second.hasPrefix("Maja · Subject t2 · "), second)
        // Only the row's newest message is described by the row; an older one is not given its sender or time.
        XCTAssertEqual(store.shownName(of: selection("t2", "m2a")), "Subject t2")
        for name in [first, second] { XCTAssertFalse(name.contains("m1") || name.contains("acct"), name) }
        XCTAssertNil(store.shownName(of: selection("t1", "m1", account: "other")))
        XCTAssertNil(store.shownName(of: selection("t9", "m9")))
        store.reset()
        XCTAssertNil(store.shownName(of: selection("t1", "m1")))
    }

    func testSummarizeTappedWhileAReopenedConversationLoadsWaitsForItsReadMark() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await store.open(try row(store, "t1")).value
        await store.perform(.unread, on: ["t1"])?.value
        store.closeConversation()
        await gmail.holdDetail()
        let opening = store.open(try row(store, "t1"))
        let cached = try XCTUnwrap(store.conversation?.latest)
        let asked = Task { await store.chatRequest(summarizing: cached) }
        try await Task.sleep(for: .milliseconds(100))
        await gmail.releaseDetail()
        await opening.value
        let request = await asked.value
        let current = try await gmail.detail(threadId: "t1", messageId: "m1").messages.first?.revision
        XCTAssertEqual(request?.selection.revision, current, "the revision the server holds after marking read")
        XCTAssertFalse(store.conversation?.row.isUnread ?? true)
    }

    func testAReplyKeepsTypedTextAndSendsOnlyTheReviewedRevisionWithAWorkingCancel() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        await store.open(try row(store, "t1")).value
        store.reply(.reply, to: try XCTUnwrap(store.conversation?.latest))
        let composer = try XCTUnwrap(store.composer)
        XCTAssertNil(composer.draftId, "nothing is created until Dan writes")
        // Reading changed the message revision; the suggestion reads it again.
        await composer.suggest()
        XCTAssertEqual(composer.body, "Yes, Friday works.")
        composer.body = "My own words"
        await composer.suggest()
        XCTAssertEqual(composer.body, "My own words")
        XCTAssertEqual(composer.suggestion, "Yes, Friday works.")
        let reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        XCTAssertEqual(JarvisMailFormat.addresses(composer.to)?.map(\.email), ["maja@example.com"])

        await store.send()
        XCTAssertNil(store.composer)
        guard case .cancelSend(let sendId)? = store.sendNotice?.action else { return XCTFail("no cancel") }
        await store.cancelSend(sendId)
        XCTAssertEqual(store.sendNotice?.text, "Send cancelled")
        XCTAssertEqual(store.composer?.body, "My own words")
        let sent = await gmail.sent
        XCTAssertEqual(sent.count, 1)
    }

    func testAChangeAfterReviewSendsNothingAndALostAnswerNeverSendsTwice() async throws {
        let gmail = FakeGmail()
        let store = await connected(gmail)
        store.composeNew(JarvisMailLink(to: ["a@example.com"], body: "Hi"))
        let composer = try XCTUnwrap(store.composer)
        var reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        composer.body = "Changed"
        await store.send()
        var sent = await gmail.sent
        XCTAssertEqual(sent, [])
        XCTAssertNotNil(composer.error)

        reviewed = await composer.review()
        XCTAssertTrue(reviewed)
        await gmail.loseSendAnswer()
        await store.send()
        await store.recoverSends()
        sent = await gmail.sent
        XCTAssertEqual(sent.count, 1)
    }

    func testASendThatFailsWhileTheAppIsClosedIsReportedOnceAndNeverResent() async throws {
        let gmail = FakeGmail()
        let pending = MemorySends(), followed = MemoryFollowed()
        let before = await connected(gmail, pending: pending, followed: followed)
        try await reviewedDraft(before)
        await before.send()
        await gmail.failSends()

        let after = await connected(gmail, pending: pending, followed: followed)
        XCTAssertEqual(after.sendNotice?.text, "Not sent. Your draft is saved.")
        XCTAssertNil(after.sendNotice?.action)
        XCTAssertEqual(followed.load(), [:])
        let sent = await gmail.sent
        XCTAssertEqual(sent.count, 1)
    }

    func testAnUnrecordedSendIsNotCalledUnsentAndALateRetryNeverReachesAnotherAccount() async throws {
        let gmail = FakeGmail()
        let store = await connected(gmail)
        try await reviewedDraft(store)
        await gmail.dropSend()
        await store.send()
        let notice = try XCTUnwrap(store.sendNotice)
        XCTAssertEqual(notice.text, "No send confirmation yet. Your draft is saved.")
        var sent = await gmail.sent
        XCTAssertEqual(sent, [])

        await gmail.holdSend()
        let retry = Task { await store.performNoticeAction(notice) }
        try await Task.sleep(for: .milliseconds(30))
        await gmail.switchAccount()
        await store.connect()
        await gmail.releaseSend()
        await retry.value
        sent = await gmail.sent
        XCTAssertEqual(sent.count, 1, "the retry went out once, with its key")
        XCTAssertNil(store.sendNotice, "its result is not shown on the other account")
        XCTAssertEqual(store.accountId, "other")
    }

    /// A layout is what carries pictures, so who gets one decides whose pictures are fetched.
    func testOnlyTheExpandedMessageGetsALayoutAndItsCollapsedSiblingNone() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "m2", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m3", labels: ["INBOX"])])
        for id in ["m1", "m3"] {
            await gmail.setLayout(#"<img data-jarvis-src="https://images.example.test/\#(id).png">"#, of: id)
        }
        await gmail.setLayout(jarvisMailReceiptFixture, of: "m2")
        let store = await connected(gmail)
        await store.reload()
        await store.search("Subject")
        await store.endSearch()
        var reads = await gmail.layoutReads
        XCTAssertEqual(reads, [], "lists and search never ask")

        await store.open(try row(store, "t1")).value
        let older = try XCTUnwrap(store.conversation?.messages.first)
        let latest = try XCTUnwrap(store.conversation?.latest)
        XCTAssertNil(store.requestPresentation(of: older), "a collapsed message never asks")
        await store.requestPresentation(of: latest)?.value
        XCTAssertNil(store.requestPresentation(of: latest), "asked once")
        let page = JarvisMailDocument.page(try XCTUnwrap(store.presentations["m2"]?.html))
        XCTAssertEqual(page.components(separatedBy: #" src="https://images.example.test/"#).count, 4,
                       "opening is enough: the three pictures are live")
        XCTAssertNil(store.presentations["m1"])
        XCTAssertNil(store.presentations["m3"])

        store.toggleExpanded("m1")
        await gmail.holdLayout()
        let collapsing = try XCTUnwrap(store.requestPresentation(of: older))
        store.toggleExpanded("m1")
        await gmail.releaseLayout()
        await collapsing.value
        XCTAssertNil(store.requestPresentation(of: older), "collapsed before the answer: still quiet")
        store.closeConversation()
        XCTAssertNil(store.requestPresentation(of: latest), "nothing open, nothing asked")
        await store.open(try row(store, "t1")).value
        XCTAssertNil(store.requestPresentation(of: latest), "reopened from memory")
        XCTAssertNotNil(store.presentations["m2"]?.html)
        XCTAssertEqual(store.conversation?.expanded, ["m2"], "the sibling is collapsed again")
        reads = await gmail.layoutReads
        XCTAssertEqual(reads, ["m2", "m1"])

        await gmail.add("t3", [Message(id: "m4", labels: ["INBOX"], isPending: true)])
        await store.reload()
        await store.open(try row(store, "t3")).value
        let pending = try XCTUnwrap(store.conversation?.latest)
        await store.requestPresentation(of: pending)?.value
        XCTAssertNil(store.presentations["m4"], "a body still being read is asked about at the next opening")
        await store.open(try row(store, "t3")).value
        XCTAssertNotNil(store.requestPresentation(of: pending))
    }

    /// Loading lasts only until the layout, or that there is none, is known; the text is never shown first.
    func testAMessageLoadsUntilItsLayoutIsKnownAndKeepsItForTheNextOpening() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"]), Message(id: "d1", labels: ["DRAFT"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        await gmail.setLayout("<p>Hello</p>", of: "m1")
        let store = await connected(gmail)
        await store.open(try row(store, "t1")).value
        var message = try XCTUnwrap(store.conversation?.latest)
        XCTAssertEqual(message.messageId, "m1", "a draft below is not the shown message")
        XCTAssertEqual(store.bodyContent(of: message), .loading)
        await gmail.holdLayout()
        let reading = try XCTUnwrap(store.requestPresentation(of: message))
        XCTAssertEqual(store.bodyContent(of: message), .loading)
        await gmail.releaseLayout()
        await reading.value
        XCTAssertEqual(store.bodyContent(of: message), .layout("<p>Hello</p>"))

        // Folded, unfolded, closed and reopened: the known layout, at once.
        store.toggleExpanded("m1")
        store.closeConversation()
        await store.open(try row(store, "t1")).value
        XCTAssertEqual(store.bodyContent(of: try XCTUnwrap(store.conversation?.latest)), .layout("<p>Hello</p>"))
        XCTAssertEqual(store.bodyContent(of: try XCTUnwrap(store.conversation?.messages.last)), .text, "a draft")

        // No layout, a failure and offline all show the text instead of loading for ever.
        await store.open(try row(store, "t2")).value
        message = try XCTUnwrap(store.conversation?.latest)
        XCTAssertEqual(store.bodyContent(of: message), .loading, "another message never shows the last one's")
        await gmail.failLayouts(true)
        await store.requestPresentation(of: message)?.value
        XCTAssertEqual(store.bodyContent(of: message), .text)
        await gmail.failLayouts(false)
        await store.setOnline(false)
        XCTAssertEqual(store.bodyContent(of: message), .text)
        await store.setOnline(true)
        XCTAssertEqual(store.bodyContent(of: message), .loading)
        await store.requestPresentation(of: message)?.value
        XCTAssertEqual(store.bodyContent(of: message), .text, "a message with no layout of its own")
    }

    func testAFailedOfflineOrLateLayoutLeavesTheText() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX"])])
        await gmail.add("t2", [Message(id: "m2", labels: ["INBOX"])])
        await gmail.setLayout("<p>Hello</p>", of: "m1")
        let store = await connected(gmail)
        await store.open(try row(store, "t1")).value
        var message = try XCTUnwrap(store.conversation?.latest)

        await gmail.failLayouts(true)
        await store.requestPresentation(of: message)?.value
        XCTAssertNil(store.presentations["m1"])
        XCTAssertNil(store.requestPresentation(of: message), "no retry loop")
        XCTAssertNotNil(store.conversation?.messages.first?.text)

        await gmail.failLayouts(false)
        await store.setOnline(false)
        store.retryOpen()
        XCTAssertNil(store.requestPresentation(of: message), "offline asks nothing")
        await store.setOnline(true)

        await gmail.holdLayout()
        message = try XCTUnwrap(store.conversation?.latest)
        let switched = try XCTUnwrap(store.requestPresentation(of: message))
        await store.open(try row(store, "t2")).value
        await gmail.releaseLayout()
        await switched.value
        XCTAssertNil(store.presentations["m2"], "a late answer stays with its own message")

        await gmail.holdLayout()
        let late = try XCTUnwrap(store.requestPresentation(of: try XCTUnwrap(store.conversation?.latest)))
        store.reset()
        await gmail.releaseLayout()
        await late.value
        XCTAssertEqual(store.presentations, [:], "an answer after sign-out is dropped")
    }

    /// Waits until the store has asked for the labels that many times, so a held read is really on its way.
    private func labelsAsked(_ gmail: FakeGmail, _ count: Int) async throws {
        for _ in 0..<400 {
            if await gmail.labelReads >= count { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTFail("the labels were not asked for")
    }

    /// Thirteen unread messages in five conversations over three pages, with unread mail outside the Inbox.
    func testTheInboxCountIsGmailsUnreadMessagesThroughPagesReadingMovesAndUndo() async throws {
        let gmail = FakeGmail()
        let unread: Set<String> = ["INBOX", "UNREAD"]
        for (thread, count) in [("t1", 3), ("t2", 2), ("t3", 4), ("t4", 3), ("t5", 1)] {
            await gmail.add(thread, (1...count).map { Message(id: "\(thread)m\($0)", labels: unread) })
        }
        await gmail.deliver("t1", Message(id: "t1sent", labels: ["SENT"]))
        await gmail.add("t6", [Message(id: "t6m1", labels: ["INBOX"]), Message(id: "t6m2", labels: ["UNREAD"])])
        await gmail.add("s1", [Message(id: "s1m1", labels: ["SPAM", "UNREAD"])])
        await gmail.paginate(2)
        let store = await connected(gmail)
        XCTAssertEqual(store.headerInfo, "13 unread")
        XCTAssertEqual(store.rows.count, 2, "the count never comes from the rows on screen")
        await store.loadMore()
        await store.loadMore()
        XCTAssertEqual(store.rows.map(\.threadId), ["t1", "t2", "t3", "t4", "t5", "t6"])
        var reads = await gmail.labelReads
        XCTAssertEqual(reads, 1, "pages ask nothing more")

        await store.open(try row(store, "t1")).value
        XCTAssertEqual(store.headerInfo, "10 unread", "three messages read, not one conversation")
        reads = await gmail.labelReads
        XCTAssertEqual(reads, 2)

        // Two changes on their way are counted once, after the last.
        let second = store.perform(.read, on: ["t2"])
        let third = store.perform(.read, on: ["t3"])
        await second?.value
        await third?.value
        XCTAssertEqual(store.headerInfo, "4 unread")
        reads = await gmail.labelReads
        XCTAssertEqual(reads, 3)

        await gmail.paginate(100)
        await store.perform(.archive, on: ["t4"])?.value
        XCTAssertEqual(store.headerInfo, "1 unread")
        guard case .undo(let undo)? = store.notice?.action else { return XCTFail("no Undo") }
        await store.undo(undo)?.value
        XCTAssertEqual(store.headerInfo, "4 unread")

        await store.perform(.trash, on: ["t4"])?.value
        XCTAssertEqual(store.headerInfo, "1 unread")
        await store.show(.folder(.trash))
        await store.perform(.restore, on: ["t4"])?.value
        XCTAssertEqual(store.unreadCounts["INBOX"], 4)
        XCTAssertEqual(store.unreadCounts["SPAM"], 1)

        // Read on the other device: the next sync shows it.
        await gmail.change("t5", remove: ["UNREAD"])
        await store.sync()
        XCTAssertEqual(store.unreadCounts["INBOX"], 3)
    }

    func testALateUnknownOrFailedCountNeverReplacesOrBecomesAZero() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"]),
                               Message(id: "m2", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)

        // A read asked before Dan's change answers after it.
        await gmail.holdNextLabels()
        let late = Task { await store.sync() }
        try await labelsAsked(gmail, 2)
        await store.perform(.read, on: ["t1"])?.value
        XCTAssertEqual(store.unreadCounts["INBOX"], 0, "known empty")
        await gmail.releaseLabels()
        await late.value
        XCTAssertEqual(store.unreadCounts["INBOX"], 0)

        await gmail.uncount(["INBOX"])
        await store.sync()
        XCTAssertNil(store.unreadCounts["INBOX"], "unknown is not zero")
        XCTAssertNil(store.headerInfo)

        await gmail.uncount([])
        await store.sync()
        await gmail.failLabels(true)
        await store.perform(.unread, on: ["t1"])?.value
        XCTAssertNil(store.unreadCounts["INBOX"], "the number from before the change is not kept")
        await gmail.failLabels(false)
        await store.sync()
        XCTAssertEqual(store.headerInfo, "2 unread")

        // Another account never receives this one's late answer.
        await gmail.holdNextLabels()
        let asked = await gmail.labelReads
        let other = Task { await store.sync() }
        try await labelsAsked(gmail, asked + 1)
        await gmail.switchAccount()
        await store.connect()
        await gmail.releaseLabels()
        await other.value
        XCTAssertEqual(store.accountId, "other")
        XCTAssertEqual(store.unreadCounts["INBOX"], 0)
    }

    func testAnHTMLEmailWithCodeInItsPlainPartReadsFromTheInertRebuild() throws {
        func message(_ text: String, html: String?) throws -> JarvisMailMessage {
            var fields: [String: Any] = [
                "threadId": "t", "messageId": "m", "revision": "r", "subject": "S", "from": ["email": "a@example.com"],
                "at": "2026-12-28T09:00:00Z", "labelIds": [String](), "to": [], "cc": [], "replyTo": [], "text": text,
                "attachments": [],
            ]
            if let html { fields["html"] = html }
            return try JSONDecoder().decode(JarvisMailMessage.self,
                                            from: JSONSerialization.data(withJSONObject: fields))
        }
        let inert = "<div><p>Hello &amp; welcome.</p><p>Your receipt<br>is ready.</p></div>"
        for code in ["<!DOCTYPE html><table><tr><td>Hi</td></tr></table>",
                     ".container { width: 700px; } Hello", "@media only screen { }"] {
            XCTAssertEqual(JarvisMailFormat.readableText(try message(code, html: inert)),
                           "Hello & welcome.\n\nYour receipt\nis ready.", code)
        }
        let plain = "Write to <sam@example.com> {today}: 1 < 2."
        XCTAssertEqual(JarvisMailFormat.readableText(try message(plain, html: inert)), plain)
        XCTAssertEqual(JarvisMailFormat.readableText(try message("<div>typed code</div>", html: nil)),
                       "<div>typed code</div>", "a plain email is shown as written")
    }

    /// The icon badge drops a count the moment its Gmail account is gone, even when the labels read is what says so.
    func testASwitchedOrDisconnectedMailboxNeverKeepsTheOldCount() async throws {
        let gmail = FakeGmail()
        let backend = JarvisMailBackend(status: { try await gmail.status() }, adapter: { _ in gmail },
                                        pendingSends: MemorySends(), followedSends: MemoryFollowed())
        let store = JarvisMailStore(backend: backend, sleep: { _ in throw CancellationError() })
        await store.connect()
        XCTAssertEqual(store.mailbox, .account("acct"))

        for code in [JarvisMailError.Code.reconnect, .notConnected] {
            await gmail.refuseNextLabels(code)
            await store.loadLabels()
            XCTAssertEqual(store.mailbox, .gone, code.rawValue)
            XCTAssertEqual(store.unreadCounts, [:], code.rawValue)
            await store.connect()
            XCTAssertEqual(store.mailbox, .account("acct"), code.rawValue)
        }

        await gmail.switchAccount()
        await gmail.failLabels(true)
        await store.connect()
        XCTAssertEqual(store.mailbox, .account("other"), "the status says whose mail it is")
        XCTAssertNil(store.unreadCounts["INBOX"], "and the old account's count is gone")

        await gmail.failLabels(false)
        await gmail.switchAccount(to: "third")
        await gmail.refuseNextLabels(.accountChanged)
        await store.loadLabels()
        XCTAssertNotEqual(store.mailbox, .account("other"))
        for _ in 0..<1_000 where store.mailbox != .account("third") || store.unreadCounts.isEmpty {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(store.mailbox, .account("third"))
    }

    func testADisconnectIsNotUndoneByAnAnswerAskedBeforeIt() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        XCTAssertEqual(store.unreadCounts["INBOX"], 1)

        await gmail.holdNextLabels()
        let asked = Task { await store.loadLabels() }
        try await labelsAsked(gmail, 2)

        await gmail.refuseNextList(.notConnected)
        await store.sync()
        XCTAssertEqual(store.phase, .notConnected)
        XCTAssertEqual(store.mailbox, .gone)
        XCTAssertEqual(store.unreadCounts, [:])

        await gmail.releaseLabels()
        await asked.value
        XCTAssertEqual(store.mailbox, .gone, "the count asked before the disconnect stays gone")
        XCTAssertEqual(store.unreadCounts, [:])

        await gmail.refuseNextList(.notConnected)
        await store.sync()
        XCTAssertEqual(store.mailbox, .gone)
        XCTAssertEqual(store.unreadCounts, [:])

        await store.connect()
        XCTAssertEqual(store.mailbox, .account("acct"))
        XCTAssertEqual(store.unreadCounts["INBOX"], 1)
    }

    func testSwipesNeverDeleteForGoodAndAFlickOnlyDoesTheShortMove() async throws {
        let gmail = FakeGmail()
        await gmail.add("t1", [Message(id: "m1", labels: ["INBOX", "UNREAD"])])
        let store = await connected(gmail)
        var row = try row(store, "t1")
        XCTAssertEqual(JarvisMailSwipe.released(offset: 72, velocity: 0, row: row), .read)
        XCTAssertEqual(JarvisMailSwipe.released(offset: -72, velocity: 0, row: row), .archive)
        XCTAssertEqual(JarvisMailSwipe.released(offset: -207, velocity: -2000, row: row), .archive)
        XCTAssertEqual(JarvisMailSwipe.released(offset: -208, velocity: 0, row: row), .trash)
        XCTAssertEqual(JarvisMailSwipe.released(offset: -40, velocity: -900, row: row), .archive)
        XCTAssertNil(JarvisMailSwipe.released(offset: -40, velocity: 900, row: row), "flicking back cancels")
        XCTAssertNil(JarvisMailSwipe.released(offset: -300, velocity: 0, row: row, isOffline: true))
        row.labelIds = ["TRASH"]
        XCTAssertEqual(JarvisMailSwipe.released(offset: -300, velocity: 0, row: row), .restore)
        row.labelIds = ["SPAM"]
        XCTAssertEqual(JarvisMailSwipe.released(offset: -80, velocity: 0, row: row), .unspam)
        row.labelIds = []
        XCTAssertEqual(JarvisMailSwipe.released(offset: -80, velocity: 0, row: row), .inbox)
    }

    func testAMailLinkNeverAddsHiddenRecipients() throws {
        let link = try XCTUnwrap(JarvisMailLink(try XCTUnwrap(
            URL(string: "mailto:a@example.com?subject=Hi%20there&bcc=x@example.com&cc=b@example.com&body=One%0D%0ATwo")
        )))
        XCTAssertEqual(link, JarvisMailLink(to: ["a@example.com"], cc: ["b@example.com"], subject: "Hi there",
                                            body: "One\nTwo"))
        XCTAssertNil(JarvisMailFormat.addresses("not an address"))
        XCTAssertEqual(JarvisMailFormat.addresses("\"Holm, Maja\" <m@example.com>; b@example.com")?.map(\.email),
                       ["m@example.com", "b@example.com"])
    }
}
