import Foundation
import CoreFoundation
import JarvisCore

/// Controlled, synthetic turn for native regression checks. No external request is made.
actor JarvisChatFeedbackFixtureTransport: HTTPTransport {
    static let simulatorNotificationOpen = Notification.Name("com.jarvis.uitests.open-notification")
    static let simulatorNotificationTargetKey = "target"

    static var isEnabled: Bool {
#if DEBUG && targetEnvironment(simulator)
        ProcessInfo.processInfo.arguments.contains("--ui-test-chat-feedback") || JarvisChatPhotoFixture.isEnabled
            || JarvisChatBlockFixture.isEnabled
#else
        false
#endif
    }

#if DEBUG && targetEnvironment(simulator)
    static var coldStartNotificationTarget: JarvisNotificationTarget? {
        let arguments = ProcessInfo.processInfo.arguments
        if let arg = arguments.first(where: { $0.hasPrefix("--ui-test-chat-reply-notification=") }) {
            let parts = arg.dropFirst("--ui-test-chat-reply-notification=".count).split(separator: ":", maxSplits: 1)
            if parts.count == 2 {
                guard let target = JarvisReplyNotificationTarget(
                    sessionID: String(parts[0]),
                    messageID: String(parts[1])
                ) else {
                    assertionFailure("Invalid synthetic cold-start reply target: \(arg)")
                    return nil
                }
                return .reply(target)
            }
        }
        if let arg = arguments.first(where: { $0.hasPrefix("--ui-test-chat-proactive-notification=") }) {
            let itemID = String(arg.dropFirst("--ui-test-chat-proactive-notification=".count))
            guard let target = JarvisNotificationTarget(proactiveItemID: itemID) else {
                assertionFailure("Invalid synthetic cold-start proactive target: \(arg)")
                return nil
            }
            return target
        }
        return nil
    }
#endif

    private struct SyntheticRecoverableTurn {
        let sessionID: String
        let messageID: String
        var isActive: Bool
        var frames: [Data] = []
        var subscribers: [UUID: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
    }

    private struct PendingDelayedAck {
        let sessionID: String
        let messageID: String
        let saved: [String: Any]
        let initialFrames: [Data]
        let subscriberID: UUID
        var continuation: AsyncThrowingStream<Data, any Error>.Continuation?
    }

    private enum DelayedAckCommand {
        case ack
        case ackAndComplete
    }

    let base: any HTTPTransport
    private var history: [[String: Any]] = []
    private var recoverableTurn: SyntheticRecoverableTurn?
    private var pendingDelayedAck: PendingDelayedAck?
    private var pendingDelayedAckCommand: DelayedAckCommand?
    private var notifyAckOnDetachSubscriberID: UUID?
    private var completeOnDetachSubscriberID: UUID?
    private var pendingEvictedReply: [String: Any]?
    private var activeUserMessageID: String = "42"
    private var postTurnCount = 0
    private var reattach404Count = 0
    private var listeners: [UUID: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
    private var activity: [[String: Any]] = []
    private var language = "en"
    private var photoUploads: [[String: Any]] = []
    private var completionObserver: ChatFixtureCompletionObserver?
    private var visualCompletionObserver: ChatFixtureCompletionObserver?
    private var acknowledgmentObserver: ChatFixtureCompletionObserver?
    private var progressObserver: ChatFixtureCompletionObserver?
    private var toolsObserver: ChatFixtureCompletionObserver?
    private var failureObserver: ChatFixtureCompletionObserver?
    private var streamObserver: ChatFixtureCompletionObserver?
    private var bgAckObserver: ChatFixtureCompletionObserver?
    private var bgAckAndCompleteObserver: ChatFixtureCompletionObserver?
    private var bgAdvanceObserver: ChatFixtureCompletionObserver?
    private var bgCompleteObserver: ChatFixtureCompletionObserver?
    private var bgCompleteAndEvictObserver: ChatFixtureCompletionObserver?
    private var bgEvictObserver: ChatFixtureCompletionObserver?
    private var globalObservers: [ChatFixtureCompletionObserver] = []
    private var toolCount = 0
    private var didSeedHistory = false
    private var showsDynamicNowBar: Bool

    init(base: any HTTPTransport) {
        self.base = base
        showsDynamicNowBar = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-follow-now")
        if JarvisChatPhotoFixture.isEnabled { history = JarvisChatPhotoFixture.history }
        if JarvisChatBlockFixture.isEnabled { history = JarvisChatBlockFixture.history }
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        guard Self.isEnabled else { return try await base.send(request) }
        ensureGlobalObservers()
        if let artifact = JarvisChatBlockFixture.htmlArtifact(for: request.url) {
            return try json(artifact)
        }
        switch request.url.path {
        case "/api/conversation/attachments" where JarvisChatPhotoFixture.isEnabled:
            guard let body = request.body, let upload = JarvisChatPhotoFixture.upload(body) else {
                return HTTPResponse(statusCode: 400)
            }
            photoUploads.append(upload)
            return try json(upload, status: 201)
        case "/api/conversation/history":
            seedHistoryIfNeeded()
            if reattach404Count > 0 {
                postDarwinNotification("com.jarvis.uitests.bg-tool-history-after-404")
            }
            if ProcessInfo.processInfo.arguments.contains("--ui-test-chat-paged") {
                return try pagedHistoryResponse(for: request.url)
            }
            return try json(["messages": history, "nextCursor": NSNull()])
        case "/api/conversation/turns/active":
            let turns: [[String: Any]]
            if let active = recoverableTurn, active.isActive {
                turns = [["sessionId": active.sessionID, "messageId": active.messageID]]
            } else {
                turns = []
            }
            return try json(["turns": turns])
        case "/api/conversation/sessions":
            if let data = request.body,
               let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
               let requestedLanguage = body["language"] as? String,
               !requestedLanguage.isEmpty {
                language = requestedLanguage
            }
            return try json(["id": "12", "channel": "chat", "language": language], status: 201)
        case "/api/now":
            let items: [[String: Any]] = showsDynamicNowBar ?
                [["id": "1", "category": "attention", "title": "Synthetic background activity",
                  "at": "2026-11-07T12:00:00Z"]] : []
            return try json(["running": [], "items": items, "confirmations": [], "updatedAt": "2026-11-07T12:00:00Z"])
        case "/api/jobs": return try json(["jobs": []])
        case "/api/conversation/sessions/12/steer":
            guard recoverableTurn?.isActive == true else { return HTTPResponse(statusCode: 409) }
            let body = try request.body.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
            guard let text = body["text"] as? String else { return HTTPResponse(statusCode: 400) }
            let saved = message(id: "43", role: "dan", text: text)
            history.append(saved)
            let result = message(id: "44", role: "jarvis", text: "I checked the last result.", replyToTurnID: activeUserMessageID)
            history.append(result)
            broadcastTurnFrame(event("continued", result))
            return try json(saved, status: 202)
        case let path where path.hasPrefix("/api/conversation/sessions/12/turns/") && path.hasSuffix("/cancel"):
            let prefix = "/api/conversation/sessions/12/turns/"
            let suffix = "/cancel"
            let messageID = String(path.dropFirst(prefix.count).dropLast(suffix.count))
            return try cancelRecoverableTurn(messageID: messageID)
        default: return try await base.send(request)
        }
    }

    func stream(_ request: HTTPRequest) async throws -> HTTPStreamResponse {
        guard Self.isEnabled else { return try await base.stream(request) }
        ensureGlobalObservers()
        if request.url.path == "/api/now/events" {
            let id = UUID()
            let body = AsyncThrowingStream<Data, any Error> { continuation in
                listeners[id] = continuation
                for item in activity { continuation.yield(event("jarvis-activity", item)) }
                continuation.onTermination = { _ in Task { await self.removeListener(id) } }
            }
            return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
        }
        if request.url.path.hasPrefix("/api/conversation/sessions/12/turns/"),
           request.url.path.hasSuffix("/events") {
            let prefix = "/api/conversation/sessions/12/turns/"
            let suffix = "/events"
            let messageID = String(request.url.path.dropFirst(prefix.count).dropLast(suffix.count))
            return try reattachRecoverableTurnStream(messageID: messageID)
        }
        guard request.url.path == "/api/conversation/sessions/12/turns" else { return try await base.stream(request) }
        registerTestCompletion()
        postTurnCount += 1
        let requestBody = try request.body.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        guard let requestText = requestBody["text"] as? String else {
            throw JarvisClientError.httpStatus(400)
        }
        let userID = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-paged") ? nextMessageID() : "42"
        activeUserMessageID = userID
        var saved = message(id: userID, role: "dan", text: requestText)
        if JarvisChatPhotoFixture.isEnabled {
            let ids = requestBody["attachmentIds"] as? [String] ?? []
            saved["attachments"] = photoUploads.filter { ids.contains($0["id"] as? String ?? "") }
        }
        if !ProcessInfo.processInfo.arguments.contains("--ui-test-chat-background-tool") {
            saved["toolCalls"] = [["id": "tool-\(userID)", "tool": "repo_read", "outcome": "ok"]]
        }
        var initialFrames: [Data] = [event("user", saved)]
        if ProcessInfo.processInfo.arguments.contains("--ui-test-chat-background-tool") {
            initialFrames.append(event("progress", ["phase": "tools"]))
            initialFrames.append(event("tool_activity", [
                "type": "tool-call-started",
                "source": "chat",
                "activityId": toolID(1),
                "messageId": userID,
                "toolName": "synthetic_background_fetch",
            ]))
            initialFrames.append(event("commentary", ["text": "Starting synthetic background check."]))
        }
        let subscriberID = UUID()
        if ProcessInfo.processInfo.arguments.contains("--ui-test-chat-delayed-ack") {
            let body = AsyncThrowingStream<Data, any Error> { continuation in
                pendingDelayedAck = PendingDelayedAck(
                    sessionID: "12",
                    messageID: userID,
                    saved: saved,
                    initialFrames: initialFrames,
                    subscriberID: subscriberID,
                    continuation: continuation
                )
                continuation.onTermination = { _ in
                    Task { await self.handleDelayedAckStreamTermination(subscriberID) }
                }
            }
            if let queued = pendingDelayedAckCommand {
                pendingDelayedAckCommand = nil
                switch queued {
                case .ack:
                    deliverDelayedAck()
                case .ackAndComplete:
                    deliverDelayedAckAndComplete()
                }
            }
            return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
        }
        history.append(saved)
        recoverableTurn = SyntheticRecoverableTurn(
            sessionID: "12",
            messageID: userID,
            isActive: true,
            frames: initialFrames
        )
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            for frame in initialFrames { continuation.yield(frame) }
            recoverableTurn?.subscribers[subscriberID] = continuation
            continuation.onTermination = { _ in
                Task { await self.removeTurnSubscriber(subscriberID) }
            }
        }
        if JarvisChatPhotoFixture.isEnabled,
           !ProcessInfo.processInfo.arguments.contains("--ui-test-chat-follow") {
            finishTurn()
        }
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }

    private func seedHistoryIfNeeded() {
        guard !didSeedHistory else { return }
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--ui-test-chat-short") {
            history = [
                message(id: "1", role: "dan", text: "Short synthetic prompt."),
                message(id: "2", role: "jarvis", text: "Short synthetic reply."),
                message(id: "3", role: "jarvis", text: "Short list settled bottom marker."),
            ]
            didSeedHistory = true
        } else if arguments.contains("--ui-test-chat-paged") {
            history = (1...120).map { index in
                let sessionID = index >= 116 ? "99" : "12"
                let text: String
                if index == 120 {
                    text = "Synthetic push reply 120 from the rollover session."
                } else if index == 10 {
                    text = "Synthetic older target 10 in earlier unified history."
                } else {
                    text = "Synthetic paged history \(index). " +
                        String(repeating: "Unified timeline context stays reachable across sessions. ", count: 3)
                }
                return message(id: String(index), sessionID: sessionID, role: index.isMultiple(of: 2) ? "jarvis" : "dan", text: text)
            }
            didSeedHistory = true
        } else if arguments.contains("--ui-test-chat-manual-return") {
            let wrappedURL = "https://example.invalid/synthetic/verification/reports/2026/11/07/"
                + "long-wrapping-transcript-tail-check-with-multiple-segments-for-portrait-layout"
            history = (1...38).map { index in
                let isJarvis = index.isMultiple(of: 2)
                let repeatCount = (index % 3) + 2
                let body = isJarvis
                    ? "Synthetic reply \(index). "
                        + String(repeating: "Variable height transcript row keeps scrolling realistic. ", count: repeatCount)
                        + "See [reference \(index)](https://example.invalid/synthetic/ref/\(index))."
                    : "Synthetic prompt \(index) checking earlier transcript context."
                var item = message(id: String(index), role: isJarvis ? "jarvis" : "dan", text: body)
                if !isJarvis && (index == 15 || index == 25 || index == 33 || index == 37) {
                    item["toolCalls"] = [
                        ["id": toolID(index), "tool": "repo_read", "outcome": "ok"],
                        ["id": toolID(index + 100), "tool": "repo_list", "outcome": "ok"],
                    ]
                }
                return item
            }
            history.append(message(
                id: "39",
                role: "dan",
                text: "Share the standalone synthetic verification summary and link."
            ))
            history.append(message(
                id: "40",
                role: "jarvis",
                text: "Synthetic manual-return check summary.\n"
                    + "Review the notes and open the complete synthetic reference below:\n"
                    + "[\(wrappedURL)](\(wrappedURL))"
            ))
            didSeedHistory = true
        } else if arguments.contains("--ui-test-chat-follow") {
            let photoHistory = JarvisChatPhotoFixture.isEnabled ? JarvisChatPhotoFixture.history : []
            history = (1...(40 - photoHistory.count)).map { index in
                message(id: String(index), role: index.isMultiple(of: 2) ? "jarvis" : "dan",
                        text: "Synthetic history \(index). Read the [Apple guide](https://developer.apple.com/documentation/swiftui). " +
                            String(repeating: "Earlier conversation remains available while tools run. ", count: 4))
            }
            history += photoHistory
            didSeedHistory = true
        }
    }

    private func pagedHistoryResponse(for url: URL) throws -> HTTPResponse {
        let queryItems = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let requestedLimit = queryItems.first(where: { $0.name == "limit" }).flatMap { Int($0.value ?? "") } ?? 50
        let limit = max(1, min(requestedLimit, 50))
        let beforeID = queryItems.first(where: { $0.name == "before" }).flatMap { Int($0.value ?? "") }
        let sessionFilter = queryItems.first(where: { $0.name == "sessionId" })?.value

        let filtered = history.filter { item in
            let id = Int(item["id"] as? String ?? "") ?? 0
            if let beforeID, id >= beforeID { return false }
            if let sessionFilter, (item["sessionId"] as? String) != sessionFilter { return false }
            return true
        }
        let slice = Array(filtered.suffix(limit))
        let hasOlder = filtered.count > slice.count
        let nextCursor: Any = hasOlder ? (slice.first?["id"] ?? NSNull()) : NSNull()
        return try json(["messages": slice, "nextCursor": nextCursor])
    }

    private func ensureGlobalObservers() {
        guard Self.isEnabled, globalObservers.isEmpty else { return }
        globalObservers = [
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.toggle-chat-now-bar") { [weak self] in
                Task { await self?.toggleNowBar() }
            },
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.open-reply-new-session") {
                Self.postSimulatorReplyNotification(sessionID: "99", messageID: "120")
            },
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.open-reply-older") {
                Self.postSimulatorReplyNotification(sessionID: "12", messageID: "10")
            },
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.open-reply-missing") {
                Self.postSimulatorReplyNotification(sessionID: "99", messageID: "9999")
            },
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.open-proactive") { [weak self] in
                Task { await self?.triggerProactiveNotification() }
            },
            ChatFixtureCompletionObserver(name: "com.jarvis.uitests.append-chat-reply") { [weak self] in
                Task { await self?.appendSyntheticFollowUpReply() }
            },
        ]
    }

    private static func postSimulatorReplyNotification(sessionID: String, messageID: String) {
        guard let target = JarvisReplyNotificationTarget(sessionID: sessionID, messageID: messageID) else {
            assertionFailure("Invalid synthetic reply notification target: sessionID=\(sessionID), messageID=\(messageID)")
            return
        }
        postSimulatorNotification(.reply(target))
    }

    private static func postSimulatorNotification(_ target: JarvisNotificationTarget) {
        Task { @MainActor in
            NotificationCenter.default.post(
                name: Self.simulatorNotificationOpen,
                object: nil,
                userInfo: [Self.simulatorNotificationTargetKey: target]
            )
        }
    }

    private func toggleNowBar() {
        showsDynamicNowBar.toggle()
        for listener in listeners.values { listener.yield(event("now", ["updated": true])) }
    }

    private func appendSyntheticFollowUpReply() {
        seedHistoryIfNeeded()
        let id = nextMessageID()
        let wrappedURL = "https://example.invalid/synthetic/follow-up/\(id)/"
            + "long-wrapping-live-update-reference-for-manual-return-continuity"
        history.append(message(
            id: id,
            role: "jarvis",
            text: "Synthetic follow-up after manual return.\n[\(wrappedURL)](\(wrappedURL))"
        ))
        for listener in listeners.values { listener.yield(event("now", ["updated": true])) }
    }

    private func triggerProactiveNotification() {
        seedHistoryIfNeeded()
        if !history.contains(where: { ($0["text"] as? String)?.contains("Synthetic proactive follow-up") == true }) {
            let id = nextMessageID()
            history.append(message(
                id: id,
                sessionID: "100",
                role: "jarvis",
                text: "Synthetic proactive follow-up \(id) opened in unified Chat."
            ))
        }
        guard let target = JarvisNotificationTarget(proactiveItemID: "6f1c0d5a-0b0e-4d6b-9d0e-000000000001") else {
            assertionFailure("Invalid synthetic proactive notification target")
            return
        }
        Self.postSimulatorNotification(target)
    }

    private func nextMessageID() -> String {
        let maxID = history.compactMap { Int($0["id"] as? String ?? "") }.max() ?? 44
        return String(maxID + 1)
    }

    private func acknowledgeTurn() {
        guard recoverableTurn?.isActive == true else { return }
        broadcastTurnFrame(event("delta", ["text": "I’ll check the synthetic project."]))
        broadcastTurnFrame(event("acknowledgment", ["text": "I’ll check the synthetic project."]))
        publishTool(finished: false)
        publishTool(finished: true)
        acknowledgmentObserver = nil
    }

    private func updateProgress() {
        guard recoverableTurn?.isActive == true else { return }
        let text = "I found the project configuration. I’m checking the build setup next."
        broadcastTurnFrame(event("delta", ["text": text]))
        broadcastTurnFrame(event("commentary", ["text": text]))
        progressObserver = nil
    }

    private func finishTurn() {
        guard recoverableTurn?.isActive == true else { return }
        if toolCount > 0, let index = history.firstIndex(where: { $0["id"] as? String == activeUserMessageID }) {
            history[index]["toolCalls"] = (1...toolCount).map { index in
                ["id": toolID(index), "tool": toolName(index), "outcome": index == toolCount ? "error" : "ok"]
            }
        }
        let replyID = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-paged") ? nextMessageID() : "45"
        let saved = message(id: replyID, role: "jarvis", text: "The synthetic check is complete.", replyToTurnID: activeUserMessageID)
        history.append(saved)
        broadcastTurnFrame(event("delta", ["text": "The synthetic check is complete."]))
        broadcastTurnFrame(event("done", saved))
        completeRecoverableTurn()
        completionObserver = nil
        visualCompletionObserver = nil
    }

    private func finishVisualTurn() {
        guard recoverableTurn?.isActive == true else { return }
        if toolCount > 0, let index = history.firstIndex(where: { $0["id"] as? String == activeUserMessageID }) {
            history[index]["toolCalls"] = (1...toolCount).map { index in
                ["id": toolID(index), "tool": toolName(index), "outcome": "ok"]
            }
        }
        let replyID = ProcessInfo.processInfo.arguments.contains("--ui-test-chat-paged") ? nextMessageID() : "45"
        let hours = ["08:00", "11:00", "14:00", "17:00", "20:00"]
        let points: [[String: Any]] = zip(hours, [6.0, 8.0, 11.0, 9.0, 7.0]).map { ["x": $0, "y": $1] }
        let chartBlock: [String: Any] = [
            "version": 1,
            "id": "6d0b2f9e-3c1a-4d57-8a5b-0f7f0b6a9c99",
            "type": "chart",
            "title": "Synthetic hourly telemetry",
            "source": ["label": "Synthetic sensor", "issuedAt": "2026-11-07T12:00:00.000Z"],
            "summary": "Synthetic telemetry peaks at 11 units at 14:00.",
            "data": [
                "xLabel": "Time of day",
                "panels": [
                    ["title": "Temperature", "unit": "°C", "kind": "line",
                     "series": [["name": "Temperature", "points": points]]],
                ],
            ],
        ]
        let finalText = "Final visual reply line 1.\nFinal visual reply line 2.\nFinal visual reply bottom marker."
        var saved = message(id: replyID, role: "jarvis", text: finalText, replyToTurnID: activeUserMessageID)
        saved["blocks"] = [chartBlock]
        history.append(saved)
        broadcastTurnFrame(event("delta", ["text": finalText]))
        broadcastTurnFrame(event("done", saved))
        completeRecoverableTurn()
        completionObserver = nil
        visualCompletionObserver = nil
    }

    private func registerTestCompletion() {
        guard Self.isEnabled, completionObserver == nil else { return }
        // The Simulator test explicitly releases the held response after checking
        // the interrupted state. A timer can finish while XCTest is taking snapshots.
        acknowledgmentObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.acknowledge-chat-feedback") { [weak self] in
            Task { await self?.acknowledgeTurn() }
        }
        progressObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.progress-chat-feedback") { [weak self] in
            Task { await self?.updateProgress() }
        }
        completionObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.finish-chat-feedback") { [weak self] in
            Task { await self?.finishTurn() }
        }
        visualCompletionObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.finish-chat-visual-reply") { [weak self] in
            Task { await self?.finishVisualTurn() }
        }
        toolsObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.tools-chat-feedback") { [weak self] in
            Task { await self?.appendTools() }
        }
        failureObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.fail-tool-chat-feedback") { [weak self] in
            Task { await self?.failLatestTool() }
        }
        streamObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.stream-chat-feedback") { [weak self] in
            Task { await self?.appendReplyText() }
        }
        bgAckObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-ack") { [weak self] in
            Task { await self?.deliverDelayedAck() }
        }
        bgAckAndCompleteObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-ack-and-complete") { [weak self] in
            Task { await self?.deliverDelayedAckAndComplete() }
        }
        bgAdvanceObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-advance") { [weak self] in
            Task { await self?.advanceBackgroundToolTurn() }
        }
        bgCompleteObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-complete") { [weak self] in
            Task { await self?.completeBackgroundToolTurn() }
        }
        bgCompleteAndEvictObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-complete-and-evict") { [weak self] in
            Task { await self?.completeAndEvictBackgroundToolTurn() }
        }
        bgEvictObserver = ChatFixtureCompletionObserver(name: "com.jarvis.uitests.bg-tool-evict") { [weak self] in
            Task { await self?.evictRecoverableTurn() }
        }
    }

    private func deliverDelayedAckAndComplete() {
        guard let pending = pendingDelayedAck else {
            pendingDelayedAckCommand = .ackAndComplete
            return
        }
        guard pending.continuation != nil else { return }
        completeOnDetachSubscriberID = pending.subscriberID
        _ = deliverDelayedAckInternal(pending)
    }

    private func completeAndEvictBackgroundToolTurn() {
        guard recoverableTurn?.isActive == true else { return }
        advanceBackgroundToolTurn(notifyDone: false)
        // Stage the saved final reply until reattach hits GET /events 404 so recreated Chat's
        // initial history-first load cannot short-circuit the 404 -> history reconciliation path.
        completeBackgroundToolTurn(notifyDone: false, deferHistoryAppendUntilReattach404: true)
        evictRecoverableTurn()
        if recoverableTurn == nil {
            postDarwinNotification("com.jarvis.uitests.bg-tool-complete-and-evict.done")
        }
    }

    private func deliverDelayedAck() {
        guard let pending = pendingDelayedAck else {
            pendingDelayedAckCommand = .ack
            return
        }
        guard pending.continuation != nil else { return }
        notifyAckOnDetachSubscriberID = pending.subscriberID
        _ = deliverDelayedAckInternal(pending)
    }

    private func deliverDelayedAckInternal(_ pending: PendingDelayedAck) -> Bool {
        pendingDelayedAck = nil
        history.append(pending.saved)
        var subscribers: [UUID: AsyncThrowingStream<Data, any Error>.Continuation] = [:]
        if let continuation = pending.continuation {
            subscribers[pending.subscriberID] = continuation
            for frame in pending.initialFrames {
                continuation.yield(frame)
            }
        }
        recoverableTurn = SyntheticRecoverableTurn(
            sessionID: pending.sessionID,
            messageID: pending.messageID,
            isActive: true,
            frames: pending.initialFrames,
            subscribers: subscribers
        )
        return true
    }

    private func handleDelayedAckStreamTermination(_ id: UUID) {
        if pendingDelayedAck?.subscriberID == id {
            pendingDelayedAck?.continuation = nil
        }
        removeTurnSubscriber(id)
        if notifyAckOnDetachSubscriberID == id {
            notifyAckOnDetachSubscriberID = nil
            postDarwinNotification("com.jarvis.uitests.bg-tool-ack.done")
        }
        if completeOnDetachSubscriberID == id {
            completeOnDetachSubscriberID = nil
            advanceBackgroundToolTurn(notifyDone: false)
            completeBackgroundToolTurn(notifyDone: false)
            if recoverableTurn?.isActive == false {
                postDarwinNotification("com.jarvis.uitests.bg-tool-ack-and-complete.done")
            }
        }
    }

    private func advanceBackgroundToolTurn(notifyDone: Bool = true) {
        guard recoverableTurn?.isActive == true else { return }
        broadcastTurnFrame(event("tool_activity", [
            "type": "tool-call-finished",
            "source": "chat",
            "activityId": toolID(1),
            "messageId": activeUserMessageID,
            "toolName": "synthetic_background_fetch",
            "outcome": "ok",
        ]))
        broadcastTurnFrame(event("tool_activity", [
            "type": "tool-call-started",
            "source": "chat",
            "activityId": toolID(2),
            "messageId": activeUserMessageID,
            "toolName": "synthetic_background_verify",
        ]))
        broadcastTurnFrame(event("commentary", ["text": "Offscreen tool step 2 running while away."]))
        if notifyDone {
            postDarwinNotification("com.jarvis.uitests.bg-tool-advance.done")
        }
    }

    private func completeBackgroundToolTurn(
        notifyDone: Bool = true,
        deferHistoryAppendUntilReattach404: Bool = false
    ) {
        guard recoverableTurn?.isActive == true else { return }
        broadcastTurnFrame(event("tool_activity", [
            "type": "tool-call-finished",
            "source": "chat",
            "activityId": toolID(2),
            "messageId": activeUserMessageID,
            "toolName": "synthetic_background_verify",
            "outcome": "ok",
        ]))
        if let index = history.firstIndex(where: { $0["id"] as? String == activeUserMessageID }) {
            history[index]["toolCalls"] = [
                ["id": toolID(1), "tool": "synthetic_background_fetch", "outcome": "ok"],
                ["id": toolID(2), "tool": "synthetic_background_verify", "outcome": "ok"],
            ]
        }
        let replyText = "Background synthetic tool complete (submissions: \(postTurnCount))."
        let saved = message(id: "45", role: "jarvis", text: replyText, replyToTurnID: activeUserMessageID)
        if deferHistoryAppendUntilReattach404 {
            pendingEvictedReply = saved
        } else {
            history.append(saved)
        }
        broadcastTurnFrame(event("delta", ["text": replyText]))
        broadcastTurnFrame(event("done", saved))
        completeRecoverableTurn()
        if notifyDone {
            postDarwinNotification("com.jarvis.uitests.bg-tool-complete.done")
        }
    }

    private func evictRecoverableTurn() {
        if let existing = recoverableTurn {
            for subscriber in existing.subscribers.values { subscriber.finish() }
        }
        recoverableTurn = nil
    }

    private func cancelRecoverableTurn(messageID: String) throws -> HTTPResponse {
        guard let existing = recoverableTurn, existing.messageID == messageID else {
            return try json(["error": "Chat turn not found"], status: 404)
        }
        guard existing.isActive else {
            return try json(["cancelled": false], status: 200)
        }
        broadcastTurnFrame(event("error", ["code": "stopped", "error": "Reply stopped."]))
        completeRecoverableTurn()
        return try json(["cancelled": true], status: 200)
    }

    private func reattachRecoverableTurnStream(messageID: String) throws -> HTTPStreamResponse {
        guard let existing = recoverableTurn, existing.messageID == messageID else {
            if let deferred = pendingEvictedReply {
                pendingEvictedReply = nil
                history.append(deferred)
            }
            reattach404Count += 1
            postDarwinNotification("com.jarvis.uitests.bg-tool-reattach-404")
            let errorData = try JSONSerialization.data(withJSONObject: [
                "error": "This reply cannot be reattached. Check saved conversation and action status before trying again.",
            ])
            let body = AsyncThrowingStream<Data, any Error> { continuation in
                continuation.yield(errorData)
                continuation.finish()
            }
            return HTTPStreamResponse(statusCode: 404, headers: ["content-type": "application/json"], body: body)
        }
        let frames = existing.frames
        let stillActive = existing.isActive
        let subscriberID = UUID()
        let body = AsyncThrowingStream<Data, any Error> { continuation in
            for frame in frames { continuation.yield(frame) }
            if stillActive {
                recoverableTurn?.subscribers[subscriberID] = continuation
                continuation.onTermination = { _ in
                    Task { await self.removeTurnSubscriber(subscriberID) }
                }
            } else {
                continuation.finish()
            }
        }
        return HTTPStreamResponse(statusCode: 200, headers: ["content-type": "text/event-stream"], body: body)
    }

    private func broadcastTurnFrame(_ frame: Data) {
        guard var current = recoverableTurn else { return }
        current.frames.append(frame)
        recoverableTurn = current
        for subscriber in current.subscribers.values { subscriber.yield(frame) }
    }

    private func completeRecoverableTurn() {
        guard var current = recoverableTurn else { return }
        current.isActive = false
        let subscribers = current.subscribers.values
        current.subscribers = [:]
        recoverableTurn = current
        for subscriber in subscribers { subscriber.finish() }
    }

    private func removeTurnSubscriber(_ id: UUID) {
        recoverableTurn?.subscribers[id] = nil
    }

    private func appendReplyText() {
        guard recoverableTurn?.isActive == true else { return }
        broadcastTurnFrame(event("delta", ["text": "The synthetic project check is continuing. "]))
    }

    private func appendTools() {
        guard recoverableTurn?.isActive == true else { return }
        for index in (toolCount + 1)...(toolCount + 9) {
            let item: [String: Any] = ["type": "tool-call-started", "source": "chat",
                "activityId": toolID(index), "messageId": activeUserMessageID, "toolName": toolName(index)]
            broadcastTurnFrame(event("tool_activity", item))
            if !index.isMultiple(of: 9) {
                broadcastTurnFrame(event("tool_activity", item.merging(["type": "tool-call-finished", "outcome": "ok"]) { _, new in new }))
            }
        }
        toolCount += 9
    }

    private func failLatestTool() {
        guard recoverableTurn?.isActive == true, toolCount > 0 else { return }
        broadcastTurnFrame(event("tool_activity", ["type": "tool-call-finished", "source": "chat",
            "activityId": toolID(toolCount), "messageId": activeUserMessageID, "toolName": toolName(toolCount), "outcome": "error"]))
    }

    private func toolID(_ index: Int) -> String { String(format: "00000000-0000-4000-8000-%012d", index) }
    private func toolName(_ index: Int) -> String {
        (index - 1) % 9 >= 6 ? "repo_list" : "synthetic_project_configuration_check_\(index)"
    }

    private func publishTool(finished: Bool) {
        var item: [String: Any] = ["type": finished ? "tool-call-finished" : "tool-call-started",
            "activityId": "12345678-1234-4234-8234-123456789abc", "source": "chat", "messageId": activeUserMessageID, "toolName": "repo_read"]
        if finished { item["outcome"] = "ok" }
        activity.append(item)
        for listener in listeners.values { listener.yield(event("jarvis-activity", item)) }
    }

    private func message(
        id: String,
        sessionID: String = "12",
        role: String,
        text: String,
        replyToTurnID: String? = nil
    ) -> [String: Any] {
        let seconds = (Int(id) ?? 0) % 60
        let minutes = ((Int(id) ?? 0) / 60) % 60
        var dict: [String: Any] = [
            "id": id,
            "sessionId": sessionID,
            "channel": "chat",
            "language": language,
            "role": role,
            "text": text,
            "at": "2026-11-07T12:\(String(format: "%02d", minutes)):\(String(format: "%02d", seconds))Z",
            "interrupted": false,
            "toolCalls": [],
            "attachments": [],
        ]
        if let replyToTurnID {
            dict["replyToTurnId"] = replyToTurnID
        }
        return dict
    }

    private func removeListener(_ id: UUID) { listeners[id] = nil }
    private func postDarwinNotification(_ name: String) {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(rawValue: name as CFString),
            nil, nil, true
        )
    }
    private func json(_ body: [String: Any], status: Int = 200) throws -> HTTPResponse {
        HTTPResponse(statusCode: status, body: try JSONSerialization.data(withJSONObject: body))
    }
    private func event(_ name: String, _ value: [String: Any]) -> Data {
        let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        return Data("event: \(name)\ndata: \(String(decoding: data, as: UTF8.self))\n\n".utf8)
    }
}

/// Core Foundation exposes Darwin notifications to Swift without private C symbols.
private final class ChatFixtureCompletionObserver: Sendable {
    private let name: String
    private let complete: @Sendable () -> Void

    init(name: String, complete: @escaping @Sendable () -> Void) {
        self.name = name
        self.complete = complete
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                Unmanaged<ChatFixtureCompletionObserver>.fromOpaque(observer)
                    .takeUnretainedValue().complete()
            },
            name as CFString, nil, .deliverImmediately
        )
    }

    deinit {
        CFNotificationCenterRemoveObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            CFNotificationName(rawValue: name as CFString), nil
        )
    }
}
