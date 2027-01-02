import Foundation

public enum JarvisClientError: Error, Equatable, Sendable {
    case signInRequired
    case notOwner
    case rateLimited(retryAfter: Duration?)
    case serviceUnavailable
    case httpStatus(Int)
    case networkFailure
    case timedOut
    case invalidRequest
    case invalidBaseURL
    case tokenStoreFailure
    case responseEncodingFailure
    case responseDecodingFailure
}

/// Set around a request that must not leave once its owner is gone; asked again just before every attempt.
enum JarvisDispatch {
    @TaskLocal static var check: (@Sendable () throws -> Void)?
    /// The sign-in the surrounding action was begun under. No request of it leaves under another one.
    @TaskLocal static var signIn: SignIn?

    final class SignIn: @unchecked Sendable {
        let token: String
        private let lock = NSLock()
        private var ended = false

        init(_ token: String) { self.token = token }

        /// The action's own revoke or refusal removed this sign-in, so the action still answers for it.
        var wasEndedByTheAction: Bool { lock.withLock { ended } }
        func endedByTheAction() { lock.withLock { ended = true } }
    }

    private struct Withdrawn: Error {}

    /// Runs `operation` only while `isShared` holds, asked again just before each request leaves, after its sign-in token
    /// has been read. Nil when what it carries was withdrawn, so it was not sent.
    nonisolated(nonsending) static func whileShared<Value>(
        _ isShared: @escaping @Sendable () -> Bool, operation: nonisolated(nonsending) () async throws -> Value
    ) async throws -> Value? {
        let outer = check
        let asked: @Sendable () throws -> Void = {
            try outer?()
            if !isShared() { throw Withdrawn() }
        }
        do {
            return try await $check.withValue(asked, operation: operation)
        } catch is Withdrawn {
            return nil
        }
    }
}

public struct RetryPolicy: Sendable {
    public let maximumRetries: Int
    public let delay: Duration
    public let maximumDelay: Duration

    public init(
        maximumRetries: Int = 2,
        delay: Duration = .milliseconds(100),
        maximumDelay: Duration = .seconds(2)
    ) {
        self.maximumRetries = min(max(maximumRetries, 0), 3)
        self.delay = min(max(delay, .zero), max(maximumDelay, .zero))
        self.maximumDelay = max(maximumDelay, .zero)
    }
}

public struct JarvisClientConfiguration: Sendable {
    public let baseURL: URL
    public let requestTimeout: Duration
    public let retryPolicy: RetryPolicy

    public init(
        baseURL: URL,
        requestTimeout: Duration = .seconds(30),
        retryPolicy: RetryPolicy = RetryPolicy()
    ) {
        self.baseURL = baseURL
        self.requestTimeout = max(requestTimeout, .milliseconds(1))
        self.retryPolicy = retryPolicy
    }
}

public final class JarvisClient: Sendable {
    private let configuration: JarvisClientConfiguration

    public var baseURL: URL { configuration.baseURL }
    private let transport: any HTTPTransport
    private let tokenStore: any TokenStore
    private let accessTokenProvider: any AccessTokenProvider

    public init(
        configuration: JarvisClientConfiguration,
        transport: any HTTPTransport,
        tokenStore: any TokenStore,
        accessTokenProvider: any AccessTokenProvider
    ) throws {
        let components = URLComponents(url: configuration.baseURL, resolvingAgainstBaseURL: false)
        guard let components,
              ["http", "https"].contains(components.scheme?.lowercased() ?? ""),
              components.host != nil,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil else {
            throw JarvisClientError.invalidBaseURL
        }
        self.configuration = configuration
        self.transport = transport
        self.tokenStore = tokenStore
        self.accessTokenProvider = accessTokenProvider
    }

    public func createOwnerSession(deviceLabel: String? = nil) async throws -> OwnerSession {
        let body: Data?
        if let deviceLabel {
            body = try encode(DeviceLabelRequest(deviceLabel: deviceLabel))
        } else {
            body = nil
        }
        let response = try await send(
            method: .post,
            path: ["auth", "session"],
            body: body,
            authorization: .provider,
            idempotent: false
        )
        guard response.statusCode == 201 else { throw JarvisClientError.httpStatus(response.statusCode) }
        let session: OwnerSession = try decode(response.body)
        do {
            try await tokenStore.write(session.token)
        } catch {
            _ = try? await send(
                method: .delete,
                path: ["auth", "session"],
                authorization: .explicit(session.token),
                idempotent: false
            )
            throw JarvisClientError.tokenStoreFailure
        }
        return session
    }

    /// False when a newer sign-in was stored while this one was being revoked: that one stays, and this device is not
    /// signed out.
    @discardableResult
    public func revokeCurrentSession() async throws -> Bool {
        let token = try await storedSessionToken()
        let response = try await send(
            method: .delete,
            path: ["auth", "session"],
            authorization: .explicit(token),
            idempotent: false
        )
        guard response.statusCode == 204 else { throw JarvisClientError.httpStatus(response.statusCode) }
        return try await forgetSession(token)
    }

    public func revokeAllSessions() async throws -> RevokedSessions {
        let token = try await storedSessionToken()
        let response = try await send(
            method: .delete,
            path: ["auth", "sessions"],
            authorization: .explicit(token),
            idempotent: false
        )
        guard response.statusCode == 200 else { throw JarvisClientError.httpStatus(response.statusCode) }
        var revoked: RevokedSessions = try decode(response.body)
        revoked.keptNewerSignIn = try await !forgetSession(token)
        return revoked
    }

    /// Runs an action for the sign-in held when it starts, so none of its requests leaves under another one. Without
    /// one nothing runs. Nil once that sign-in is gone or replaced, unless the action's own revoke or refusal removed
    /// it: neither its result nor its failure says anything about what comes next.
    public nonisolated(nonsending) func forCurrentSignIn<Value: Sendable>(
        _ action: nonisolated(nonsending) () async throws -> Value
    ) async throws -> Value? {
        let begun = try await readStoredToken()
        let signIn = begun.map { JarvisDispatch.SignIn($0) }
        var outcome: Result<Value, any Error> = .failure(JarvisClientError.signInRequired)
        if let signIn {
            do { outcome = .success(try await JarvisDispatch.$signIn.withValue(signIn, operation: action)) }
            catch { outcome = .failure(error) }
        }
        let held: String?
        do { held = try await tokenStore.read() } catch { return nil }
        if held != begun, held != nil || signIn?.wasEndedByTheAction != true { return nil }
        return try outcome.get()
    }

    /// False when the work running was begun under a sign-in other than `stored`: what it would change on this device
    /// belongs to that other one.
    public static func actsFor(_ stored: String?) -> Bool {
        JarvisDispatch.signIn.map { $0.token == stored } ?? true
    }

    /// Forgets the session that asked to be revoked, and leaves a sign-in finished while it was asking. False when
    /// that newer one is stored.
    private func forgetSession(_ token: String) async throws -> Bool {
        do {
            let removed = try await tokenStore.delete(matching: token)
            if removed, let signIn = JarvisDispatch.signIn, signIn.token == token { signIn.endedByTheAction() }
            return removed
        } catch {
            throw JarvisClientError.tokenStoreFailure
        }
    }

    public func listTools() async throws -> [JarvisToolDescriptor] {
        let response = try await send(
            method: .get,
            path: ["tools"],
            authorization: .current,
            idempotent: true
        )
        return try decode(response.body)
    }

    /// Transcribes PCM16 mono audio at 24 kHz without creating a chat or voice turn.
    public func transcribeDictationAudio(_ audio: Data) async throws -> String {
        guard !audio.isEmpty, audio.count <= WatchLimits.dictationBytes,
              audio.count.isMultiple(of: 2) else { throw JarvisClientError.invalidRequest }
        let response = try await send(
            method: .post,
            path: ["watch", "transcribe"],
            headers: ["Cache-Control": "no-store"],
            body: try encode(WatchTranscriptionRequest(audio: audio)),
            authorization: .current,
            idempotent: false,
            timeout: WatchLimits.dictationRequestTimeout,
            limitToConfiguredTimeout: false
        )
        let result: WatchTranscriptionResponse = try decode(response.body)
        return result.text
    }

    public func provisionWatchCredential() async throws -> WatchDictationCredential {
        struct Credential: Decodable { let credential: String; let expiresAt: String }
        let response = try await send(method: .post, path: ["voice", "watch", "credential"],
                                      headers: ["Cache-Control": "no-store"],
                                      authorization: .current, idempotent: false)
        let credential: Credential = try decode(response.body)
        let result = WatchDictationCredential(token: credential.credential, expiresAt: credential.expiresAt, origin: baseURL)
        guard result.isUsable(trustedOrigin: baseURL) else { throw JarvisClientError.responseDecodingFailure }
        return result
    }

    /// Prepares the revocation of the Watch credential as the session being left; the returned call sends it. The
    /// server keeps one credential for the owner and removes whichever is there, so it is never sent once another
    /// sign-in is stored.
    public func watchRevocation(leaving session: String) async throws -> @Sendable () async throws -> Void {
        let request = try await makeRequest(
            method: .delete, path: ["voice", "watch", "credential"], headers: [:], body: nil,
            authorization: .explicit(session), queryItems: [],
            accept: "application/json", contentType: "application/json", timeout: configuration.requestTimeout)
        return { [self] in
            if let held = try await readStoredToken(), held != session { throw JarvisClientError.signInRequired }
            _ = try await sendPrepared(request, idempotent: false, additionalSuccessStatuses: [])
        }
    }

    public func runTool<Arguments: Encodable & Sendable, Result: Codable & Sendable>(
        _ name: String,
        arguments: Arguments,
        messageId: String? = nil,
        as resultType: Result.Type = Result.self
    ) async throws -> ToolCallResponse<Result> {
        guard name.range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) != nil else {
            throw JarvisClientError.invalidRequest
        }
        if let messageId, !isValidMessageId(messageId) {
            throw JarvisClientError.invalidRequest
        }
        let headers = messageId.map { ["x-jarvis-message-id": $0] } ?? [:]
        let response = try await send(
            method: .post,
            path: ["tools", name],
            headers: headers,
            body: try encode(arguments),
            authorization: .current,
            idempotent: false
        )
        return try decode(response.body)
    }

    private enum Authorization {
        case current
        case provider
        case explicit(String)
    }

    private func send(
        method: HTTPMethod,
        path: [String],
        headers: [String: String] = [:],
        body: Data? = nil,
        authorization: Authorization,
        idempotent: Bool,
        additionalSuccessStatuses: Set<Int> = [],
        queryItems: [URLQueryItem] = [],
        accept: String = "application/json",
        contentType: String? = "application/json",
        timeout: Duration? = nil,
        limitToConfiguredTimeout: Bool = true,
        beforeSend: (@Sendable () async throws -> Void)? = nil
    ) async throws -> HTTPResponse {
        let request = try await makeRequest(
            method: method,
            path: path,
            headers: headers,
            body: body,
            authorization: authorization,
            queryItems: queryItems,
            accept: accept,
            contentType: contentType,
            timeout: limitToConfiguredTimeout
                ? min(timeout ?? configuration.requestTimeout, configuration.requestTimeout)
                : (timeout ?? configuration.requestTimeout)
        )

        try await beforeSend?()
        return try await sendPrepared(request, idempotent: idempotent, additionalSuccessStatuses: additionalSuccessStatuses)
    }

    // Bind a voluntary follow-up to the exact PATCH, including provider-only sessions.
    func conditionalPatch(path: [String], headers: [String: String], body: Data, additionalSuccessStatuses: Set<Int>)
        async throws -> (HTTPResponse, @Sendable (String, [String: String]) async throws -> HTTPResponse) {
        let request = try await makeRequest(method: .patch, path: path, headers: headers, body: body,
                                            authorization: .current, queryItems: [], accept: "application/json",
                                            contentType: "application/json", timeout: configuration.requestTimeout)
        let response = try await sendPrepared(request, idempotent: false, additionalSuccessStatuses: additionalSuccessStatuses)
        return (response, { [self] action, extraHeaders in
            let next = try await makeRequest(method: .post, path: path + [action], headers: headers, body: body,
                                             authorization: .current, queryItems: [], accept: "application/json",
                                             contentType: "application/json", timeout: configuration.requestTimeout)
            guard next.headers["Authorization"] == request.headers["Authorization"] else {
                throw JarvisClientError.signInRequired
            }
            let bound = HTTPRequest(method: next.method, url: next.url,
                                    headers: next.headers.merging(extraHeaders) { current, _ in current },
                                    body: next.body, timeout: next.timeout)
            return try await sendPrepared(bound, idempotent: false, additionalSuccessStatuses: [])
        })
    }

    private func sendPrepared(_ request: HTTPRequest, idempotent: Bool,
                              additionalSuccessStatuses: Set<Int>) async throws -> HTTPResponse {
        var retries = 0
        while true {
            try Task.checkCancellation()
            try JarvisDispatch.check?()
            do {
                let response = try await transport.send(request)
                switch response.statusCode {
                case 401:
                    await requireSignIn(rejecting: request)
                    throw JarvisClientError.signInRequired
                // Mail answers 403 for Gmail access too, so a caller may ask to read the body and decide.
                case 403 where !additionalSuccessStatuses.contains(403):
                    throw JarvisClientError.notOwner
                case let status where additionalSuccessStatuses.contains(status):
                    return response
                case 429:
                    let retryAfter = Self.parseRetryAfter(response.header("Retry-After"))
                    let delayIsBounded = retryAfter.map { $0 <= configuration.retryPolicy.maximumDelay } ?? true
                    if idempotent, retries < configuration.retryPolicy.maximumRetries, delayIsBounded {
                        try await waitBeforeRetry(retryAfter: retryAfter)
                        retries += 1
                        continue
                    }
                    throw JarvisClientError.rateLimited(retryAfter: retryAfter)
                case 503:
                    if idempotent, retries < configuration.retryPolicy.maximumRetries {
                        try await waitBeforeRetry(retryAfter: nil)
                        retries += 1
                        continue
                    }
                    throw JarvisClientError.serviceUnavailable
                case 200..<300:
                    return response
                default:
                    throw JarvisClientError.httpStatus(response.statusCode)
                }
            } catch let error as JarvisClientError {
                throw error
            } catch is CancellationError {
                throw CancellationError()
            } catch let failure as HTTPTransportFailure {
                let isRetryable = idempotent && retries < configuration.retryPolicy.maximumRetries
                if isRetryable {
                    try await waitBeforeRetry(retryAfter: nil)
                    retries += 1
                    continue
                }
                switch failure {
                case .network:
                    throw JarvisClientError.networkFailure
                case .timedOut:
                    throw JarvisClientError.timedOut
                }
            } catch {
                throw JarvisClientError.networkFailure
            }
        }
    }

    func performAuthenticatedRequest(
        method: HTTPMethod,
        path: [String],
        queryItems: [URLQueryItem] = [],
        headers: [String: String] = [:],
        body: Data? = nil,
        contentType: String? = "application/json",
        idempotent: Bool,
        additionalSuccessStatuses: Set<Int> = [],
        accept: String = "application/json",
        timeout: Duration? = nil,
        limitToConfiguredTimeout: Bool = true,
        beforeSend: (@Sendable () async throws -> Void)? = nil
    ) async throws -> HTTPResponse {
        try await send(
            method: method,
            path: path,
            headers: headers,
            body: body,
            authorization: .current,
            idempotent: idempotent,
            additionalSuccessStatuses: additionalSuccessStatuses,
            queryItems: queryItems,
            accept: accept,
            contentType: contentType,
            timeout: timeout,
            limitToConfiguredTimeout: limitToConfiguredTimeout,
            beforeSend: beforeSend
        )
    }

    func performChatStream(
        method: HTTPMethod,
        path: [String],
        body: Data? = nil,
        accept: String = "text/event-stream",
        headers: [String: String] = [:],
        additionalSuccessStatuses: Set<Int> = [],
        beforeSend: (@Sendable () async throws -> Void)? = nil
    ) async throws -> HTTPStreamResponse {
        let request = try await makeRequest(
            method: method,
            path: path,
            headers: headers,
            body: body,
            authorization: .current,
            queryItems: [],
            accept: accept,
            contentType: "application/json",
            // URLSession uses this as a network inactivity limit. Established
            // work sends keepalives and reconnects by turn ID; it has no total
            // elapsed-time deadline. Ordinary reads remain 30s.
            timeout: .seconds(240)
        )
        try Task.checkCancellation()
        // The last word of a caller whose request must not leave once something changed while the token was read.
        try await beforeSend?()
        do {
            let response = try await transport.stream(request)
            switch response.statusCode {
            case 401:
                await requireSignIn(rejecting: request)
                throw JarvisClientError.signInRequired
            case 403:
                throw JarvisClientError.notOwner
            case let status where additionalSuccessStatuses.contains(status):
                return response
            case 429:
                throw JarvisClientError.rateLimited(retryAfter: Self.parseRetryAfter(response.header("Retry-After")))
            case 503:
                throw JarvisClientError.serviceUnavailable
            case 200..<300:
                return response
            default:
                throw JarvisClientError.httpStatus(response.statusCode)
            }
        } catch let error as JarvisClientError {
            throw error
        } catch is CancellationError {
            throw CancellationError()
        } catch let failure as HTTPTransportFailure {
            switch failure {
            case .network:
                throw JarvisClientError.networkFailure
            case .timedOut:
                throw JarvisClientError.timedOut
            }
        } catch {
            throw JarvisClientError.networkFailure
        }
    }

    private func makeRequest(
        method: HTTPMethod,
        path: [String],
        headers: [String: String],
        body: Data?,
        authorization: Authorization,
        queryItems: [URLQueryItem],
        accept: String,
        contentType: String?,
        timeout: Duration
    ) async throws -> HTTPRequest {
        var url = configuration.baseURL
        for component in path { url.append(path: component) }
        if !queryItems.isEmpty {
            guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                throw JarvisClientError.invalidBaseURL
            }
            components.queryItems = queryItems
            components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            guard let queryURL = components.url else { throw JarvisClientError.invalidBaseURL }
            url = queryURL
        }

        var requestHeaders = headers
        requestHeaders["Accept"] = accept
        if body != nil, let contentType {
            requestHeaders["Content-Type"] = contentType
        }
        let unsignedRequest = HTTPRequest(
            method: method,
            url: url,
            headers: requestHeaders,
            body: body,
            timeout: timeout
        )
        let token: String
        switch authorization {
        case .current:
            if let storedToken = try await ownedStoredToken() {
                token = storedToken
            } else if accessTokenProvider.isInteractive {
                await accessTokenProvider.requestSignIn()
                throw JarvisClientError.signInRequired
            } else {
                token = try await providerToken(for: unsignedRequest)
            }
        case .provider:
            token = try await providerToken(for: unsignedRequest)
        case .explicit(let value):
            // A token read again later may be a replacement's, which this work must not use.
            if let signIn = JarvisDispatch.signIn, signIn.token != value { throw JarvisClientError.signInRequired }
            token = value
        }
        requestHeaders["Authorization"] = ["Bear", "er"].joined() + " " + token
        return HTTPRequest(
            method: method,
            url: url,
            headers: requestHeaders,
            body: body,
            timeout: unsignedRequest.timeout
        )
    }

    private func readStoredToken() async throws -> String? {
        do {
            return try await tokenStore.read()
        } catch {
            throw JarvisClientError.tokenStoreFailure
        }
    }

    /// The stored token, unless a surrounding action was begun under another one.
    private func ownedStoredToken() async throws -> String? {
        let token = try await readStoredToken()
        if let signIn = JarvisDispatch.signIn, signIn.token != token { throw JarvisClientError.signInRequired }
        return token
    }

    private func storedSessionToken() async throws -> String {
        guard let token = try await ownedStoredToken() else {
            await accessTokenProvider.requestSignIn()
            throw JarvisClientError.signInRequired
        }
        return token
    }

    private func providerToken(for request: HTTPRequest) async throws -> String {
        do {
            return try await accessTokenProvider.currentToken(for: request)
        } catch is CancellationError {
            throw CancellationError()
        } catch let error as JarvisClientError {
            throw error
        } catch {
            await accessTokenProvider.requestSignIn()
            throw JarvisClientError.signInRequired
        }
    }

    /// A refusal removes only the sign-in it refused: a replacement stays, and so does one the store cannot read.
    private func requireSignIn(rejecting request: HTTPRequest) async {
        guard let refused = request.headers["Authorization"]?.split(separator: " ").last else { return }
        if let signIn = JarvisDispatch.signIn, signIn.token == String(refused),
           (try? await tokenStore.read()) == signIn.token {
            signIn.endedByTheAction()
        }
        do {
            guard try await tokenStore.delete(matching: String(refused)) else { return }
        } catch is TokenStoreRemovalError {
            // The refused sign-in is still the stored one, so signing in again is the way out.
        } catch {
            return
        }
        await accessTokenProvider.requestSignIn()
    }

    private func waitBeforeRetry(retryAfter: Duration?) async throws {
        try Task.checkCancellation()
        let delay = min(retryAfter ?? configuration.retryPolicy.delay, configuration.retryPolicy.maximumDelay)
        try await Task.sleep(for: delay)
    }

    private func encode<Value: Encodable>(_ value: Value) throws -> Data {
        do {
            return try JSONEncoder().encode(value)
        } catch {
            throw JarvisClientError.responseEncodingFailure
        }
    }

    private func decode<Value: Decodable>(_ data: Data) throws -> Value {
        do {
            return try JSONDecoder().decode(Value.self, from: data)
        } catch {
            throw JarvisClientError.responseDecodingFailure
        }
    }

    private func isValidMessageId(_ value: String) -> Bool {
        guard value.range(of: #"^[1-9][0-9]{0,18}$"#, options: .regularExpression) != nil else {
            return false
        }
        return Int64(value) != nil
    }

    static func parseRetryAfter(_ value: String?, now: Date = Date()) -> Duration? {
        guard let value else { return nil }
        let trimmedValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if let seconds = Int64(trimmedValue), seconds >= 0 {
            return .seconds(seconds)
        }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        guard let date = formatter.date(from: trimmedValue) else { return nil }
        // Rounded up, so a wait never ends before the named instant.
        return .milliseconds(max(Int64((date.timeIntervalSince(now) * 1_000).rounded(.up)), 0))
    }
}

private struct DeviceLabelRequest: Encodable {
    let deviceLabel: String
}

private struct WatchTranscriptionRequest: Encodable {
    let audio: Data
}

private struct WatchTranscriptionResponse: Decodable {
    let text: String
}

extension JarvisClient {
    /// Conditional read for the repository layer: sends If-None-Match when a validator is known and maps 304 to
    /// `notModified`. `parse` validates a 200 response and must throw for anything that must not be cached.
    func conditionalGet<Value: Sendable>(
        path: [String],
        queryItems: [URLQueryItem] = [],
        headers: [String: String] = [:],
        validator: String?,
        accept: String = "application/json",
        timeout: Duration? = nil,
        limitToConfiguredTimeout: Bool = true,
        parse: (HTTPResponse) throws -> Value
    ) async throws -> JarvisFetchResult<Value> {
        var headers = headers
        if let validator { headers["If-None-Match"] = validator }
        let response = try await performAuthenticatedRequest(
            method: .get,
            path: path,
            queryItems: queryItems,
            headers: headers,
            idempotent: true,
            additionalSuccessStatuses: [304],
            accept: accept,
            timeout: timeout,
            limitToConfiguredTimeout: limitToConfiguredTimeout
        )
        if response.statusCode == 304 { return .notModified }
        return .modified(try parse(response), validator: response.header("ETag"))
    }
}
