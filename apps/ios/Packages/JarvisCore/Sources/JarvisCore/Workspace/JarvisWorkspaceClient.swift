import Foundation

public final class JarvisWorkspaceClient: Sendable {
    private static let maximumEventSize = 320 * 1024
    /// Tells the backend this client can pin and replay a delivered Voice HTML visual; it answers on
    /// `workspace-ready` with `htmlDelivery: true` and adds `delivery` to Voice HTML create and update commands.
    static let htmlDeliveryHeader = "x-jarvis-html-delivery"
    private static let maximumHTMLArtifactResponseSize = GeneratedViewLimits.htmlArtifactBytes + 128 * 1024

    private let client: JarvisClient
    private let policy: WorkspaceReconnectPolicy
    private let clock: any WorkspaceClock
    private let connection = WorkspaceConnectionState()
    private let streamOrderCounter = WorkspaceStreamOrderCounter()

    public init(
        client: JarvisClient,
        reconnectPolicy: WorkspaceReconnectPolicy = WorkspaceReconnectPolicy(),
        clock: any WorkspaceClock = ContinuousWorkspaceClock()
    ) {
        self.client = client
        self.policy = reconnectPolicy
        self.clock = clock
    }

    public func events() -> AsyncThrowingStream<WorkspaceEvent, any Error> {
        let streamOrder = streamOrderCounter.next()
        return AsyncThrowingStream { continuation in
            let task = Task {
                var attempt = 0
                do {
                    while !Task.isCancelled {
                        guard await connection.beginStream(order: streamOrder) else { break }
                        do {
                            let response = try await client.performChatStream(
                                method: .get,
                                path: ["now", "events"],
                                headers: [Self.htmlDeliveryHeader: "1"]
                            )
                            attempt = 0
                            try await consume(response, streamOrder: streamOrder, continuation: continuation)
                        } catch {
                            await connection.clear(forStreamOrder: streamOrder)
                            guard await connection.isCurrentStream(order: streamOrder) else { break }
                            guard Self.shouldReconnect(after: error) else { throw error }
                            continuation.yield(.connectionInterrupted)
                        }

                        guard !Task.isCancelled, await connection.isCurrentStream(order: streamOrder) else { break }
                        attempt += 1
                        do {
                            try await clock.sleep(for: policy.delay(afterAttempt: attempt))
                        } catch {
                            guard await connection.isCurrentStream(order: streamOrder) else { break }
                            throw error
                        }
                        guard !Task.isCancelled, await connection.isCurrentStream(order: streamOrder) else { break }
                    }
                    await connection.finishStream(order: streamOrder)
                    continuation.finish()
                } catch {
                    await connection.finishStream(order: streamOrder)
                    continuation.finish(throwing: error)
                }
            }
            Task {
                await self.connection.registerCanceller(forStreamOrder: streamOrder) {
                    task.cancel()
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
                Task { await self.connection.finishStream(order: streamOrder) }
            }
        }
    }

    public func register(_ snapshot: WorkspaceSnapshot, sessionId explicitSessionID: String? = nil) async throws {
        guard Self.valid(snapshot) else { throw JarvisWorkspaceClientError.invalidSnapshot }
        let sessionId = try await resolveSessionID(explicitSessionID)
        let body: Data
        do {
            body = try JSONEncoder().encode(WorkspaceRegisterRequest(
                sessionId: sessionId,
                windows: snapshot.windows,
                contextPanelOpen: snapshot.contextPanelOpen,
                device: snapshot.device
            ))
        } catch {
            throw JarvisClientError.responseEncodingFailure
        }
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .post,
                path: ["now", "workspace", "state"],
                body: body,
                idempotent: false
            )
            guard response.statusCode == 204 else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
        } catch let error as JarvisClientError {
            if case .httpStatus(400) = error {
                throw JarvisWorkspaceClientError.invalidSnapshot
            }
            if case .httpStatus(409) = error {
                await connection.clear(ifSessionID: sessionId)
                throw JarvisWorkspaceClientError.staleConnection
            }
            throw error
        }
    }

    /// Reads one saved HTML app. The request opts in to the server reporting its version (`includeVersion=1`), because
    /// a legacy reader's body must not change; a pinned read (`version=N`) is never answered with another version. A
    /// server that predates the opt-in and rejects it is asked again the legacy way.
    public func htmlArtifact(id: String, version: Int? = nil) async throws -> HtmlArtifact {
        guard Self.validArtifactID(id) else {
            throw JarvisWorkspaceClientError.invalidResponse
        }
        let artifact: HtmlArtifact
        do {
            artifact = try await fetchHTMLArtifact(id: id, version: version, includeVersion: true)
        } catch JarvisClientError.httpStatus(400) {
            artifact = try await fetchHTMLArtifact(id: id, version: version, includeVersion: false)
        }
        guard GeneratedHTMLAppRevision.servesRequestedVersion(version, answered: artifact.version) else {
            throw JarvisWorkspaceClientError.invalidResponse
        }
        return artifact
    }

    private func fetchHTMLArtifact(id: String, version: Int?, includeVersion: Bool) async throws -> HtmlArtifact {
        var queryItems = version.map { [URLQueryItem(name: "version", value: String($0))] } ?? []
        if includeVersion { queryItems.append(URLQueryItem(name: "includeVersion", value: "1")) }
        let response = try await client.performAuthenticatedRequest(
            method: .get,
            path: ["factory", "workspace-artifacts", "html", id],
            queryItems: queryItems,
            idempotent: true
        )
        guard response.statusCode == 200,
              response.body.count <= Self.maximumHTMLArtifactResponseSize,
              let artifact = try? JSONDecoder().decode(HtmlArtifact.self, from: response.body),
              artifact.id.caseInsensitiveCompare(id) == .orderedSame else {
            throw JarvisWorkspaceClientError.invalidResponse
        }
        return artifact
    }

    public func imageArtifactURL(id: String) async throws -> URL {
        struct ImageLocation: Decodable { let url: String; let trustedBlobHost: String? }
        guard Self.validArtifactID(id) else { throw JarvisWorkspaceClientError.invalidResponse }
        let response = try await client.performAuthenticatedRequest(
            method: .get, path: ["factory", "workspace-artifacts", "images", id], idempotent: true
        )
        guard response.statusCode == 200, response.body.count <= 8_192,
              let location = try? JSONDecoder().decode(ImageLocation.self, from: response.body),
              GeneratedImage.permitsURL(location.url, trustedBlobHost: location.trustedBlobHost),
              let url = URL(string: location.url) else { throw JarvisWorkspaceClientError.invalidResponse }
        return url
    }

    public func publishMapCard(
        lookupId: String,
        result: AppleMapsResult,
        jpeg: Data,
        expiresAt: Date,
        sessionId explicitSessionID: String? = nil
    ) async throws {
        struct Place: Encodable {
            let name: String, address: String
            let latitude: Double, longitude: Double
            let straightLineMeters: Double?, distanceMeters: Double?, travelSeconds: Double?
        }
        struct Payload: Encodable {
            let sessionId: String, jpeg: String
            let expiresAt: Double
            let places: [Place]
        }
        guard Self.validCommandID(lookupId), !result.places.isEmpty, result.places.count <= 3,
              jpeg.count <= 260_000, expiresAt > Date(),
              let sessionId = try? await resolveSessionID(explicitSessionID) else { return }
        let places = result.places.map {
            Place(name: String($0.name.prefix(300)), address: String($0.address.prefix(650)),
                  latitude: $0.latitude, longitude: $0.longitude, straightLineMeters: $0.straightLineMeters,
                  distanceMeters: $0.distanceMeters, travelSeconds: $0.travelSeconds)
        }
        let payload = Payload(sessionId: sessionId, jpeg: jpeg.base64EncodedString(),
                              expiresAt: expiresAt.timeIntervalSince1970 * 1_000, places: places)
        let response = try await client.performAuthenticatedRequest(
            method: .put, path: ["now", "workspace", "maps", lookupId],
            body: try JSONEncoder().encode(payload), idempotent: true, timeout: .seconds(6))
        guard response.statusCode == 204 else { throw JarvisWorkspaceClientError.invalidResponse }
    }

    /// Only this idempotent terminal receipt can be retried. A quick Cancel can arrive before
    /// the tool audit row commits. Neither a retry nor a reconnect ever reissues the draft.
    public func reportMessageDraft(_ receipt: JarvisMessageDraft.Receipt) async throws {
        let body = try JSONEncoder().encode(receipt)
        for delay in [0, 250, 1_000, 3_000] {
            if delay > 0 { try await clock.sleep(for: .milliseconds(delay)) }
            try Task.checkCancellation()
            let response = try await client.performAuthenticatedRequest(
                method: .post, path: ["now", "workspace", "messages", "receipt"],
                body: body, idempotent: true, additionalSuccessStatuses: [409], timeout: .seconds(5)
            )
            if response.statusCode == 204 { return }
            guard response.statusCode == 409 else { throw JarvisWorkspaceClientError.invalidResponse }
        }
        throw JarvisWorkspaceClientError.commandNoLongerPending
    }

    public func acknowledge(
        commandId: String,
        expiresAtMilliseconds: Int64,
        applied: Bool,
        outcome: WorkspaceCommandOutcome? = nil,
        reason: String? = nil,
        mapReceipt: WorkspaceMapReceipt? = nil,
        locationReceipt: WorkspaceLocationReceipt? = nil,
        sessionId explicitSessionID: String? = nil
    ) async throws {
        guard Self.validCommandID(commandId),
              expiresAtMilliseconds > 0,
              reason.map(Self.validReason) ?? true,
              locationReceipt == nil || (applied && outcome == nil && reason == nil && mapReceipt == nil) else {
            throw JarvisWorkspaceClientError.invalidAcknowledgement
        }
        let sessionId = try await resolveSessionID(explicitSessionID)
        let now = await clock.now()
        let remainingMilliseconds = Double(expiresAtMilliseconds) - now.timeIntervalSince1970 * 1_000
        guard remainingMilliseconds >= 1,
              remainingMilliseconds.isFinite,
              remainingMilliseconds < Double(Int64.max) else {
            throw JarvisWorkspaceClientError.acknowledgementExpired
        }
        let requestTimeout = Duration.milliseconds(Int64(remainingMilliseconds.rounded(.down)))
        let body: Data
        do {
            body = try JSONEncoder().encode(WorkspaceAcknowledgementRequest(
                sessionId: sessionId,
                applied: applied,
                outcome: outcome,
                reason: reason,
                mapReceipt: mapReceipt,
                locationReceipt: locationReceipt
            ))
        } catch {
            throw JarvisClientError.responseEncodingFailure
        }
        do {
            let response = try await client.performAuthenticatedRequest(
                method: .post,
                path: ["now", "workspace", "commands", commandId, "ack"],
                body: body,
                idempotent: false,
                timeout: requestTimeout
            )
            guard response.statusCode == 204 else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
        } catch let error as JarvisClientError {
            if case .httpStatus(404) = error {
                throw JarvisWorkspaceClientError.commandNoLongerPending
            }
            if case .httpStatus(409) = error {
                await connection.clear(ifSessionID: sessionId)
                throw JarvisWorkspaceClientError.staleConnection
            }
            throw error
        }
    }

    private func resolveSessionID(_ explicitSessionID: String?) async throws -> String {
        if let explicitSessionID {
            guard await connection.isActiveSession(explicitSessionID) else {
                throw JarvisWorkspaceClientError.staleConnection
            }
            return explicitSessionID
        }
        guard let current = await connection.currentSessionID() else {
            throw JarvisWorkspaceClientError.noActiveConnection
        }
        return current
    }

    private func consume(
        _ response: HTTPStreamResponse,
        streamOrder: UInt64,
        continuation: AsyncThrowingStream<WorkspaceEvent, any Error>.Continuation
    ) async throws {
        var parser = SSEParser()
        var streamSessionID: String?
        var streamTrustedBlobHost: String?
        var streamHTMLDelivery = false
        for try await bytes in response.body {
            try Task.checkCancellation()
            guard await connection.isCurrentStream(order: streamOrder) else { return }
            for event in parser.append(bytes) {
                guard await connection.isCurrentStream(order: streamOrder) else { return }
                try await emit(
                    event,
                    streamOrder: streamOrder,
                    streamSessionID: &streamSessionID,
                    streamTrustedBlobHost: &streamTrustedBlobHost,
                    streamHTMLDelivery: &streamHTMLDelivery,
                    continuation: continuation
                )
            }
        }
        for event in parser.finish() {
            guard await connection.isCurrentStream(order: streamOrder) else { return }
            try await emit(
                event,
                streamOrder: streamOrder,
                streamSessionID: &streamSessionID,
                streamTrustedBlobHost: &streamTrustedBlobHost,
                streamHTMLDelivery: &streamHTMLDelivery,
                continuation: continuation
            )
        }
    }

    private func emit(
        _ event: ServerSentEvent,
        streamOrder: UInt64,
        streamSessionID: inout String?,
        streamTrustedBlobHost: inout String?,
        streamHTMLDelivery: inout Bool,
        continuation: AsyncThrowingStream<WorkspaceEvent, any Error>.Continuation
    ) async throws {
        guard event.data.utf8.count <= Self.maximumEventSize else {
            throw JarvisWorkspaceClientError.invalidResponse
        }
        let decoded: WorkspaceEvent
        switch event.name {
        case "now", "refresh", "mode":
            decoded = .pendingConfirmationsChanged
        case "jarvis-activity":
            if let tool = try? JSONDecoder().decode(ChatToolActivity.self, from: Data(event.data.utf8)) {
                continuation.yield(.chatToolActivity(tool))
            }
            decoded = .activityChanged
        case "job":
            decoded = .activityChanged
        case "board":
            decoded = .factoryBoardChanged
        case "settings_changed":
            decoded = .settingsChanged
        case "status":
            guard let status = try? JSONDecoder().decode(WorkspaceStatusEvent.self, from: Data(event.data.utf8)) else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
            if status.kind == "approval_pending" {
                decoded = .pendingConfirmationsChanged
            } else {
                decoded = .unknown(name: event.name, data: event.data)
            }
        case "workspace-ready":
            guard let ready = try? JSONDecoder().decode(WorkspaceReadyEvent.self, from: Data(event.data.utf8)),
                  Self.validSessionID(ready.sessionId),
                  ready.trustedBlobHost.map(Self.validTrustedBlobHost) ?? true else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
            streamSessionID = ready.sessionId
            streamTrustedBlobHost = ready.trustedBlobHost
            streamHTMLDelivery = ready.htmlDelivery == true
            guard await connection.setSessionID(
                ready.sessionId,
                trustedBlobHost: ready.trustedBlobHost,
                forStreamOrder: streamOrder
            ) else {
                return
            }
            decoded = .workspaceReady(sessionId: ready.sessionId, trustedBlobHost: ready.trustedBlobHost)
        case "workspace-command":
            guard let command = try? JSONDecoder().decode(WorkspaceCommandEvent.self, from: Data(event.data.utf8)),
                  command.expiresAtMilliseconds > 0 else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
            decoded = .workspaceCommand(
                command: command.command,
                expiresAtMilliseconds: command.expiresAtMilliseconds,
                trustedBlobHost: streamTrustedBlobHost,
                sessionId: streamSessionID,
                delivery: streamHTMLDelivery && Self.carriesDelivery(command.command.operation) ? command.delivery : nil
            )
        case "workspace-cancel":
            guard let cancelled = try? JSONDecoder().decode(WorkspaceCancelEvent.self, from: Data(event.data.utf8)),
                  Self.validCommandID(cancelled.commandId) else {
                throw JarvisWorkspaceClientError.invalidResponse
            }
            decoded = .workspaceCancel(commandId: cancelled.commandId)
        default:
            decoded = .unknown(name: event.name, data: event.data)
        }
        continuation.yield(decoded)
    }

    private static func shouldReconnect(after error: any Error) -> Bool {
        if error is HTTPTransportFailure { return true }
        guard let error = error as? JarvisClientError else { return false }
        switch error {
        case .networkFailure, .timedOut, .serviceUnavailable, .rateLimited:
            return true
        default:
            return false
        }
    }

    private static func valid(_ snapshot: WorkspaceSnapshot) -> Bool {
        snapshot.windows.count <= 32 &&
            snapshot.windows.allSatisfy { window in
                window.viewId.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil &&
                    !window.title.isEmpty &&
                    window.title.utf16.count <= 200
            } &&
            (snapshot.device?.label.map { !$0.isEmpty && $0.utf16.count <= 60 } ?? true)
    }

    private static func validReason(_ reason: String) -> Bool {
        !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            reason.utf16.count <= 300 &&
            reason.unicodeScalars.allSatisfy { !((0x00...0x1F).contains($0.value) || $0.value == 0x7F) }
    }

    /// Only a create or update of a view can be a delivery; the same envelope on any other operation is ignored.
    private static func carriesDelivery(_ operation: String) -> Bool {
        operation == "create" || operation == "update"
    }

    private static func validCommandID(_ value: String) -> Bool {
        value.range(of: #"^[A-Za-z0-9_-]{1,128}$"#, options: .regularExpression) != nil
    }

    private static func validSessionID(_ value: String) -> Bool {
        value.range(
            of: #"^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$"#,
            options: .regularExpression
        ) != nil
    }

    private static func validArtifactID(_ value: String) -> Bool {
        validSessionID(value)
    }

    private static func validTrustedBlobHost(_ value: String) -> Bool {
        value.range(
            of: #"^[a-z0-9]{3,24}\.blob\.core\.windows\.net$"#,
            options: .regularExpression
        ) != nil
    }
}

private final class WorkspaceStreamOrderCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var latest: UInt64 = 0

    func next() -> UInt64 {
        lock.withLock {
            latest += 1
            return latest
        }
    }
}

private actor WorkspaceConnectionState {
    private var activeStreamOrder: UInt64 = 0
    private var cancellers: [UInt64: @Sendable () -> Void] = [:]
    private var sessionId: String?
    private var trustedBlobHost: String?

    func currentSessionID() -> String? { sessionId }
    func currentTrustedBlobHost() -> String? { trustedBlobHost }

    func isActiveSession(_ value: String) -> Bool {
        sessionId == value
    }

    func isCurrentStream(order: UInt64) -> Bool {
        order == activeStreamOrder
    }

    func beginStream(order: UInt64) -> Bool {
        guard order >= activeStreamOrder else { return false }
        if order > activeStreamOrder {
            activeStreamOrder = order
            let superseded = cancellers.filter { $0.key < order }
            for key in superseded.keys {
                cancellers.removeValue(forKey: key)
            }
            for cancel in superseded.values {
                cancel()
            }
        }
        sessionId = nil
        trustedBlobHost = nil
        return true
    }

    func registerCanceller(forStreamOrder order: UInt64, cancel: @escaping @Sendable () -> Void) {
        if order < activeStreamOrder {
            cancel()
            return
        }
        cancellers[order] = cancel
    }

    func setSessionID(_ value: String, trustedBlobHost: String?, forStreamOrder order: UInt64) -> Bool {
        guard order == activeStreamOrder else { return false }
        sessionId = value
        self.trustedBlobHost = trustedBlobHost
        return true
    }

    func clear(forStreamOrder order: UInt64) {
        guard order == activeStreamOrder else { return }
        sessionId = nil
        trustedBlobHost = nil
    }

    func finishStream(order: UInt64) {
        cancellers.removeValue(forKey: order)
        guard order == activeStreamOrder else { return }
        sessionId = nil
        trustedBlobHost = nil
    }

    func clear(ifSessionID value: String) {
        if sessionId == value {
            sessionId = nil
            trustedBlobHost = nil
        }
    }
}

private struct WorkspaceRegisterRequest: Encodable {
    let sessionId: String
    let windows: [WorkspaceWindow]
    let contextPanelOpen: Bool
    let device: WorkspaceDevice?
}

private struct WorkspaceAcknowledgementRequest: Encodable {
    let sessionId: String
    let applied: Bool
    let outcome: WorkspaceCommandOutcome?
    let reason: String?
    let mapReceipt: WorkspaceMapReceipt?
    let locationReceipt: WorkspaceLocationReceipt?
}

private struct WorkspaceReadyEvent: Decodable {
    let sessionId: String
    let trustedBlobHost: String?
    let htmlDelivery: Bool?

    enum CodingKeys: String, CodingKey {
        case sessionId, trustedBlobHost, htmlDelivery
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try container.decode(String.self, forKey: .sessionId)
        trustedBlobHost = try container.decodeIfPresent(String.self, forKey: .trustedBlobHost)
        htmlDelivery = try? container.decodeIfPresent(Bool.self, forKey: .htmlDelivery)
    }
}

private struct WorkspaceCommandEvent: Decodable {
    let command: WorkspaceCommand
    let expiresAtMilliseconds: Int64
    /// Nil when the envelope carries no delivery or an incomplete one; it never makes the event invalid.
    let delivery: HTMLDeliveryIdentity?

    enum CodingKeys: String, CodingKey {
        case command
        case expiresAtMilliseconds = "expiresAt"
        case delivery
    }

    private struct RawDelivery: Decodable {
        let id: String?
        let artifactVersion: Int?
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        command = try container.decode(WorkspaceCommand.self, forKey: .command)
        expiresAtMilliseconds = try container.decode(Int64.self, forKey: .expiresAtMilliseconds)
        let raw = try? container.decodeIfPresent(RawDelivery.self, forKey: .delivery)
        delivery = HTMLDeliveryIdentity(id: raw?.id, artifactVersion: raw?.artifactVersion)
    }
}

private struct WorkspaceCancelEvent: Decodable {
    let commandId: String
}

private struct WorkspaceStatusEvent: Decodable {
    let kind: String
}
