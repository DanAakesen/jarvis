import Foundation

public final class JarvisChatClient: Sendable {
    private static let imageContentTypes = [
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "gif": "image/gif",
    ]
    private static let documentContentTypes = [
        "pdf": "application/pdf",
        "txt": "text/plain",
        "md": "text/markdown",
        "csv": "text/csv",
        "json": "application/json",
        "log": "text/plain",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ]
    /// The server stops a reply's progress frames at 1 MiB but always sends `done`, which carries the whole saved reply. SQL
    /// holds up to 4 Mi UTF-16 units of its blocks and native results (migration 0175), up to 12 MiB as UTF-8, and its words
    /// add at most 1 MiB. Reading stops above their sum, so a saved reply is never failed for its size.
    private static let maximumStreamBytes = 16 * 1024 * 1024

    private let client: JarvisClient
    private let reattachPolicy: ReattachPolicy
    private let clock: any ChatClock
    private let messagesHeaders: [String: String]

    public init(
        client: JarvisClient,
        reattachPolicy: ReattachPolicy = ReattachPolicy(),
        clock: any ChatClock = ContinuousChatClock(),
        supportsMessageDrafts: Bool = false
    ) {
        self.client = client
        self.reattachPolicy = reattachPolicy
        self.clock = clock
        messagesHeaders = supportsMessageDrafts ? ["X-Jarvis-Messages": "1"] : [:]
    }

    public func sharedDraft() async throws -> SharedChatDraftSnapshot {
        let response = try await client.performAuthenticatedRequest(method: .get, path: ["conversation", "draft"], idempotent: true)
        return try JSONDecoder().decode(SharedChatDraftSnapshot.self, from: response.body)
    }

    public func saveDraft(_ text: String, expectedRevision: Int) async throws -> (applied: Bool, draft: SharedChatDraftSnapshot) {
        struct Edit: Encodable { let text: String; let expectedRevision: Int }
        let response = try await client.performAuthenticatedRequest(method: .put, path: ["conversation", "draft"],
            body: try encode(Edit(text: text, expectedRevision: expectedRevision)), idempotent: true, additionalSuccessStatuses: [409])
        return (response.statusCode == 200, try JSONDecoder().decode(SharedChatDraftSnapshot.self, from: response.body))
    }

    public func runtimeTestAvailability() async throws -> ChatRuntimeAvailability {
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["conversation", "runtime-tests"], idempotent: true
        )
        guard response.statusCode == 200,
              let availability = try? JSONDecoder().decode(ChatRuntimeAvailability.self, from: response.body) else {
            throw JarvisChatClientError.invalidResponse
        }
        return availability
    }

    /// Primes the PI conversation. It costs money when it actually warms, so it is never retried.
    /// A 503 with a body throws `serverEvent` carrying the server's code and message.
    public func piWarm() async throws -> PiWarmResult {
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["pi", "warm"],
            body: Data("{}".utf8),
            idempotent: false,
            additionalSuccessStatuses: [503]
        )
        if response.statusCode == 503 {
            let failure = try? JSONDecoder().decode(PiFailureBody.self, from: response.body)
            throw JarvisChatClientError.serverEvent(code: failure?.code, message: failure?.error)
        }
        guard response.statusCode == 200,
              let result = try? JSONDecoder().decode(PiWarmResult.self, from: response.body) else {
            throw JarvisChatClientError.invalidResponse
        }
        return result
    }

    public func createSession(runtimeTest: ChatRuntimeTest? = nil) async throws -> ChatSession {
        let body = try encode(SessionRequest(channel: "chat", runtimeTest: runtimeTest))
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["conversation", "sessions"],
            body: body,
            idempotent: false
        )
        guard response.statusCode == 201,
              let session = try? JSONDecoder().decode(ChatSession.self, from: response.body),
              session.channel == .chat,
              session.runtimeTest == runtimeTest,
              Self.validID(session.id) else {
            throw JarvisChatClientError.invalidResponse
        }
        return session
    }

    public func sendTurn(
        sessionId: String,
        text: String,
        attachmentIds: [String] = [],
        screenContext: String? = nil,
        visualContext: ChatVisualContext? = nil,
        draftRevision: Int? = nil,
        submissionId: ChatSubmissionID? = nil,
        notificationQuestionId: ChatSubmissionID? = nil,
        homeBriefingRef: JarvisHomeBriefingRef? = nil,
        mailSelection: JarvisMailSelection? = nil,
        beforeSend: (@Sendable () async throws -> Void)? = nil
    ) async throws -> AsyncThrowingStream<ChatEvent, any Error> {
        try validateTurn(text: text, attachmentIds: attachmentIds, screenContext: screenContext)
        guard screenContext == nil || visualContext == nil else { throw JarvisChatClientError.invalidScreenContext }
        guard Self.validID(sessionId) else { throw JarvisChatClientError.invalidResponse }
        let body = try encode(SendTurnRequest(
            text: text,
            attachmentIds: attachmentIds.isEmpty ? nil : attachmentIds,
            screenContext: screenContext,
            visualContext: visualContext,
            draftRevision: draftRevision,
            submissionId: submissionId?.rawValue,
            notificationQuestionId: notificationQuestionId?.rawValue,
            homeBriefingRef: homeBriefingRef.map { SendTurnRequest.HomeRef(id: $0.id, revision: $0.revision) },
            mailSelection: mailSelection,
            mailSurface: mailSelection == nil ? nil : "iphone"
        ))
        // Only a turn with a Home reference reads 400 and 503 bodies: they say why the server would not take it.
        let response = try await client.performChatStream(
            method: .post,
            path: ["conversation", "sessions", sessionId, "turns"],
            body: body,
            headers: messagesHeaders,
            additionalSuccessStatuses: homeBriefingRef == nil ? [409] : [400, 409, 503],
            beforeSend: beforeSend
        )
        if [400, 409, 503].contains(response.statusCode) {
            let refused = try await Self.readBoundedBody(response)
            if response.statusCode == 409 {
                // The server checks a stored press before every other refusal, so its answer is read first.
                if let answer = Self.submissionAnswer(from: refused, sentID: submissionId) { throw answer }
                if notificationQuestionId != nil,
                   let error = try? JSONDecoder().decode([String: String].self, from: refused),
                   error["error"] == "question_changed" { throw JarvisClientError.httpStatus(404) }
                if let refusal = Self.draftRefusal(from: refused, sessionId: sessionId, requestedRevision: draftRevision) {
                    throw JarvisChatClientError.draftAlreadySent(refusal)
                }
                if mailSelection != nil, Self.refusalCode(from: refused) == "mail_selection_unavailable" {
                    throw JarvisChatClientError.mailSelectionUnavailable
                }
            }
            if homeBriefingRef != nil,
               let refusal = Self.homeFollowUpRefusal(from: refused, status: response.statusCode) {
                throw JarvisChatClientError.homeFollowUpRefused(refusal)
            }
            if response.statusCode == 503 { throw JarvisClientError.serviceUnavailable }
            // A busy conversation, a changed tab or any 409 this client does not recognise keeps its old meaning.
            throw JarvisClientError.httpStatus(response.statusCode)
        }
        return eventStream(from: response, sessionId: sessionId)
    }

    /// Uploads one live frame for the next turn and returns the reference the turn carries. The model receives the
    /// image itself, labelled as a live screen share or live camera view, never as a file attachment.
    public func uploadVisualFrame(
        sessionId: String,
        source: VoiceScreenSource,
        jpeg: Data,
        question: String
    ) async throws -> ChatVisualContext {
        guard Self.validID(sessionId) else { throw JarvisChatClientError.invalidResponse }
        let turnId = UUID().uuidString.replacingOccurrences(of: "-", with: "")
        let trimmed = String(question.trimmingCharacters(in: .whitespacesAndNewlines).prefix(500))
        let frame = try await client.uploadVoiceFrame(
            sessionId: sessionId, jpeg: jpeg, question: trimmed, turnId: turnId
        )
        return ChatVisualContext(
            source: source, capturedAt: frame.capturedAt, question: trimmed,
            turnId: turnId, frameId: frame.frameId
        )
    }

    public func listActiveTurns() async throws -> [ActiveChatTurn] {
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["conversation", "turns", "active"],
            idempotent: true
        )
        guard response.statusCode == 200,
              let turns = try? JSONDecoder().decode(ActiveTurnsResponse.self, from: response.body),
              turns.turns.allSatisfy({
                  Self.validID($0.sessionId) && Self.validID($0.messageId)
              }) else {
            throw JarvisChatClientError.invalidResponse
        }
        return turns.turns
    }

    public func reattachTurn(
        sessionId: String,
        messageId: String
    ) async throws -> AsyncThrowingStream<ChatEvent, any Error> {
        guard Self.validID(sessionId), Self.validID(messageId) else {
            throw JarvisChatClientError.invalidResponse
        }
        let start = await clock.now()
        let response = try await openReattachResponse(
            sessionId: sessionId,
            messageId: messageId,
            since: start
        )
        return eventStream(
            from: response,
            sessionId: sessionId,
            messageId: messageId
        )
    }

    /// Adds a follow-up message to the turn that is still running, so the user can steer it mid-answer.
    /// Returns the persisted message so the optimistic row can be replaced by identity.
    /// A nil result means no turn is active any more; it does not resubmit the text. A draft revision the server has
    /// already sent throws `draftAlreadySent`: nothing was stored, and it is never read as "no turn is active". A reply
    /// that is still stopping throws `turnStopping`: nothing was stored either, and it is never sent again from here.
    /// The turn id goes in `X-Jarvis-Turn-Id`, so the server refuses a Steer meant for any other reply.
    /// A press the server already stored throws `submissionReceived` (it proves storage only), and one whose id the
    /// server holds for different words throws `submissionConflict`; both are read before any other refusal.
    public func steerTurn(
        sessionId: String, text: String, turnId: String? = nil, draftRevision: Int? = nil,
        submissionId: ChatSubmissionID? = nil
    ) async throws -> ChatMessage? {
        guard Self.validID(sessionId) else { throw JarvisChatClientError.invalidResponse }
        try validateTurn(text: text, attachmentIds: [], screenContext: nil)
        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["conversation", "sessions", sessionId, "steer"],
            headers: messagesHeaders.merging(turnId.map { ["X-Jarvis-Turn-Id": $0] } ?? [:]) { _, new in new },
            body: try encode(SteerTurnRequest(
                draftRevision: draftRevision, text: text, submissionId: submissionId?.rawValue
            )),
            idempotent: false,
            additionalSuccessStatuses: [409]
        )
        if response.statusCode == 409 {
            if let answer = Self.submissionAnswer(from: response.body, sentID: submissionId) { throw answer }
            if let refusal = Self.draftRefusal(from: response.body, sessionId: sessionId, requestedRevision: draftRevision) {
                throw JarvisChatClientError.draftAlreadySent(refusal)
            }
            if Self.refusalCode(from: response.body) == "turn_stopping" { throw JarvisChatClientError.turnStopping }
            return nil
        }
        guard response.statusCode == 202 else { throw JarvisChatClientError.invalidResponse }
        return try Self.decodeMessage(response.body, expectedRole: .dan, sessionId: sessionId)
    }

    public func cancelTurn(sessionId: String, messageId: String) async throws -> Bool {
        guard Self.validID(sessionId), Self.validID(messageId) else {
            throw JarvisChatClientError.invalidResponse
        }
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .post,
                path: ["conversation", "sessions", sessionId, "turns", messageId, "cancel"],
                body: Data("{}".utf8),
                idempotent: false
            )
            guard response.statusCode == 200,
                  let result = try? JSONDecoder().decode(CancelTurnResponse.self, from: response.body) else {
                throw JarvisChatClientError.invalidResponse
            }
            return result.cancelled
        } catch let error as JarvisClientError {
            if case .httpStatus(404) = error { return false }
            throw error
        }
    }

    public func history(
        limit: Int = 50,
        before: String? = nil,
        sessionId: String? = nil
    ) async throws -> ChatHistoryPage {
        guard (1...100).contains(limit),
              before.map(Self.validID) ?? true,
              sessionId.map(Self.validID) ?? true else {
            throw JarvisChatClientError.invalidResponse
        }
        var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { queryItems.append(URLQueryItem(name: "before", value: before)) }
        if let sessionId { queryItems.append(URLQueryItem(name: "sessionId", value: sessionId)) }
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["conversation", "history"],
            queryItems: queryItems,
            idempotent: true
        )
        guard response.statusCode == 200,
              let page = try? JSONDecoder().decode(ChatHistoryPage.self, from: response.body),
              page.messages.allSatisfy({ Self.validID($0.id) && Self.validID($0.sessionId) && (sessionId == nil || $0.sessionId == sessionId) }) else {
            throw JarvisChatClientError.invalidResponse
        }
        return page
    }

    /// What the server holds for one press, read exactly and without sending anything (`GET
    /// /conversation/submissions/{id}`, owner scoped, no words). It does not depend on any History page, so a press far
    /// back is found. Only a validated 200 for exactly this press is `stored`; every other answer, a failed connection
    /// and an unreadable body are `unknown`, and none of them says whether the words were sent. Only cancellation is
    /// thrown.
    public func submission(_ expectation: StoredSubmissionExpectation) async throws -> StoredSubmissionLookup {
        let response: HTTPResponse
        do {
            response = try await client.performAuthenticatedRequest(
                method: .get,
                path: ["conversation", "submissions", expectation.submissionID.rawValue],
                queryItems: expectation.queryItems,
                headers: ["Cache-Control": "no-store"],
                idempotent: true,
                additionalSuccessStatuses: [400, 404, 409, 503]
            )
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return .unknown(.failed)
        }
        switch response.statusCode {
        case 200:
            guard let stored = StoredSubmissionLookup.parse(response.body, expecting: expectation) else {
                return .unknown(.unreadable)
            }
            return .stored(stored)
        case 404: return .unknown(.notFound)
        case 409: return .unknown(.conflict)
        case 503: return .unknown(.unavailable)
        default: return .unknown(.refused)
        }
    }

    /// The one stored message `id` of conversation `sessionId`, read through the History cursor with one row (the
    /// cursor is one past the id, so the message is the newest row) instead of paging back. Nil unless that exact
    /// message came back. A message found this way is only a stored message: it is never proof that a request was
    /// carried out.
    public func storedMessage(id: String, sessionId: String) async throws -> ChatHistoryMessage? {
        guard let before = StoredMessageID.cursorIncluding(id), Self.validID(sessionId) else { return nil }
        let page = try await history(limit: 1, before: before, sessionId: sessionId)
        return page.messages.first { $0.id == id && $0.sessionId == sessionId }
    }

    /// Resolve a fresh owner-authorized read URL. Never persist the short-lived capability.
    public func attachmentURL(id: String) async throws -> URL {
        guard Self.validUUID(id) else { throw JarvisChatClientError.invalidAttachmentIDs }
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["conversation", "attachments", id, "url"],
            headers: ["Cache-Control": "no-store"],
            idempotent: true
        )
        struct ReadURL: Decodable { let url: URL }
        guard response.statusCode == 200,
              let value = try? JSONDecoder().decode(ReadURL.self, from: response.body),
              value.url.scheme == "https",
              let host = value.url.host, host.hasSuffix(".blob.core.windows.net"),
              value.url.user == nil, value.url.password == nil,
              value.url.port == nil, value.url.fragment == nil else {
            throw JarvisChatClientError.invalidResponse
        }
        return value.url
    }

    /// The content type the upload route expects for this file name, or nil when it does not take the type.
    public static func uploadContentType(forFileName fileName: String) -> String? {
        let fileExtension = fileExtension(of: basename(of: fileName))
        return imageContentTypes[fileExtension] ?? documentContentTypes[fileExtension]
    }

    /// Whether the upload route takes this file: its types, name rules and size limits.
    public static func acceptsUpload(_ upload: ChatAttachmentUpload) -> Bool {
        let basename = basename(of: upload.fileName)
        let fileExtension = fileExtension(of: basename)
        let typeMatches = upload.contentType == uploadContentType(forFileName: basename) ||
            fileExtension == "md" && upload.contentType == "text/plain" ||
            fileExtension == "csv" && upload.contentType == "application/csv"
        let maximumBytes = imageContentTypes[fileExtension] == nil
            ? ChatAttachmentLimits.maximumFileBytes
            : ChatAttachmentLimits.maximumImageBytes
        return !upload.data.isEmpty && upload.data.count <= maximumBytes &&
            !basename.isEmpty && basename.unicodeScalars.count <= 255 &&
            !upload.fileName.contains("\r") && !upload.fileName.contains("\n") &&
            typeMatches
    }

    private static func basename(of fileName: String) -> String {
        let normalized = fileName.replacingOccurrences(of: "\\", with: "/")
        return normalized.split(separator: "/", omittingEmptySubsequences: false).last.map(String.init) ?? ""
    }

    private static func fileExtension(of basename: String) -> String {
        basename.split(separator: ".", omittingEmptySubsequences: false).last?.lowercased() ?? ""
    }

    public func uploadAttachment(_ upload: ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor {
        guard Self.acceptsUpload(upload) else { throw JarvisChatClientError.invalidUpload }

        let boundary = "JarvisBoundary-\(UUID().uuidString)"
        var body = Data()
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(Self.quotedFilename(upload.fileName))\"\r\n".utf8))
        body.append(Data("Content-Type: \(upload.contentType)\r\n\r\n".utf8))
        body.append(upload.data)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))

        let response = try await client.performAuthenticatedRequest(
            method: .post,
            path: ["conversation", "attachments"],
            headers: ["Accept": "application/json"],
            body: body,
            contentType: "multipart/form-data; boundary=\(boundary)",
            idempotent: false
        )
        guard response.statusCode == 201,
              let attachment = try? JSONDecoder().decode(ChatAttachmentDescriptor.self, from: response.body),
              Self.validUUID(attachment.id),
              attachment.size > 0,
              attachment.size <= ChatAttachmentLimits.maximumFileBytes else {
            throw JarvisChatClientError.invalidResponse
        }
        return attachment
    }

    private func eventStream(
        from response: HTTPStreamResponse,
        sessionId: String,
        messageId initialMessageId: String? = nil
    ) -> AsyncThrowingStream<ChatEvent, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var response = response
                var acceptedMessageId = initialMessageId
                var previouslyReceived: [ServerSentEvent] = []
                var replayIndex = 0
                var isReplayConnection = false
                var receivedDone = false
                var disconnectedSince: Duration?

                func emit(_ event: ServerSentEvent) throws -> Bool {
                    if isReplayConnection {
                        if replayIndex < previouslyReceived.count {
                            guard event == previouslyReceived[replayIndex] else {
                                throw JarvisChatClientError.invalidResponse
                            }
                            replayIndex += 1
                            return false
                        }
                        isReplayConnection = false
                    }

                    let chatEvent: ChatEvent
                    do {
                        chatEvent = try Self.decode(event: event, sessionId: sessionId)
                    } catch let error as JarvisChatClientError {
                        throw error
                    } catch {
                        throw JarvisChatClientError.invalidResponse
                    }
                    if case .error(let failure) = chatEvent {
                        throw JarvisChatClientError.serverEvent(code: failure.code, message: failure.message)
                    }
                    if case .user(let message) = chatEvent, acceptedMessageId == nil { acceptedMessageId = message.id }
                    disconnectedSince = nil
                    previouslyReceived.append(event)
                    continuation.yield(chatEvent)
                    if case .done = chatEvent { return true }
                    return false
                }

                do {
                    while !receivedDone {
                        var parser = SSEParser()
                        var receivedBytes = 0
                        do {
                            for try await chunk in response.body {
                                try Task.checkCancellation()
                                receivedBytes += chunk.count
                                guard receivedBytes <= Self.maximumStreamBytes else {
                                    throw JarvisChatClientError.responseTooLarge
                                }
                                for event in parser.append(chunk) {
                                    if try emit(event) {
                                        receivedDone = true
                                        break
                                    }
                                }
                                if receivedDone { break }
                            }
                            if !receivedDone {
                                // `finish` returns only a frame the stream ended inside. One that cannot be read was cut
                                // off, so the connection was lost rather than the reply invalid.
                                for event in parser.finish() {
                                    do {
                                        receivedDone = try emit(event)
                                    } catch JarvisChatClientError.invalidResponse {
                                        break
                                    }
                                }
                            }
                            if !receivedDone { throw JarvisChatClientError.streamEnded }
                        } catch {
                            let mappedError = Self.mappedStreamError(error)
                            guard let acceptedMessageId, Self.shouldReattach(after: mappedError) else {
                                throw mappedError
                            }
                            try Task.checkCancellation()
                            continuation.yield(.connectionState(.reconnecting))
                            if disconnectedSince == nil { disconnectedSince = await clock.now() }
                            let recoveryStart = disconnectedSince!
                            try await waitForNextAttempt(since: recoveryStart)
                            response = try await openReattachResponse(
                                sessionId: sessionId,
                                messageId: acceptedMessageId,
                                since: recoveryStart
                            )
                            continuation.yield(.connectionState(.connected))
                            replayIndex = 0
                            isReplayConnection = true
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.mappedStreamError(error))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    private func openReattachResponse(
        sessionId: String,
        messageId: String,
        since start: Duration
    ) async throws -> HTTPStreamResponse {
        var firstAttempt = true
        while true {
            if !firstAttempt, await clock.now() - start >= reattachPolicy.maximumDuration {
                throw JarvisChatClientError.reattachTimedOut
            }
            try Task.checkCancellation()
            firstAttempt = false
            do {
                return try await client.performChatStream(
                    method: .get,
                    path: ["conversation", "sessions", sessionId, "turns", messageId, "events"]
                )
            } catch let error as JarvisClientError {
                if case .httpStatus(404) = error { throw JarvisChatClientError.turnNotFound }
                guard Self.isRetryable(error) else { throw error }
                try await waitForNextAttempt(since: start)
            }
        }
    }

    private func waitForNextAttempt(since start: Duration) async throws {
        let elapsed = await clock.now() - start
        let remaining = reattachPolicy.maximumDuration - elapsed
        guard remaining > .zero else { throw JarvisChatClientError.reattachTimedOut }
        try await clock.sleep(for: min(reattachPolicy.retryInterval, remaining))
    }

    private func validateTurn(text: String, attachmentIds: [String], screenContext: String?) throws {
        guard (1...20_000).contains(text.utf16.count),
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw JarvisChatClientError.invalidTextLength
        }
        guard attachmentIds.count <= ChatAttachmentLimits.maximumCount else {
            throw JarvisChatClientError.tooManyAttachments
        }
        guard Set(attachmentIds).count == attachmentIds.count,
              attachmentIds.allSatisfy(Self.validUUID) else {
            throw JarvisChatClientError.invalidAttachmentIDs
        }
        if let screenContext,
           screenContext.utf16.count > 5_000 ||
           screenContext.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw JarvisChatClientError.invalidScreenContext
        }
    }

    private func encode<Value: Encodable>(_ value: Value) throws -> Data {
        do {
            return try JSONEncoder().encode(value)
        } catch {
            throw JarvisClientError.responseEncodingFailure
        }
    }

    private static func decode(event: ServerSentEvent, sessionId: String) throws -> ChatEvent {
        let data = Data(event.data.utf8)
        switch event.name {
        case "user":
            let message = try decodeMessage(data, expectedRole: .dan, sessionId: sessionId)
            return .user(message)
        case "delta":
            let payload = try JSONDecoder().decode(TextPayload.self, from: data)
            guard !payload.text.isEmpty else { throw JarvisChatClientError.invalidResponse }
            return .delta(text: payload.text)
        case "acknowledgment", "commentary":
            let payload = try JSONDecoder().decode(TextPayload.self, from: data)
            guard !payload.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  payload.text.unicodeScalars.count <= 500 else {
                throw JarvisChatClientError.invalidResponse
            }
            return event.name == "commentary" ? .commentary(text: payload.text) : .acknowledgment(text: payload.text)
        case "tool_activity":
            return .toolActivity(try JSONDecoder().decode(ChatToolActivity.self, from: data))
        case "progress":
            return .progress(try JSONDecoder().decode(ChatProgress.self, from: data))
        case "food_invitation":
            let value = try JSONDecoder().decode(JSONValue.self, from: data)
            if case .null = value { return .foodInvitation(nil) }
            let invitation = try JSONDecoder().decode(ChatFoodInvitation.self, from: data)
            guard invitation.id.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
                  !invitation.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  invitation.summary.utf16.count <= 4_000,
                  !invitation.expiresAt.isEmpty else {
                throw JarvisChatClientError.invalidResponse
            }
            return .foodInvitation(invitation)
        case "continued":
            return .continued(try decodeMessage(data, expectedRole: .jarvis, sessionId: sessionId))
        case "interrupted":
            return .interrupted(try decodeMessage(data, expectedRole: .jarvis, sessionId: sessionId))
        case "superseded":
            let payload = try JSONDecoder().decode(SupersededPayload.self, from: data)
            guard validID(payload.messageId) else { throw JarvisChatClientError.invalidResponse }
            return .superseded(messageID: payload.messageId)
        case "done":
            return .done(try decodeMessage(data, expectedRole: .jarvis, sessionId: sessionId))
        case "error":
            guard let failure = try? JSONDecoder().decode(ChatTurnFailure.self, from: data) else {
                throw JarvisChatClientError.invalidResponse
            }
            return .error(failure)
        default:
            return .unknown(name: event.name, data: event.data)
        }
    }

    private static func decodeMessage(
        _ data: Data,
        expectedRole: ConversationRole,
        sessionId: String
    ) throws -> ChatMessage {
        guard let message = try? JSONDecoder().decode(ChatMessage.self, from: data),
              validID(message.id),
              message.sessionId == sessionId,
              message.role == expectedRole else {
            throw JarvisChatClientError.invalidResponse
        }
        return message
    }

    private static func isRetryable(_ error: JarvisClientError) -> Bool {
        switch error {
        case .networkFailure, .timedOut, .serviceUnavailable, .rateLimited:
            return true
        case .httpStatus(let status):
            return (500...599).contains(status)
        default:
            return false
        }
    }

    private static func shouldReattach(after error: any Error) -> Bool {
        if error as? JarvisChatClientError == .streamEnded { return true }
        guard let error = error as? JarvisClientError else { return false }
        return isRetryable(error)
    }

    private static func mappedStreamError(_ error: any Error) -> any Error {
        if error is CancellationError { return CancellationError() }
        if let error = error as? JarvisChatClientError { return error }
        if let error = error as? JarvisClientError { return error }
        if let failure = error as? HTTPTransportFailure {
            switch failure {
            case .network:
                return JarvisClientError.networkFailure
            case .timedOut:
                return JarvisClientError.timedOut
            }
        }
        return JarvisClientError.networkFailure
    }

    private static func validID(_ value: String) -> Bool {
        StoredMessageID.isValid(value)
    }

    /// Reads a refusal body, at most 16 KiB. An unreadable or oversized body yields empty data, so the caller treats the
    /// 409 as one it does not recognise.
    private static func readBoundedBody(_ response: HTTPStreamResponse) async throws -> Data {
        var data = Data()
        do {
            for try await chunk in response.body {
                data.append(chunk)
                if data.count > 16 * 1024 { return Data() }
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            return Data()
        }
        return data
    }

    private static func refusalCode(from data: Data) -> String? {
        guard data.count <= 16 * 1024 else { return nil }
        return (try? JSONDecoder().decode(DraftAlreadySentBody.self, from: data))?.code
    }

    static func homeFollowUpRefusal(from data: Data, status: Int) -> ChatHomeFollowUpRefusal? {
        guard data.count <= 16 * 1024,
              let body = try? JSONDecoder().decode(PiFailureBody.self, from: data),
              let refusal = body.error.flatMap(ChatHomeFollowUpRefusal.init(rawValue:))
        else { return nil }
        let expected = switch refusal {
        case .stale: 409
        case .unavailable: 503
        case .unsupported: 400
        }
        return status == expected ? refusal : nil
    }

    /// Decodes a `draft_already_sent` refusal for the exact revision this request carried. Anything else, including a
    /// refusal for another revision or session or one sent without a revision, is not recognised and returns nil.
    ///
    /// A refusal tagged `superseded_composite` is the one shape whose sent revision lies below the refused one. It is
    /// recognised only with a newer current revision and without a stored message or turn, because nothing was stored.
    /// The message it may name for the older send is never read. Any other `reason` keeps the plain rules.
    static func draftRefusal(from data: Data, sessionId: String, requestedRevision: Int?) -> DraftAlreadySent? {
        guard let requestedRevision, data.count <= 16 * 1024,
              let body = try? JSONDecoder().decode(DraftAlreadySentBody.self, from: data),
              body.code == "draft_already_sent",
              let revision = body.draftRevision, revision == requestedRevision, revision >= 1,
              let sent = body.sentRevision, (1...2_147_483_646).contains(sent)
        else { return nil }
        if let echoed = body.sessionId, echoed != sessionId { return nil }
        if sent < revision {
            guard body.reason == "superseded_composite",
                  let current = body.currentRevision, current > revision, current <= 2_147_483_647,
                  body.messageId == nil, body.turnId == nil
            else { return nil }
            return DraftAlreadySent(
                draftRevision: revision, sentRevision: sent, sessionId: sessionId, currentRevision: current
            )
        }
        var messageId: String?
        if let value = body.messageId {
            // The server names the stored message only for the revision it sent.
            guard validID(value), revision == sent else { return nil }
            messageId = value
        }
        var turnId: String?
        if let value = body.turnId {
            guard let messageId, value == messageId else { return nil }
            turnId = value
        }
        return DraftAlreadySent(
            draftRevision: revision, sentRevision: sent, messageId: messageId, sessionId: sessionId, turnId: turnId
        )
    }

    /// Decodes the server's answer about a press it already holds (HTTP 409, `submission_received` or
    /// `submission_conflict`) for the id this request carried. Anything else, including an answer for another id, a
    /// request sent without an id, an unknown kind or a receipt that contradicts itself, is not recognised and returns
    /// nil, so the 409 keeps the meaning it had before the id existed. The conversation the answer names is carried
    /// as is: whether it is the conversation the press was posted for is the press's check, not the route's.
    static func submissionAnswer(from data: Data, sentID: ChatSubmissionID?) -> JarvisChatClientError? {
        guard let sentID, data.count <= 16 * 1024,
              let body = try? JSONDecoder().decode(SubmissionAnswerBody.self, from: data),
              sentID.matches(body.submissionId)
        else { return nil }
        switch body.code {
        case "submission_conflict":
            return .submissionConflict(sentID)
        case "submission_received":
            guard let rawKind = body.kind, let kind = ChatSubmissionReceipt.Kind(rawValue: rawKind),
                  let sessionId = body.sessionId, validID(sessionId),
                  let messageId = body.messageId, validID(messageId),
                  let sourceTurnId = body.sourceTurnId, validID(sourceTurnId)
            else { return nil }
            if kind == .turn, sourceTurnId != messageId { return nil }
            if let turnId = body.turnId, !(validID(turnId) && turnId == sourceTurnId) { return nil }
            return .submissionReceived(ChatSubmissionReceipt(
                submissionID: sentID, kind: kind, sessionID: sessionId, messageID: messageId,
                sourceTurnID: sourceTurnId, turnID: body.turnId
            ))
        default:
            return nil
        }
    }

    private static func validUUID(_ value: String) -> Bool {
        value.range(
            of: #"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil
    }

    private static func quotedFilename(_ value: String) -> String {
        value.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
    }
}

private struct SessionRequest: Encodable {
    let channel: String
    let runtimeTest: ChatRuntimeTest?
}

private struct SendTurnRequest: Encodable {
    struct HomeRef: Encodable {
        let id: String
        let revision: String
    }

    let text: String
    let attachmentIds: [String]?
    let screenContext: String?
    let visualContext: ChatVisualContext?
    let draftRevision: Int?
    let submissionId: String?
    let notificationQuestionId: String?
    let homeBriefingRef: HomeRef?
    let mailSelection: JarvisMailSelection?
    let mailSurface: String?
}

private struct PiFailureBody: Decodable {
    let error: String?
    let code: String?
}

private struct SubmissionAnswerBody: Decodable {
    let code: String?
    let submissionId: String?
    let kind: String?
    let sessionId: String?
    let messageId: String?
    let sourceTurnId: String?
    let turnId: String?
}

private struct DraftAlreadySentBody: Decodable {
    let code: String?
    let draftRevision: Int?
    let sentRevision: Int?
    let messageId: String?
    let sessionId: String?
    let turnId: String?
    let reason: String?
    let currentRevision: Int?
}

private struct SteerTurnRequest: Encodable {
    let draftRevision: Int?
    let text: String
    let submissionId: String?
}

private struct ActiveTurnsResponse: Decodable {
    let turns: [ActiveChatTurn]
}

private struct CancelTurnResponse: Decodable {
    let cancelled: Bool
}

private struct TextPayload: Decodable {
    let text: String
}

private struct SupersededPayload: Decodable {
    let messageId: String
}
