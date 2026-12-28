import Foundation

/// The iPhone's Mail transport over the signed-in `JarvisClient`, for the account `status(client:)` returned.
/// Reads are retried on network failures like other reads; writes are never repeated on their own.
public final class JarvisMailClient: JarvisMailAdapter {
    public let accountId: String
    private let client: JarvisClient

    public init(client: JarvisClient, accountId: String) {
        self.client = client
        self.accountId = accountId
    }

    public var mirror: any JarvisMailMirror { Mirror(mail: self) }

    /// Needs no account. Gmail that is not connected, expired or unreachable is a `state`, not an error.
    public static func status(client: JarvisClient) async throws -> JarvisMailStatus {
        try await decoded(JarvisMailStatus.self, from: call(client, .get, ["status"], timeout: .seconds(30)))
    }

    public func status() async throws -> JarvisMailStatus {
        try await Self.status(client: client)
    }

    public func labels() async throws -> [JarvisMailLabel] {
        struct Labels: Decodable { let labels: [JarvisMailLabel] }
        return try await get(Labels.self, ["labels"]).labels
    }

    public func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage {
        try await get(JarvisMailPage.self, ["threads"], query: try Self.items(query))
    }

    public func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
        try await get(JarvisMailPage.self, ["home"], query: try Self.items(filter, cursor: cursor, limit: limit))
    }

    public func detail(threadId: String, messageId: String?) async throws -> JarvisMailDetail {
        try Self.require(Self.validID(threadId) && messageId.map(Self.validID) != false)
        let detail = try await get(JarvisMailDetail.self, ["threads", threadId],
                                   query: messageId.map { [URLQueryItem(name: "messageId", value: $0)] } ?? [])
        guard detail.thread.threadId == threadId else { throw Self.unexpected() }
        return detail
    }

    public func changes(cursor: String) async throws -> JarvisMailChanges {
        try Self.require(Self.validID(cursor))
        return try await get(JarvisMailChanges.self, ["changes"], query: [URLQueryItem(name: "cursor", value: cursor)])
    }

    public func act(_ items: [JarvisMailActionItem], _ action: JarvisMailAction, labelId: String?,
                    key: String) async throws -> [JarvisMailActionResult] {
        try Self.require((1...100).contains(items.count) && action.needsLabel == (labelId != nil))
        try Self.require(labelId.map(Self.validID) != false && items.allSatisfy {
            Self.validID($0.threadId) && $0.messageId.map(Self.validID) != false && Self.validID($0.expectedRevision)
        })
        struct Body: Encodable { let items: [JarvisMailActionItem]; let action: JarvisMailAction; let labelId: String? }
        struct Results: Decodable { let results: [JarvisMailActionResult] }
        let results = try await write(Results.self, .post, ["actions"],
                                      body: Body(items: items, action: action, labelId: labelId), key: key).results
        guard results.count == items.count,
              zip(items, results).allSatisfy({ $0.threadId == $1.threadId && $0.messageId == $1.messageId }) else {
            throw Self.unexpected(write: true)
        }
        return results
    }

    public func undo(_ undo: JarvisMailUndo, key: String) async throws -> [JarvisMailActionResult] {
        var resolved = [Int: JarvisMailActionItem]()
        var failed = [Int: JarvisMailActionResult]()
        // At most four reads at once, like the service's own Gmail reads.
        try await withThrowingTaskGroup(of: (Int, JarvisMailActionItem?, JarvisMailActionResult?).self) { group in
            var next = 0
            func start() {
                guard next < undo.targets.count else { return }
                let index = next
                let target = undo.targets[index]
                next += 1
                group.addTask { [self] in
                    do {
                        let revision: String
                        if let known = target.revision { revision = known }
                        else { revision = try await currentRevision(threadId: target.threadId, messageId: target.messageId) }
                        return (index, JarvisMailActionItem(threadId: target.threadId, messageId: target.messageId,
                                                            expectedRevision: revision), nil)
                    } catch let error as JarvisMailError where [.notFound, .content, .tooLarge].contains(error.code) {
                        return (index, nil, JarvisMailActionResult(threadId: target.threadId, messageId: target.messageId,
                                                                   status: .failed, error: error.reason ?? error.code.rawValue))
                    }
                }
            }
            for _ in 0..<4 { start() }
            while let (index, item, failure) = try await group.next() {
                resolved[index] = item
                failed[index] = failure
                start()
            }
        }
        let order = resolved.keys.sorted()
        if !order.isEmpty {
            let results = try await act(order.compactMap { resolved[$0] }, undo.action, labelId: undo.labelId, key: key)
            for (index, result) in zip(order, results) { failed[index] = result }
        }
        return undo.targets.indices.compactMap { failed[$0] }
    }

    public func currentRevision(threadId: String, messageId: String?) async throws -> String {
        let detail: JarvisMailDetail
        do { detail = try await self.detail(threadId: threadId, messageId: messageId) }
        catch let error as JarvisMailError where error.code == .content {
            // The saved copy names the same revision without reading the damaged part.
            detail = try await mirror.detail(threadId: threadId)
        }
        guard let messageId else { return detail.thread.revision }
        guard let message = detail.messages.first(where: { $0.messageId == messageId }) else {
            throw JarvisMailError(.notFound, message: "That message is no longer there.", status: 404, reason: "missing")
        }
        return message.revision
    }

    public func createDraft(_ input: JarvisMailDraftCreate, key: String) async throws -> JarvisMailDraft {
        try Self.require(input.mode == .compose ? input.threadId == nil && input.messageId == nil : input.messageId != nil)
        try Self.require(input.threadId.map(Self.validID) != false && input.messageId.map(Self.validID) != false)
        return try owned(await write(JarvisMailDraft.self, .post, ["drafts"], body: input, key: key))
    }

    public func getDraft(_ draftId: String) async throws -> JarvisMailDraft {
        try Self.require(Self.validID(draftId))
        let draft = try owned(await get(JarvisMailDraft.self, ["drafts", draftId]))
        guard draft.draftId == draftId else { throw Self.unexpected() }
        return draft
    }

    public func patchDraft(_ draftId: String, revision: String, _ patch: JarvisMailDraftPatch,
                           key: String) async throws -> JarvisMailDraft {
        try Self.require(Self.validID(draftId) && Self.validID(revision) && !patch.isEmpty)
        let draft = try owned(await write(JarvisMailDraft.self, .patch, ["drafts", draftId], body: patch,
                                          key: key, revision: revision))
        guard draft.draftId == draftId else { throw Self.unexpected(write: true) }
        return draft
    }

    public func upload(_ file: JarvisMailUpload, key: String) async throws -> JarvisMailAttachment {
        try Self.require(!file.name.isEmpty && file.name.utf16.count <= 255 && !file.name.contains("/")
            && !file.name.contains("\\") && Self.isPlain(file.name))
        try Self.require(file.mimeType.utf8.count <= 127
            && file.mimeType.range(of: #"^[A-Za-z0-9_.+-]+/[A-Za-z0-9_.+-]+$"#, options: .regularExpression) != nil)
        guard file.data.count <= 10 * 1024 * 1024 else {
            throw JarvisMailError(.tooLarge, message: "That file is too large to attach.", reason: "too_large")
        }
        struct Body: Encodable { let name: String; let mimeType: String; let base64: String }
        let attachment = try await write(JarvisMailAttachment.self, .post, ["attachments"],
            body: Body(name: file.name, mimeType: file.mimeType, base64: file.data.base64EncodedString()),
            key: key, timeout: .seconds(120))
        guard attachment.id == key.lowercased(), attachment.size == file.data.count else {
            throw Self.unexpected(write: true)
        }
        return attachment
    }

    public func download(messageId: String, attachmentId: String) async throws -> Data {
        try await download(["messages", messageId, "attachments", attachmentId], messageId, attachmentId)
    }

    public func send(draftId: String, revision: String, key: String) async throws -> JarvisMailReceipt {
        try Self.require(Self.validID(draftId) && Self.validID(revision))
        let data = try await call(.post, ["drafts", draftId, "send"],
                                  headers: try Self.writeHeaders(key: key, revision: revision), write: true)
        return try Self.receipt(data, sendId: key, write: true)
    }

    public func receipt(sendId: String) async throws -> JarvisMailReceipt {
        try Self.require(UUID(uuidString: sendId) != nil)
        return try Self.receipt(await call(.get, ["sends", sendId]), sendId: sendId)
    }

    public func cancel(sendId: String, key: String) async throws -> JarvisMailReceipt {
        try Self.require(UUID(uuidString: sendId) != nil)
        let data = try await call(.post, ["sends", sendId, "cancel"], headers: try Self.writeHeaders(key: key), write: true)
        return try Self.receipt(data, sendId: sendId, write: true)
    }

    public func receiptByKey(_ key: String) async throws -> JarvisMailReceipt {
        try Self.require(UUID(uuidString: key) != nil)
        return try Self.receipt(await call(.get, ["sends", "by-key", key]), sendId: key)
    }

    public func queuedSends() async throws -> [JarvisMailReceipt] {
        struct Queued: Decodable { let receipts: [JarvisMailReceipt] }
        let receipts = try await get(Queued.self, ["sends"], query: [URLQueryItem(name: "status", value: "queued")]).receipts
        guard receipts.allSatisfy({ $0.cancelDeadline != nil }) else { throw Self.unexpected() }
        return receipts
    }

    public func sendLookup(draftId: String, revision: String) async throws -> JarvisMailReceipt? {
        try Self.require(Self.validID(draftId) && Self.validID(revision))
        struct Lookup: Decodable {
            let receipt: JarvisMailReceipt?
            private enum CodingKeys: String, CodingKey { case receipt }
            init(from decoder: any Decoder) throws {
                // `receipt: null` is an answer; a missing key is not.
                receipt = try decoder.container(keyedBy: CodingKeys.self)
                    .decode(JarvisMailReceipt?.self, forKey: .receipt)
            }
        }
        let receipt = try await get(Lookup.self, ["sends"], query: [
            URLQueryItem(name: "draftId", value: draftId), URLQueryItem(name: "revision", value: revision),
        ]).receipt
        guard receipt.map({ $0.cancelDeadline != nil }) != false else { throw Self.unexpected() }
        return receipt
    }

    public func replySuggestion(threadId: String, messageId: String, revision: String,
                                key: String) async throws -> String {
        try Self.require(Self.validID(threadId) && Self.validID(messageId) && Self.validID(revision))
        struct Body: Encodable { let threadId: String; let messageId: String; let expectedRevision: String }
        struct Suggestion: Decodable { let text: String }
        let data: Data
        do {
            data = try await call(.post, ["reply-suggestion"], headers: try Self.writeHeaders(key: key),
                                  body: Self.encode(Body(threadId: threadId, messageId: messageId, expectedRevision: revision)),
                                  timeout: .seconds(65))
        } catch let error as JarvisMailError where [404, 405, 501].contains(error.status) && error.reason != "missing" {
            throw JarvisMailError(.unavailable, message: "Jarvis can’t suggest a reply on this server yet.",
                                  status: error.status)
        }
        let text = try Self.decoded(Suggestion.self, from: data).text
        guard !text.isEmpty, text.utf16.count <= 20_000 else { throw Self.unexpected() }
        return text
    }

    // MARK: Requests

    private func get<Value: Decodable>(_ type: Value.Type, _ path: [String], query: [URLQueryItem] = [],
                                       timeout: Duration = .seconds(60)) async throws -> Value {
        try Self.decoded(type, from: await call(.get, path, query: query, timeout: timeout))
    }

    private func write<Value: Decodable>(_ type: Value.Type, _ method: HTTPMethod, _ path: [String],
                                         body: some Encodable, key: String, revision: String? = nil,
                                         timeout: Duration = .seconds(60)) async throws -> Value {
        let data = try await call(method, path, headers: try Self.writeHeaders(key: key, revision: revision),
                                  body: try Self.encode(body), write: true, timeout: timeout)
        return try Self.decoded(type, from: data, write: true)
    }

    private func call(_ method: HTTPMethod, _ path: [String], query: [URLQueryItem] = [],
                      headers: [String: String] = [:], body: Data? = nil, write: Bool = false,
                      accept: String = "application/json", timeout: Duration = .seconds(60)) async throws -> Data {
        try Self.require(Self.validID(accountId))
        var headers = headers
        headers["x-jarvis-mail-account"] = accountId
        return try await Self.call(client, method, path, query: query, headers: headers, body: body,
                                   write: write, accept: accept, timeout: timeout)
    }

    private static func call(_ client: JarvisClient, _ method: HTTPMethod, _ path: [String],
                             query: [URLQueryItem] = [], headers: [String: String] = [:], body: Data? = nil,
                             write: Bool = false, accept: String = "application/json",
                             timeout: Duration) async throws -> Data {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: method, path: ["mail"] + path, queryItems: query, headers: headers, body: body,
                idempotent: method == .get,
                additionalSuccessStatuses: [400, 403, 404, 405, 409, 413, 415, 422, 429, 500, 501, 502, 503, 504],
                accept: accept, timeout: timeout, limitToConfiguredTimeout: false
            )
        } catch let error as JarvisClientError {
            switch error {
            case .signInRequired, .notOwner, .tokenStoreFailure:
                throw error
            case .networkFailure:
                throw JarvisMailError(.network, message: "Jarvis could not reach the server.", outcomeUnknown: write)
            case .timedOut:
                throw JarvisMailError(.network, message: "Jarvis got no answer in time.", reason: "timed_out",
                                      outcomeUnknown: write)
            case .httpStatus(let status):
                throw JarvisMailError(.server, message: "Mail returned HTTP \(status).", status: status,
                                      outcomeUnknown: write && (status == 408 || status >= 500))
            default:
                throw JarvisMailError(.server, message: "Mail could not be reached.", outcomeUnknown: write)
            }
        }
        guard (200..<300).contains(response.statusCode) else { throw try problem(response, write: write) }
        guard response.body.count <= 40 * 1024 * 1024 else { throw unexpected(write: write) }
        return response.body
    }

    private static func problem(_ response: HTTPResponse, write: Bool) throws -> JarvisMailError {
        struct Failure: Decodable {
            let error: String?
            let message: String?
            let retryAfterSeconds: Int?
            let outcomeUnknown: Bool?
            let retryable: Bool?
        }
        let failure = try? JSONDecoder().decode(Failure.self, from: response.body)
        let status = response.statusCode
        let reason = failure?.error.flatMap {
            $0.range(of: "^[a-z_]{1,64}$", options: .regularExpression) == nil ? nil : $0
        }
        let seconds = failure?.retryAfterSeconds ?? response.header("Retry-After").flatMap(Int.init)
        // Damaged or unreadable mail: the same request fails the same way.
        let content = status == 422 && failure?.retryable == false || !write && [503, 413, 422].contains(status)
            && ["incomplete_content", "invalid_content", "unsupported_encoding", "invalid_sender", "too_large"]
                .contains(reason ?? "")
        let code: JarvisMailError.Code
        let fallback: String
        switch status {
        case _ where content: (code, fallback) = (.content, "Part of this cannot be shown in full.")
        case 403 where reason == "reconnect":
            (code, fallback) = (.reconnect, "Reconnect Gmail to keep using Mail.")
        case 403 where reason == "permission" || reason == "system_label":
            (code, fallback) = (.permission, "Google has not allowed this.")
        // Any other 403 is the Jarvis owner check.
        case 403: throw JarvisClientError.notOwner
        case 404: (code, fallback) = (.notFound, "That is no longer there.")
        case 409 where reason == "account_changed":
            (code, fallback) = (.accountChanged, "Another Gmail account is connected now.")
        case 409: (code, fallback) = (.conflict, "This changed somewhere else.")
        case 413: (code, fallback) = (.tooLarge, "That is too large to send.")
        case 429: (code, fallback) = (.throttled, "Gmail is limiting requests.")
        case 400, 422: (code, fallback) = (.invalid, "Mail refused that request.")
        case 503 where reason == "not_connected": (code, fallback) = (.notConnected, "Gmail is not connected.")
        case 502, 503, 504: (code, fallback) = (.unavailable, "Mail is unavailable right now.")
        default: (code, fallback) = (.server, "Mail returned HTTP \(status).")
        }
        let message = failure?.message.flatMap { $0.isEmpty || $0.count >= 300 ? nil : $0 } ?? fallback
        return JarvisMailError(
            code, message: message, status: status, reason: reason,
            retryAfter: seconds.flatMap { $0 > 0 ? .seconds(min($0, 3600)) : nil },
            // A server error without the service's own answer (a gateway) says nothing about a write.
            outcomeUnknown: failure?.outcomeUnknown == true || write && status >= 500 && reason == nil
        )
    }

    private func download(_ path: [String], _ messageId: String, _ attachmentId: String) async throws -> Data {
        try Self.require(Self.validID(messageId) && Self.validID(attachmentId))
        let data = try await call(.get, path, accept: "application/octet-stream")
        guard data.count <= 30 * 1024 * 1024 else {
            throw JarvisMailError(.tooLarge, message: "That attachment is too large to open here.", reason: "too_large")
        }
        return data
    }

    private func owned(_ draft: JarvisMailDraft) throws -> JarvisMailDraft {
        guard draft.mailSelection.map({ $0.accountId == accountId }) != false else {
            throw JarvisMailError(.accountChanged, message: "Another Gmail account is connected now.",
                                  reason: "account_changed")
        }
        return draft
    }

    // A send or Undo answer that is not exactly this send is an unknown outcome, never a success.
    private static func receipt(_ data: Data, sendId: String, write: Bool = false) throws -> JarvisMailReceipt {
        let receipt = try decoded(JarvisMailReceipt.self, from: data, write: write)
        guard receipt.sendId.lowercased() == sendId.lowercased(), receipt.cancelDeadline != nil else {
            throw unexpected(write: write)
        }
        return receipt
    }

    // MARK: Input and decoding

    private static func items(_ query: JarvisMailThreadsQuery) throws -> [URLQueryItem] {
        let folder: String
        var label: String?
        switch query.place {
        case .folder(let value): folder = value.rawValue
        case .label(let id): (folder, label) = ("label", id)
        }
        let search = query.search.flatMap { $0.isEmpty ? nil : $0 }
        try require(label.map(validID) != false && search.map { $0.utf16.count <= 1024 && isPlain($0) } != false)
        var items = [URLQueryItem(name: "folder", value: folder)]
        if let label { items.append(URLQueryItem(name: "labelId", value: label)) }
        if let search { items.append(URLQueryItem(name: "q", value: search)) }
        return items + (try paging(cursor: query.cursor, limit: query.limit))
    }

    private static func items(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) throws -> [URLQueryItem] {
        [URLQueryItem(name: "filter", value: filter.rawValue)] + (try paging(cursor: cursor, limit: limit))
    }

    private static func paging(cursor: String?, limit: Int) throws -> [URLQueryItem] {
        try require(cursor.map(validID) != false && (1...100).contains(limit))
        return (cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
            + [URLQueryItem(name: "limit", value: String(limit))]
    }

    private static func writeHeaders(key: String, revision: String? = nil) throws -> [String: String] {
        try require(UUID(uuidString: key) != nil)
        var headers = ["Idempotency-Key": key.lowercased()]
        if let revision { headers["If-Match"] = "\"\(revision)\"" }
        return headers
    }

    private static func validID(_ value: String) -> Bool {
        value.range(of: "^[A-Za-z0-9_-]{1,1024}$", options: .regularExpression) != nil
    }

    private static func isPlain(_ value: String) -> Bool {
        !value.unicodeScalars.contains { $0.properties.generalCategory == .control }
    }

    private static func require(_ condition: Bool) throws {
        guard condition else {
            throw JarvisMailError(.invalid, message: "Mail refused that request.", reason: "invalid_request")
        }
    }

    private static func unexpected(write: Bool = false) -> JarvisMailError {
        JarvisMailError(.server, message: "Mail returned something unexpected.", reason: "unexpected_response",
                        outcomeUnknown: write)
    }

    private static func encode(_ value: some Encodable) throws -> Data {
        try JSONEncoder().encode(value)
    }

    private static func decoded<Value: Decodable>(_ type: Value.Type, from data: Data, write: Bool = false) throws -> Value {
        guard let value = try? JSONDecoder().decode(type, from: data) else { throw unexpected(write: write) }
        return value
    }

    // MARK: Mirror

    private struct Mirror: JarvisMailMirror {
        let mail: JarvisMailClient

        private struct Refreshed: Decodable {
            let state: JarvisMailSyncState
            let bodies: JarvisMailBodiesRefresh?
        }

        func state() async throws -> JarvisMailSyncState {
            try owned(await mail.get(JarvisMailSyncState.self, ["sync", "state"]))
        }

        func refresh() async throws -> JarvisMailSyncState {
            try owned(await refresh(scope: "changes", threadId: nil).state)
        }

        func refreshThread(_ threadId: String) async throws -> JarvisMailBodiesRefresh {
            try JarvisMailClient.require(JarvisMailClient.validID(threadId))
            let answer = try await refresh(scope: "bodies", threadId: threadId)
            guard let bodies = answer.bodies, bodies.threadId == threadId else { throw JarvisMailClient.unexpected() }
            return bodies
        }

        func labels() async throws -> [JarvisMailLabel] {
            struct Labels: Decodable { let labels: [JarvisMailLabel] }
            return try await mail.get(Labels.self, ["sync", "labels"]).labels
        }

        func threads(_ query: JarvisMailThreadsQuery) async throws -> JarvisMailPage {
            try page(await mail.get(JarvisMailPage.self, ["sync", "threads"], query: try JarvisMailClient.items(query)))
        }

        func home(_ filter: JarvisMailHomeFilter, cursor: String?, limit: Int) async throws -> JarvisMailPage {
            try page(await mail.get(JarvisMailPage.self, ["sync", "home"],
                                    query: try JarvisMailClient.items(filter, cursor: cursor, limit: limit)))
        }

        func detail(threadId: String) async throws -> JarvisMailDetail {
            try JarvisMailClient.require(JarvisMailClient.validID(threadId))
            let detail = try await mail.get(JarvisMailDetail.self, ["sync", "threads", threadId])
            guard detail.thread.threadId == threadId else { throw JarvisMailClient.unexpected() }
            return detail
        }

        func changes(cursor: String, limit: Int) async throws -> JarvisMailChanges {
            try JarvisMailClient.require(JarvisMailClient.validID(cursor) && (1...500).contains(limit))
            return try await mail.get(JarvisMailChanges.self, ["sync", "changes"], query: [
                URLQueryItem(name: "cursor", value: cursor), URLQueryItem(name: "limit", value: String(limit)),
            ])
        }

        func download(messageId: String, attachmentId: String) async throws -> Data {
            try await mail.download(["sync", "messages", messageId, "attachments", attachmentId], messageId, attachmentId)
        }

        // Writes only the server's saved copy, never Gmail.
        private func refresh(scope: String, threadId: String?) async throws -> Refreshed {
            struct Body: Encodable { let scope: String; let threadId: String? }
            let data = try await mail.call(.post, ["sync", "refresh"],
                                           body: try JarvisMailClient.encode(Body(scope: scope, threadId: threadId)))
            return try JarvisMailClient.decoded(Refreshed.self, from: data)
        }

        private func owned(_ state: JarvisMailSyncState) throws -> JarvisMailSyncState {
            guard state.accountId == mail.accountId else {
                throw JarvisMailError(.accountChanged, message: "Another Gmail account is connected now.",
                                      reason: "account_changed")
            }
            return state
        }

        private func page(_ page: JarvisMailPage) throws -> JarvisMailPage {
            guard page.complete != nil else { throw JarvisMailClient.unexpected() }
            return page
        }
    }
}
