import Foundation
import HealthKit
import JarvisCore
import Network
import OSLog
import UIKit
import WatchConnectivity

/// Owner authentication stays on iPhone; Watch receives only a scoped transcription credential.
@MainActor
final class JarvisWatchBridge: NSObject, WCSessionDelegate, VoiceLiveActivityControlling {
    static let shared = JarvisWatchBridge()
    private var client: JarvisClient?
    private var awaitingFirstConfiguration = true
    private var chatSession: String?
    private var chatTask: Task<Void, Never>?
    private var startingChat = false
    private var startingVoice = false
    private var stoppingVoice = false
    private var cancelledVoiceStarts = Set<UUID>()
    private var voiceAccessStops = 0
    private var voice: VoiceSessionClient?
    private var voiceID: UUID?
    private var lastVoiceContact = Date.distantPast
    private var voiceWatchdog: Task<Void, Never>?
    private var replyBackgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var replyBackgroundTurn: UUID?
    private var voiceResponseID: String?
    private lazy var liveActivity = VoiceLiveActivityController()
    private var voiceMuted = false
    private var voiceAudioSequence = WatchVoiceSequence()
    private var voiceAudioTail: Task<Void, Error>?
    private var voiceAudioPending = 0
    private var inboundAudioTail: Task<Void, Never>?
    private var inboundAudioPending = 0
    private var inboundAudioEpoch = UUID()
    private var voicePlaybackPipelined = false
    private let voiceLogger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Jarvis", category: "WatchVoice")
    private var voiceSequenceDrops = 0
    private var voiceSequenceGaps: UInt64 = 0
    private var voiceSequenceLog = Date()
    private struct Dictation {
        let id: UUID
        let token: UUID
        let deadline: ContinuousClock.Instant
        var audio = Data()
        var finishing = false
    }
    private var dictation: Dictation?
    private var invalidatedDictations: [UUID: ContinuousClock.Instant] = [:]
    private var dictationWatchdog: Task<Void, Never>?
    private var transcription: Task<String, Error>?
    var liveActivitySessionID: UUID? { voiceID }
    func performLiveActivityCommand(_ command: VoiceLiveActivityCommand) async throws {
        guard let voice, let id = voiceID else { throw VoiceLiveActivityError.unavailable }
        switch command {
        case .end:
            if let error = await stopVoice() { throw error }
        case .setMuted(let muted):
            try await voice.setMuted(muted); voiceMuted = muted
            emit(.init(.voiceState, requestID: id, text: muted ? "Muted" : "Listening", muted: muted))
            liveActivity.update(state: .listening, isMuted: muted)
        }
    }
    private var replies: [UUID: (request: WatchRequest, reply: WatchReply)] = [:]
    private var running = Set<UUID>()
    private var generation = UUID()
    private var eventQueue: [WatchEvent] = []
    private var eventInFlight: [UUID: (event: WatchEvent, started: Date, timeout: Task<Void, Never>)] = [:]
    private var eventDeliveryAttempts: [UUID: Int] = [:]
    private var playbackFailureSince: Date?
    private var lastPlaybackFailure: Date?
    private var lastPlaybackLog = Date()
    private var playbackDrops = 0
    private var dashboardSnapshot: WatchDashboardSnapshot?
    private var dashboardBrief: WatchBriefSummary?
    /// The Home briefing store's latest copy, as the glance reads it. The store is the one holder; this only carries
    /// its last hand-over into every dashboard snapshot the Watch receives.
    private var homeBriefing: WatchHomeBriefing?
    private var publishingDashboard = false
    private var dashboardOutdated = false
    private var publishedHealthAt = Date.distantPast
    private var taskRelay: Task<Void, Never>?
    private var credential: WatchDictationCredential?
    private var credentialRefresh: Task<Void, Never>?
    private var credentialRenewal: Task<Void, Never>?
    private let credentialOrder = WatchCredentialOrder()
    /// The server confirmed revoking the last credential asked for here.
    private var credentialRevoked = false
    /// A sign-out is telling the server what it must, so no new credential is asked for.
    private var isSigningOut = false
    private var connectivityGrace: Task<Void, Never>?

    func refreshDictationCredential() async {
        guard credentialRefresh == nil, !isSigningOut, let client,
              WCSession.default.activationState == .activated,
              WCSession.default.isPaired, WCSession.default.isWatchAppInstalled else { return }
        let epoch = generation
        credentialRefresh = Task { [weak self] in
            guard let self else { return }
            defer { if self.generation == epoch { self.credentialRefresh = nil } }
            do {
                if self.credential?.isUsable(at: Date().addingTimeInterval(300), trustedOrigin: client.baseURL) != true {
                    let value = try await self.credentialOrder.enqueue { [weak self] () -> WatchDictationCredential? in
                        // Asked after the wait: nothing is sent for a connection that has ended or is signing out.
                        guard self?.generation == epoch, self?.isSigningOut == false else { return nil }
                        self?.credentialRevoked = false
                        return try await client.forCurrentSignIn { try await client.provisionWatchCredential() }
                    }.value
                    guard let value, !Task.isCancelled, self.generation == epoch else { return }
                    self.credential = value
                }
                guard let credential = self.credential, self.generation == epoch else { return }
                let data = try JSONEncoder().encode(credential)
                var context = WCSession.default.applicationContext
                context.removeValue(forKey: "clearCredentials")
                context["dictationCredential"] = data
                let revision = Date().timeIntervalSince1970
                context["credentialRevision"] = revision
                try WCSession.default.updateApplicationContext(context)
                if WCSession.default.isReachable {
                    WCSession.default.sendMessage(["dictationCredential": data, "credentialRevision": revision],
                                                  replyHandler: nil, errorHandler: { _ in })
                }
                self.credentialRenewal?.cancel()
                let delay = max(1, (credential.expiration ?? Date()).timeIntervalSinceNow - 300)
                self.credentialRenewal = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(delay))
                    guard !Task.isCancelled, let self, self.generation == epoch else { return }
                    self.credentialRenewal = nil
                    await self.refreshDictationCredential()
                }
            } catch {
                // Leave phone transcription available; never log credential responses.
            }
        }
        await credentialRefresh?.value
    }

    private var paletteContext: [String: String] {
        let palette = JarvisPalette.shared
        let finish = JarvisMaterialPreferences.shared.current
        // The selected theme's pair, and which theme it is, so the Watch draws the same theme.
        var colors = ["primary": palette.primaryHex, "secondary": palette.secondaryHex,
                      "cardGlow": finish.glow.rawValue, "customGlow": finish.customHex]
        if let theme = palette.theme { colors["theme"] = theme.rawValue }
        return colors
    }

    /// Latest-only delivery also reaches the paired Watch after it comes back in range.
    func syncPalette() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        var context = session.applicationContext
        let colors = paletteContext
        let finish = JarvisMaterialPreferences.shared.current.percentages
        let themeProfileData = try? JSONEncoder().encode(JarvisSharedThemeProfile.load())
        guard context["appearancePalette"] as? [String: String] != colors
                || context["surfaceMaterial"] as? [String: Int] != finish
                || context["themeProfile"] as? Data != themeProfileData else { return }
        context["surfaceMaterial"] = finish
        context["appearancePalette"] = colors
        context["themeProfile"] = themeProfileData
        try? session.updateApplicationContext(context)
    }

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }
    func configure(client: JarvisClient) {
        awaitingFirstConfiguration = false
        isSigningOut = false
        self.client = client; activate()
        Task { await refreshDictationCredential() }
    }
    /// Revokes the Watch credential while the session still authorises it: a sign-out calls this before ending it.
    @discardableResult
    func revokeCredential() async -> Bool {
        isSigningOut = true
        forgetCredential()
        return await revocation(by: client, leaving: try? KeychainTokenStore().storedToken()).value
    }
    /// The sign-out did not happen.
    func resumeCredential() {
        isSigningOut = false
        Task { await refreshDictationCredential() }
    }
    private func forgetCredential() {
        credentialRefresh?.cancel(); credentialRefresh = nil; credential = nil
        credentialRenewal?.cancel(); credentialRenewal = nil
    }
    /// Queued behind any credential already being issued. Without a session nothing is sent, and nobody is asked to
    /// sign in for it.
    private func revocation(by client: JarvisClient?, leaving session: String?) -> Task<Bool, Never> {
        Task { [weak self, credentialOrder] in
            guard let client, let session else { return self?.credentialRevoked ?? false }
            do {
                let revoke = try await client.watchRevocation(leaving: session)
                try await credentialOrder.enqueue(revoke).value
                self?.credentialRevoked = true
                return true
            } catch { return false }
        }
    }
    /// Access ended away from the sign-in gate, which disconnects: the relayed call and a start still being prepared
    /// stop, and the Watch keeps its pairing.
    func stopVoiceForLostAccess() {
        voiceAccessStops += 1
        // Only the call held now: the count above withholds one that is still being prepared.
        guard let id = voiceID else { return }
        Task { if voiceID == id { await stopVoice() } }
    }

    @discardableResult
    func disconnect() async -> Bool {
        awaitingFirstConfiguration = false
        let authenticatedClient = client
        // The sign-in being left, read before anything is awaited, so nothing here acts for a later one.
        let leaving = try? KeychainTokenStore().storedToken()
        generation = UUID(); client = nil; chatSession = nil
        forgetCredential()
        connectivityGrace?.cancel(); connectivityGrace = nil
        let themeProfileData = (try? JSONEncoder().encode(JarvisSharedThemeProfile.load())) ?? Data()
        let cleared: [String: Any] = ["clearCredentials": true, "credentialRevision": Date().timeIntervalSince1970,
                                      "appearancePalette": paletteContext, "surfaceMaterial": JarvisMaterialPreferences.shared.current.percentages,
                                      "themeProfile": themeProfileData]
        try? WCSession.default.updateApplicationContext(cleared)
        if WCSession.default.isReachable {
            WCSession.default.sendMessage(cleared, replyHandler: nil, errorHandler: { _ in })
        }
        stopDictation()
        dashboardSnapshot = nil; dashboardBrief = nil; homeBriefing = nil; publishedHealthAt = .distantPast
        taskRelay?.cancel(); taskRelay = nil
        chatTask?.cancel(); chatTask = nil
        for item in eventInFlight.values { item.timeout.cancel() }
        eventInFlight.removeAll(); eventQueue.removeAll(); eventDeliveryAttempts.removeAll()
        resetInboundAudio()
        replies.removeAll(); running.removeAll()
        // Asked for before the wait below, so the next sign-in's credential is asked for after this one is revoked.
        let revoked = revocation(by: authenticatedClient, leaving: leaving)
        await stopVoice()
        return await revoked.value
    }
    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: Error?) {
        Task { @MainActor in
            self.syncPalette()
            await self.refreshDictationCredential()
        }
    }
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in self.syncPalette() }
    }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {
        Task { @MainActor in
            if WCSession.default.activationState != .activated { self.stopDictation() }
        }
    }
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        Task { @MainActor in
            self.stopDictation()
            WCSession.default.activate()
        }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in
            self.connectivityGrace?.cancel()
            if WCSession.default.isReachable {
                self.deliverEvents()
                self.syncPalette()
                await self.refreshDictationCredential()
            } else {
                if self.voiceID != nil {
                    self.voiceLogger.info("Watch unreachable during voice: activation=\(WCSession.default.activationState.rawValue) installed=\(WCSession.default.isWatchAppInstalled)")
                }
                self.connectivityGrace = Task { [weak self] in
                    // Longer than the Watch's own wait, so a brief WatchConnectivity gap does not end the session.
                    try? await Task.sleep(for: .seconds(WatchVoiceRecovery.phoneGraceSeconds))
                    guard !Task.isCancelled, let self, !WCSession.default.isReachable else { return }
                    // Recorded dictation/HTTP transcription outlives transient WC reachability.
                    if self.voiceID != nil { self.voiceLogger.error("Watch stayed unreachable; ending voice") }
                    await self.stopVoice()
                }
            }
        }
    }
    /// A message Dan marked as seen with the eye on the Watch. The store records it only for the sign-in whose copy
    /// showed it, also when this arrives while the app is starting.
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any]) {
        guard let receipt = JarvisHomeSeenReceipt(userInfo: userInfo) else { return }
        Task { @MainActor in await JarvisWidgetSnapshotPublisher.shared.briefing.receive(receipt) }
    }
    /// The store gave a receipt up. Queued like the receipt itself, so the Watch hears of it also later.
    func homeSeenNotRecorded(_ receipt: JarvisHomeSeenReceipt) {
        guard WCSession.isSupported(), WCSession.default.activationState == .activated, WCSession.default.isPaired,
              WCSession.default.isWatchAppInstalled else { return }
        WCSession.default.transferUserInfo(receipt.notRecordedUserInfo)
    }
    nonisolated func session(_ session: WCSession, didReceiveMessageData messageData: Data, replyHandler: @escaping (Data) -> Void) {
        guard messageData.count < WatchLimits.wireBytes, case .request(let request) = try? JSONDecoder().decode(WatchWire.self, from: messageData) else {
            replyHandler(Data()); return
        }
        DispatchQueue.main.async {
            if request.action == .audio {
                self.enqueueAudioRequest(request, replyHandler: replyHandler)
            } else {
                Task {
                    let reply = await self.handle(request)
                        .answering(holdingSignIn: JarvisComposition.holdsSignIn)
                    replyHandler((try? WatchCodec.encode(reply)) ?? Data())
                }
            }
        }
    }
    private func enqueueAudioRequest(_ request: WatchRequest, replyHandler: @escaping (Data) -> Void) {
        guard inboundAudioPending < 8 else {
            replyHandler((try? WatchCodec.encode(WatchReply(id: request.id, failure: .busy))) ?? Data())
            return
        }
        let previous = inboundAudioTail
        let epoch = inboundAudioEpoch
        inboundAudioPending += 1
        inboundAudioTail = Task {
            if let previous { await previous.value }
            let reply: WatchReply
            if self.inboundAudioEpoch == epoch, !Task.isCancelled {
                reply = await self.handle(request)
            } else {
                reply = .init(id: request.id, failure: .signInRequired)
            }
            let answer = reply.answering(holdingSignIn: JarvisComposition.holdsSignIn)
            replyHandler((try? WatchCodec.encode(answer)) ?? Data())
            if self.inboundAudioEpoch == epoch {
                self.inboundAudioPending -= 1
                if self.inboundAudioPending == 0 { self.inboundAudioTail = nil }
            }
        }
    }
    private func resetInboundAudio() {
        inboundAudioEpoch = UUID()
        inboundAudioTail?.cancel(); inboundAudioTail = nil; inboundAudioPending = 0
    }
    private func encode<T: Encodable>(_ value: T) throws -> Data { try WatchCodec.encode(value) }
    private func emit(_ original: WatchEvent) {
        var event = original
        if event.kind != .voiceAudio, let text = event.text { event.text = WatchLimits.displayText(text) }
        let recoverableText = [
            WatchEvent.Kind.voiceState,
            .voiceTranscript,
            .voiceUserTranscript,
            .voiceUserTranscriptDelta,
            .interrupt,
        ].contains(event.kind)
        guard WCSession.default.isReachable ||
                [.chatDelta, .chatDone, .chatError].contains(event.kind) ||
                recoverableText else { return }
        let interruptIndex = event.kind == .interrupt ? discardCancelledFragments(for: event) : nil
        if var last = eventQueue.last, eventDeliveryAttempts[last.deliveryID] == nil,
           WatchEventScheduling.appendVoiceFragment(event, to: &last) {
            eventQueue[eventQueue.count - 1] = last
            deliverEvents()
            return
        }
        if eventQueue.count >= 128 {
            if event.kind == .voiceAudio {
                playbackDrops += 1
                return
            }
            if let audio = eventQueue.lastIndex(where: { $0.kind == .voiceAudio && $0.requestID == event.requestID }) {
                eventQueue.remove(at: audio)
                playbackDrops += 1
            } else {
                eventQueue.removeAll()
                eventQueue.append(.init(.chatError, requestID: event.requestID, text: "Connection too slow. Reopen history on iPhone."))
                Task { await self.stopVoice() }
                return
            }
        }
        eventQueue.insert(event, at: min(interruptIndex ?? eventQueue.endIndex, eventQueue.endIndex))
        deliverEvents()
    }

    private func discardCancelledFragments(for interrupt: WatchEvent) -> Int {
        // WCSession delivers in send order. The interrupt can follow already-sent fragments
        // without waiting for their acknowledgements or replaying stale captions.
        let cancelled = { (event: WatchEvent) in WatchEventScheduling.isCancelledFragment(event, by: interrupt) }
        let index = eventQueue.firstIndex(where: cancelled) ?? eventQueue.endIndex
        eventQueue.removeAll {
            guard cancelled($0) else { return false }
            eventDeliveryAttempts.removeValue(forKey: $0.deliveryID)
            return true
        }
        for (token, item) in eventInFlight.filter({ cancelled($0.value.event) }) {
            item.timeout.cancel()
            eventDeliveryAttempts.removeValue(forKey: item.event.deliveryID)
            eventInFlight.removeValue(forKey: token)
        }
        return index
    }
    private func deliverEvents() {
        guard WCSession.default.isReachable else { return }
        while eventInFlight.count < (voicePlaybackPipelined ? 4 : 1),
              let index = WatchEventScheduling.nextDeliveryIndex(in: eventQueue, inFlight: eventInFlight.values.map(\.event)) {
            var next = eventQueue.remove(at: index)
            while next.kind == .voiceAudio, index < eventQueue.count,
                  WatchEventScheduling.appendVoiceFragment(eventQueue[index], to: &next) {
                eventQueue.remove(at: index)
            }
            guard let data = try? encode(WatchWire.event(next)) else { continue }
            let token = UUID()
            let timeout = Task { [weak self] in
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled else { return }
                self?.completeEvent(token, success: false)
            }
            eventInFlight[token] = (next, Date(), timeout)
            WCSession.default.sendMessageData(data, replyHandler: { [weak self] _ in
                Task { @MainActor in self?.completeEvent(token, success: true) }
            }, errorHandler: { [weak self] _ in
                Task { @MainActor in self?.completeEvent(token, success: false) }
            })
        }
    }
    private func completeEvent(_ token: UUID, success: Bool) {
        guard let item = eventInFlight.removeValue(forKey: token) else { return }
        item.timeout.cancel()
        if success {
            eventDeliveryAttempts.removeValue(forKey: item.event.deliveryID)
            if item.event.kind == .voiceAudio { playbackFailureSince = nil; lastPlaybackFailure = nil }
            if item.event.kind == .voiceAudio, Date().timeIntervalSince(lastPlaybackLog) >= 5 {
                let milliseconds = Int(Date().timeIntervalSince(item.started) * 1_000)
                voiceLogger.info("Voice playback: rtt_ms=\(milliseconds) in_flight=\(self.eventInFlight.count) drops=\(self.playbackDrops)")
                lastPlaybackLog = Date()
            }
        } else if item.event.kind == .chatDone || item.event.kind == .chatError {
            eventQueue.insert(item.event, at: 0)
            return
        } else if [
            WatchEvent.Kind.voiceState,
            .voiceTranscript,
            .voiceUserTranscript,
            .voiceUserTranscriptDelta,
        ].contains(item.event.kind) {
            let attempts = eventDeliveryAttempts[item.event.deliveryID, default: 0] + 1
            eventDeliveryAttempts[item.event.deliveryID] = attempts
            if attempts <= 3 {
                eventQueue.insert(item.event, at: 0)
                deliverEvents()
                return
            }
            eventDeliveryAttempts.removeValue(forKey: item.event.deliveryID)
            // Only the playback boundary needs its receipt to advance the audio protocol.
            // A missing Connecting/Listening label must not tear down a working call.
            if item.event.marksPlaybackEnd, let id = voiceID, item.event.requestID == id {
                Task { if self.voiceID == id { await self.stopVoice(audioLinkStalled: true) } }
            } else if item.event.kind != .voiceState {
                // The saved turn replaces partial captions when the Watch reloads history.
                voiceLogger.notice("Voice caption delivery exhausted retries")
            }
        } else if item.event.kind == .voiceAudio, item.event.requestID == voiceID {
            playbackDrops += 1
            if playbackFailureSince == nil || Date().timeIntervalSince(lastPlaybackFailure ?? Date()) > 5 {
                playbackFailureSince = item.started
            }
            lastPlaybackFailure = Date()
            if let playbackFailureSince, Date().timeIntervalSince(playbackFailureSince) >= 5 {
                voiceLogger.error("Voice playback link stalled: in_flight=\(self.eventInFlight.count) drops=\(self.playbackDrops)")
                Task { await self.stopVoice(audioLinkStalled: true) }
                return
            }
        } else if WatchEventScheduling.isBarrier(item.event), item.event.requestID == voiceID {
            Task { await self.stopVoice(audioLinkStalled: true) }
            return
        }
        deliverEvents()
    }
    // Keep the process generation for cancellation. Notification identity must survive a locked phone restart.
    private var notificationAccount: UUID? { JarvisOpeningMemory().watchNotificationSession }
    private func checkNotification(_ request: WatchRequest, epoch: UUID) throws {
        guard epoch == generation else { throw WatchFailure.failed }
        try request.checkNotificationSession(notificationAccount, suspended: JarvisComposition.accountAccessSuspended)
    }

    private func handle(_ request: WatchRequest) async -> WatchReply {
        guard request.isValid else {
            if [.dictationAudio, .finishDictation, .cancelDictation].contains(request.action),
               let id = request.itemID.flatMap(UUID.init(uuidString:)), id == dictation?.id {
                stopDictation()
            }
            return .init(id: request.id, failure: .invalidRequest)
        }
        let notification = [WatchAction.dashboard, .answerReminder, .respondToNotification].contains(request.action)
        let account = notification ? notificationAccount : nil
        if notification {
            do { try checkNotification(request, epoch: generation) }
            catch { return .init(id: request.id, failure: error as? WatchFailure ?? .failed) }
        }
        let client: JarvisClient
        if let configured = self.client {
            client = configured
        } else {
            // A mirrored tap can wake WCSession before SwiftUI creates the sign-in gate.
            // Only its live session check and reply can use the stored owner session here.
            guard awaitingFirstConfiguration else {
                return .init(id: request.id, failure: .signInRequired)
            }
            guard notification,
                  let background = try? JarvisComposition.makeClient(
                    accessTokenProvider: JarvisBackgroundAccessTokenProvider(),
                    requestTimeout: .seconds(18), retryPolicy: RetryPolicy(maximumRetries: 0)
                  ) else { return .init(id: request.id, failure: .unavailable) }
            client = background
        }
        // A phone fallback may follow an expired/revoked direct credential.
        if request.action == .startDictation {
            credential = nil
            credentialRenewal?.cancel(); credentialRenewal = nil
        }
        if ![.audio, .dictationAudio, .voiceHeartbeat].contains(request.action) {
            Task { await self.refreshDictationCredential() }
        }
        if let previous = replies[request.id] { return previous.request == request ? previous.reply : .init(id: request.id, failure: .invalidRequest) }
        guard running.insert(request.id).inserted else { return .init(id: request.id, failure: .busy) }
        defer { running.remove(request.id) }
        let epoch = generation
        let reply: WatchReply
        do {
            var partial: Bool?
            let data = try await perform(request, client: client, partial: &partial)
            guard (data?.count ?? 0) <= WatchLimits.payloadBytes else { throw WatchFailure.failed }
            if notification {
                guard account == notificationAccount else { throw WatchFailure.failed }
                try checkNotification(request, epoch: epoch)
            }
            guard epoch == generation else { return .init(id: request.id, failure: .signInRequired) }
            var result = WatchReply(id: request.id, data: data,
                                    voicePipeline: request.action == .startVoice && request.flag == true ? true : nil,
                                    partial: partial)
            if request.action == .dashboard { result.reminderSession = account }
            reply = result
        } catch {
            if notification && (account != notificationAccount || epoch != generation) {
                return .init(id: request.id, failure: .failed)
            }
            if let known = error as? JarvisWatchTasksClientError, case .failure(let detail) = known {
                reply = .init(id: request.id, taskError: detail)
            } else if let detail = error as? WatchTaskMutationFailure {
                reply = .init(id: request.id, taskError: detail)
            } else {
                let failure: WatchFailure
                if let known = error as? WatchFailure { failure = known }
                else if let known = error as? JarvisClientError, case .signInRequired = known { failure = .signInRequired }
                else if let known = error as? JarvisClientError,
                        [.networkFailure, .timedOut, .serviceUnavailable].contains(known) { failure = .network }
                else if let known = error as? JarvisWatchTasksClientError, case .invalidRequest = known { failure = .invalidRequest }
                else { failure = .failed }
                reply = .init(id: request.id, failure: failure)
            }
        }
        // Do not retain audio, health or message bodies unnecessarily. Never auto-replay mutations.
        if reply.failure == nil && reply.taskError == nil && ![.audio, .voiceHeartbeat, .startDictation, .dictationAudio, .finishDictation, .cancelDictation, .snapshot, .dashboard, .brief, .agenda, .bodyFat, .notes, .note,
                                    .history, .tasks, .workouts, .lifts, .respondToNotification].contains(request.action) {
            if replies.count >= 100 { replies.removeAll() }
            replies[request.id] = (request, reply)
        }
        return reply
    }
    private func perform(_ r: WatchRequest, client: JarvisClient, partial: inout Bool?) async throws -> Data? {
        let health = JarvisHealthClient(client: client)
        switch r.action {
        case .snapshot:
            let epoch = generation
            let snapshot = try await snapshot(client: client)
            guard epoch == generation else { throw WatchFailure.signInRequired }
            let data = try encode(snapshot)
            publishHealth(snapshot, data: data)
            return data
        case .dashboard:
            let epoch = generation
            let account = notificationAccount
            var value = try await dashboard(client: client)
            guard account == notificationAccount else { throw WatchFailure.failed }
            try checkNotification(r, epoch: epoch)
            if let dashboardBrief, dashboardBrief.isCurrent(at: Date()) { value.brief = dashboardBrief }
            value.homeBriefing = homeBriefing
            value = try value.bounded()
            let data = try encode(value)
            publishDashboard(value, data: data)
            return data
        case .brief:
            let epoch = generation
            let reader = WatchDashboardReader(client: client)
            let value = try await WatchDashboardReader.boundedRead(timeout: .seconds(20)) {
                try await reader.brief()
            }
            guard epoch == generation else { throw WatchFailure.signInRequired }
            dashboardBrief = value
            if var snapshot = dashboardSnapshot, snapshot.isCurrent(at: Date()) {
                snapshot.brief = value
                snapshot.homeBriefing = homeBriefing
                snapshot = try snapshot.bounded()
                dashboardSnapshot = snapshot
                publishContext(dashboard: try encode(snapshot))
            }
            return try encode(value)
        case .agenda:
            let page = try dashboardPage(r)
            let reader = WatchDashboardReader(client: client)
            return try encode(try await WatchDashboardReader.boundedRead {
                try await reader.agenda(offset: page.offset)
            })
        case .bodyFat:
            let reader = WatchDashboardReader(client: client)
            return try encode(try await WatchDashboardReader.boundedRead { try await reader.bodyFat() })
        case .notes:
            let page = try dashboardPage(r)
            let reader = WatchDashboardReader(client: client)
            return try encode(try await WatchDashboardReader.boundedRead { try await reader.notes(offset: page.offset) })
        case .note:
            let page = try dashboardPage(r)
            guard let path = r.text ?? r.itemID, JarvisNotesLogic.validNotePath(path) else { throw WatchFailure.invalidRequest }
            let reader = WatchDashboardReader(client: client)
            return try encode(try await WatchDashboardReader.boundedRead { try await reader.note(path: path, page: page) })
        case .history:
            let chat = JarvisChatClient(client: client)
            let epoch = generation
            if let data = r.data {
                guard let decoded = try? JSONDecoder().decode(JarvisReplyNotificationTarget.self, from: data),
                      let target = JarvisReplyNotificationTarget(
                        sessionID: decoded.sessionID, messageID: decoded.messageID
                      ) else {
                    throw WatchFailure.invalidRequest
                }
                return try encode(try await WatchChatHistory.around(
                    target.messageID, isCurrent: { self.generation == epoch }
                ) { limit, before in
                    try await chat.history(limit: limit, before: before, sessionId: target.sessionID)
                })
            }
            return try encode(try await WatchChatHistory.recent(isCurrent: { self.generation == epoch }) { limit, before in
                try await chat.history(limit: limit, before: before)
            })
        case .sendTurn, .sendHomeTurn:
            guard chatTask == nil, !startingChat else { throw WatchFailure.busy }
            startingChat = true; defer { startingChat = false }
            let epoch = generation
            let chat = JarvisChatClient(client: client)
            let briefing = JarvisWidgetSnapshotPublisher.shared.briefing
            let stream = try await WatchChatTurn.send(
                r, through: chat, account: { briefing.signedInAccount }, session: {
                    if let chatSession = self.chatSession { return chatSession }
                    let created = try await chat.createSession().id
                    // Signed out while it was created: the session is the earlier sign-in's and is not kept.
                    guard epoch == self.generation else { throw WatchFailure.signInRequired }
                    self.chatSession = created
                    return created
                })
            guard epoch == generation else { throw WatchFailure.signInRequired }
            chatTask = Task {
                defer { if self.generation == epoch { self.chatTask = nil } }
                do {
                    for try await event in stream {
                        guard !Task.isCancelled, self.generation == epoch else { return }
                        switch event {
                        case .delta(let text): self.emit(.init(.chatDelta, requestID: r.id, text: text))
                        case .done(let message), .interrupted(let message): self.emit(.init(.chatDone, requestID: r.id, text: message.text))
                        case .error(let failure):
                            self.emit(.init(.chatError, requestID: r.id, text: WatchChatTurn.failure(code: failure.code).message))
                        default: break
                        }
                    }
                } catch {
                    self.emit(.init(.chatError, requestID: r.id, text: WatchChatTurn.failure(for: error).message))
                }
            }
            return nil
        case .tasks:
            if let id = r.itemID {
                let reader = WatchDashboardReader(client: client)
                return try encode(try await WatchDashboardReader.boundedRead { try await reader.task(id: id) })
            }
            if r.data == nil { return try encode(try await todayTasks(client: client)) }
            let page = try dashboardPage(r)
            let reader = WatchDashboardReader(client: client)
            return try encode(try await WatchDashboardReader.boundedRead { try await reader.taskPage(offset: page.offset) })
        case .createWatchTask:
            guard let value = r.createWatchTaskRequest else { throw WatchFailure.invalidRequest }
            let created = try await JarvisWatchTasksClient(client: client).create(value)
            await JarvisAppCache.invalidateAll(.tasks)
            return try encode(created)
        case .updateWatchTask:
            guard let value = r.updateWatchTaskRequest else { throw WatchFailure.invalidRequest }
            let updated = try await JarvisWatchTasksClient(client: client).update(value)
            await JarvisAppCache.invalidateAll(.tasks)
            return try encode(updated)
        case .respondToNotification:
            guard let account = notificationAccount, let action = r.response(for: account) else { throw WatchFailure.failed }
            let epoch = generation
            let result = try await JarvisApprovalsClient(client: client).respond(to: action, confirmDelete: r.flag == true) { [weak self] in
                guard let self else { throw WatchFailure.failed }
                try await self.checkNotification(r, epoch: epoch)
            }
            switch action {
            case .undo:
                if r.flag == true {
                    await JarvisAppCache.invalidateAll(.tasks)
                    NotificationCenter.default.post(name: .jarvisReminderAnswered, object: nil)
                }
            case .answer, .change:
                await JarvisAppCache.invalidateAll(.notifications)
                NotificationCenter.default.post(name: .jarvisApprovalActionCompleted, object: nil)
            }
            return try encode(result)
        case .answerReminder:
            guard let account = notificationAccount, let tap = r.reminder(for: account) else { throw WatchFailure.failed }
            let epoch = generation
            defer {
                // The server may have committed even if the Watch lost the reply.
                Task {
                    await JarvisAppCache.invalidateAll(.tasks)
                    await JarvisAppCache.invalidateAll(.proactive)
                    NotificationCenter.default.post(name: .jarvisReminderAnswered, object: nil)
                }
            }
            let result = try await JarvisApprovalsClient(client: client).answerReminder(tap) { [weak self] in
                guard let self else { throw WatchFailure.failed }
                try await self.checkNotification(r, epoch: epoch)
            }
            return try encode(result)
        case .completeWatchTask:
            guard let task = r.completionWatchTask, let done = r.flag else { throw WatchFailure.invalidRequest }
            // Checked before anything leaves the iPhone, so the Watch may keep the tap and send it later.
            let online = await Self.hasNetworkPath()
            let write: VaultTaskWrite
            do {
                write = try await JarvisWatchTasksClient(client: client).complete(task, done: done, online: online)
            } catch {
                await JarvisAppCache.invalidateAll(.tasks)
                throw error
            }
            await JarvisAppCache.invalidateAll(.tasks)
            return try encode(write)
        case .workouts:
            let since = WatchTraining.listStart(now: Date())
            let training = try await watchTraining(client: client).read(since: since)
            if !training.complete { partial = true }
            return try encode(WatchTraining.rows(training.entries))
        case .lifts:
            guard try await health.capabilities().availableSources.contains(JarvisHealthSource.lifts.rawValue) else { throw WatchFailure.healthUnavailable }
            let result = try await health.query(.init(source: .lifts, limit: 30))
            return try encode(WatchHealthHistory.items(from: result))
        case .captureLift:
            guard let capture = r.liftCapture else { throw WatchFailure.invalidRequest }
            return try encode(try await health.captureLift(capture))
        case .logWorkout:
            guard let session = r.sessionInput else { throw WatchFailure.invalidRequest }
            _ = try await health.createWorkout(session.workout)
            await JarvisAppCache.invalidateAll(.health)
            return nil
        case .saveLift:
            guard let data = r.data, let value = try? JSONDecoder().decode(WatchLiftInput.self, from: data), value.isValid else { throw WatchFailure.invalidRequest }
            if let id = r.itemID {
                try await health.updateLift(id: id, edit: .init(exerciseName: value.exercise, weightKg: value.kilograms, reps: value.reps, sets: value.sets))
            } else {
                _ = try await health.createLift(.init(idempotencyKey: value.submissionID, exerciseName: value.exercise, weightKg: value.kilograms, reps: value.reps, sets: value.sets))
            }
            return nil
        case .deleteLift:
            guard let id = r.itemID, !id.isEmpty else { throw WatchFailure.invalidRequest }
            try await health.deleteLift(id: id); return nil
        case .startVoice:
            guard !startingVoice, !stoppingVoice else { throw WatchFailure.busy }
            // The Watch never runs voice and dictation together, so a leftover dictation (for example after a
            // timed-out phone fallback) is stale and must not block an explicit voice start.
            if dictation != nil { stopDictation() }
            startingVoice = true; defer { startingVoice = false }
            let voiceEpoch = generation
            let accessStops = voiceAccessStops
            if let id = voiceID, await hasActiveVoice(id: id) {
                resetInboundAudio()
                voiceAudioSequence = WatchVoiceSequence(streamID: r.flag == true ? r.id : nil)
                voicePlaybackPipelined = r.flag == true
                return try encode(id)
            }
            guard voiceEpoch == generation else { throw WatchFailure.signInRequired }
            guard let token = try await KeychainTokenStore().read() else { throw WatchFailure.signInRequired }
            guard voiceEpoch == generation, accessStops == voiceAccessStops else { throw WatchFailure.signInRequired }
            guard !stoppingVoice,
                  VoiceLiveActivityActions.session?.liveActivitySessionID == nil else { throw WatchFailure.busy }
            guard cancelledVoiceStarts.remove(r.id) == nil else { throw WatchFailure.unavailable }
            let id = r.id; voiceID = id
            voicePlaybackPipelined = r.flag == true
            voiceAudioSequence = WatchVoiceSequence(streamID: r.flag == true ? r.id : nil)
            voiceSequenceDrops = 0; voiceSequenceGaps = 0; voiceSequenceLog = Date()
            playbackFailureSince = nil; lastPlaybackFailure = nil; lastPlaybackLog = Date(); playbackDrops = 0
            let session = VoiceSessionClient(
                baseURL: try JarvisComposition.apiBaseURL(),
                transport: URLSessionWebSocketTransport(),
                onMessage: { [weak self] message in
                    Task { @MainActor in self?.receiveVoice(message, id: id) }
                },
                onStateChange: { [weak self] state in
                    Task { @MainActor in
                        guard let self, self.voiceID == id else { return }
                        switch state {
                        case .thinking, .speaking:
                            self.beginReplyBackgroundTime()
                        case .listening, .ended, .failed:
                            self.endReplyBackgroundTime()
                        default: break
                        }
                        if state == .ended || state == .failed {
                            await self.stopVoice()
                            return
                        }
                        let label: String
                        switch state {
                        case .listening: label = "Listening"
                        case .speaking: label = "Speaking"
                        case .thinking: label = "Thinking"
                        case .reconnecting: label = "Reconnecting"
                        default: label = "Connecting"
                        }
                        self.emit(.init(.voiceState, requestID: id, text: label, muted: self.voiceMuted))
                        self.liveActivity.update(state: state, isMuted: self.voiceMuted)
                    }
                }
            )
            voice = session; voiceMuted = false
            VoiceLiveActivityActions.session = self
            do { try await session.start(accessToken: token)
                guard voiceEpoch == generation, voiceID == id else {
                    throw WatchFailure.unavailable
                }
                try? liveActivity.start(sessionID: id)
            }
            catch { await stopVoice(); throw error }
            // The Watch starts sending audio and heartbeats only after it receives this reply.
            lastVoiceContact = Date()
            voiceWatchdog = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .seconds(5))
                    guard let self, !Task.isCancelled, self.voiceID == id else { return }
                    if Date().timeIntervalSince(self.lastVoiceContact) > WatchVoiceRecovery.phoneGraceSeconds { await self.stopVoice(); return }
                }
            }
            return try encode(id)
        case .voiceHeartbeat:
            guard let id = r.itemID.flatMap(UUID.init(uuidString:)),
                  await hasActiveVoice(id: id) else { throw WatchFailure.invalidRequest }
            lastVoiceContact = Date(); return nil
        case .audio:
            guard r.itemID == voiceID?.uuidString, let voice, let bytes = r.data, !bytes.isEmpty, bytes.count.isMultiple(of: 2) else { throw WatchFailure.invalidRequest }
            let lastSequence = voiceAudioSequence.last
            guard voiceAudioSequence.accept(r.sequence, streamID: r.text) else {
                voiceSequenceDrops += 1
                logVoiceSequence()
                return nil
            }
            if let sequence = r.sequence {
                let missed = lastSequence.map { sequence - $0 - 1 } ?? sequence
                let (total, overflow) = voiceSequenceGaps.addingReportingOverflow(missed)
                voiceSequenceGaps = overflow ? UInt64.max : total
            }
            logVoiceSequence()
            guard voiceAudioPending < 4 else { throw WatchFailure.busy }
            lastVoiceContact = Date()
            let previous = voiceAudioTail
            let id = voiceID
            voiceAudioPending += 1
            let send = Task { @MainActor in
                if let previous { try await previous.value }
                guard self.voiceID == id, !Task.isCancelled else { throw WatchFailure.unavailable }
                try await voice.sendAudio(bytes)
            }
            voiceAudioTail = send
            defer {
                if voiceID == id {
                    voiceAudioPending -= 1
                    if voiceAudioPending == 0 { voiceAudioTail = nil }
                }
            }
            try await send.value
            return nil
        case .muteVoice:
            guard r.itemID == voiceID?.uuidString, let voice else { throw WatchFailure.invalidRequest }
            try await performLiveActivityCommand(.setMuted(r.flag ?? true)); return nil
        case .playbackCompleted:
            guard let voice, let voiceID, r.text == voiceID.uuidString, let id = r.itemID else { throw WatchFailure.invalidRequest }
            lastVoiceContact = Date()
            try await voice.playbackCompleted(responseID: id, audible: r.flag ?? false); return nil
        case .endVoice:
            if startingVoice, voiceID == nil, let value = r.itemID.flatMap(UUID.init(uuidString:)) {
                if cancelledVoiceStarts.count >= 100 { cancelledVoiceStarts.removeAll() }
                cancelledVoiceStarts.insert(value)
                return nil
            }
            guard r.itemID == voiceID?.uuidString else { throw WatchFailure.invalidRequest }
            if let error = await stopVoice() { throw error }
            return nil
        case .startDictation:
            guard !startingVoice, voiceID == nil, VoiceLiveActivityActions.session?.liveActivitySessionID == nil else { throw WatchFailure.busy }
            pruneInvalidatedDictations()
            guard invalidatedDictations[r.id] == nil else { throw WatchFailure.unavailable }
            if let current = dictation {
                if current.id == r.id {
                    guard !current.finishing, ContinuousClock.now < current.deadline else { throw WatchFailure.busy }
                    return try encode(current.id)
                }
                // One Watch dictates at a time; a different ID means the earlier attempt was abandoned
                // (for example its cancel never arrived), so replace it instead of refusing for up to a minute.
                stopDictation()
            }
            let token = UUID()
            dictation = Dictation(id: r.id, token: token, deadline: ContinuousClock.now.advanced(by: WatchLimits.dictationDuration))
            dictationWatchdog = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(250))
                    guard let self, !Task.isCancelled, let current = self.dictation, current.token == token else { return }
                    if ContinuousClock.now >= current.deadline || VoiceLiveActivityActions.session?.liveActivitySessionID != nil {
                        self.stopDictation(); return
                    }
                }
            }
            return try encode(r.id)
        case .dictationAudio:
            guard let id = r.itemID.flatMap(UUID.init(uuidString:)), dictation?.id == id else {
                throw WatchFailure.invalidRequest
            }
            guard dictation?.finishing == false, let deadline = dictation?.deadline, ContinuousClock.now < deadline,
                  VoiceLiveActivityActions.session?.liveActivitySessionID == nil, let bytes = r.data,
                  let count = dictation?.audio.count, count + bytes.count <= WatchLimits.dictationBytes else {
                stopDictation(); throw WatchFailure.invalidRequest
            }
            dictation?.audio.append(bytes)
            return nil
        case .finishDictation:
            guard let id = r.itemID.flatMap(UUID.init(uuidString:)), let current = dictation, current.id == id else {
                throw WatchFailure.invalidRequest
            }
            guard !current.finishing, !current.audio.isEmpty, ContinuousClock.now < current.deadline,
                  VoiceLiveActivityActions.session?.liveActivitySessionID == nil else {
                stopDictation(); throw WatchFailure.invalidRequest
            }
            dictation?.finishing = true
            dictationWatchdog?.cancel(); dictationWatchdog = nil
            dictation?.audio = Data()
            let token = current.token
            let audio = current.audio
            let finishDeadline = ContinuousClock.now.advanced(by: WatchLimits.dictationFinishTimeout)
            let task = Task {
                try await WatchDashboardReader.boundedRead(timeout: max(.zero, ContinuousClock.now.duration(to: finishDeadline))) {
                    try await client.transcribeDictationAudio(audio)
                }
            }
            transcription = task
            defer { if dictation?.token == token { stopDictation() } }
            let text = try await task.value
            guard dictation?.token == token, VoiceLiveActivityActions.session?.liveActivitySessionID == nil else { throw WatchFailure.unavailable }
            return try encode(text)
        case .cancelDictation:
            guard let id = r.itemID.flatMap(UUID.init(uuidString:)) else { throw WatchFailure.invalidRequest }
            if id == dictation?.id { stopDictation() }
            else { invalidateDictation(id) }
            return nil
        }
    }
    func stopDictation() {
        if let id = dictation?.id { invalidateDictation(id) }
        dictation = nil
        dictationWatchdog?.cancel(); dictationWatchdog = nil
        transcription?.cancel(); transcription = nil
    }
    private func pruneInvalidatedDictations() {
        let now = ContinuousClock.now
        invalidatedDictations = invalidatedDictations.filter { $0.value > now }
    }
    private func invalidateDictation(_ id: UUID) {
        pruneInvalidatedDictations()
        if invalidatedDictations[id] == nil, invalidatedDictations.count >= 100,
           let oldest = invalidatedDictations.min(by: { $0.value < $1.value })?.key {
            invalidatedDictations.removeValue(forKey: oldest)
        }
        invalidatedDictations[id] = ContinuousClock.now.advanced(by: .seconds(120))
    }
    private func hasActiveVoice(id: UUID) async -> Bool {
        guard voiceID == id else { return false }
        if let voice {
            let state = await voice.state()
            guard voiceID == id else { return false }
            if !state.canStartSession { return true }
        }

        await stopVoice()
        return false
    }

    private func logVoiceSequence() {
        guard Date().timeIntervalSince(voiceSequenceLog) >= 5 else { return }
        voiceLogger.info("Voice audio receive: in_flight=\(self.voiceAudioPending) gaps=\(self.voiceSequenceGaps) duplicate_or_late=\(self.voiceSequenceDrops)")
        voiceSequenceLog = Date()
    }

    @discardableResult
    private func stopVoice(audioLinkStalled: Bool = false) async -> (any Error)? {
        guard !stoppingVoice else { return VoiceProtocolError.endFailed }
        stoppingVoice = true
        defer { stoppingVoice = false; endReplyBackgroundTime() }
        let previous = voice; let id = voiceID
        voiceWatchdog?.cancel(); voiceWatchdog = nil
        resetInboundAudio()
        voiceAudioTail?.cancel(); voiceAudioTail = nil; voiceAudioPending = 0
        var endError: (any Error)?
        if let previous {
            do {
                try await previous.end()
            } catch {
                endError = error
            }
        } else if id != nil {
            endError = VoiceProtocolError.endFailed
        }
        voice = nil; voiceID = nil; voiceResponseID = nil
        if VoiceLiveActivityActions.session === self { VoiceLiveActivityActions.session = nil }
        if let id {
            eventQueue.removeAll { $0.requestID == id && $0.kind == .voiceAudio }
            let state = audioLinkStalled
                ? "Audio connection unavailable"
                : endError == nil ? "Ended" : "End failed"
            let terminal = WatchEvent(.voiceState, requestID: id, text: state)
            var context = WCSession.default.applicationContext
            context["voice"] = try? encode(terminal)
            try? WCSession.default.updateApplicationContext(context)
            emit(terminal)
        }
        await liveActivity.end()
        return endError
    }
    // Watch owns the audio route. Give the phone time to finish an in-flight reply
    // when iOS backgrounds its relay between WatchConnectivity messages.
    private func beginReplyBackgroundTime() {
        guard replyBackgroundTurn == nil, !stoppingVoice else { return }
        let turn = UUID()
        replyBackgroundTurn = turn
        replyBackgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Watch voice reply") { [weak self] in
            guard let self, self.replyBackgroundTurn == turn else { return }
            self.releaseReplyBackgroundTask()
        }
    }

    private func endReplyBackgroundTime() {
        replyBackgroundTurn = nil
        releaseReplyBackgroundTask()
    }

    private func releaseReplyBackgroundTask() {
        guard replyBackgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(replyBackgroundTask)
        replyBackgroundTask = .invalid
    }
    private func receiveVoice(_ message: VoiceServerMessage, id: UUID) {
        guard voiceID == id else { return }
        switch message {
        case .responseCreated(let response, _):
            voiceResponseID = response
        case .audioDelta(_, let base64, let responseID, _):
            // WCSession caps messages at 64 KB; retain PCM16 alignment across fragments.
            guard let data = Data(base64Encoded: base64) else { return }
            for start in stride(from: 0, to: data.count, by: 24_000) {
                let part = data.subdata(in: start..<min(start + 24_000, data.count))
                emit(.init(.voiceAudio, requestID: id, text: part.base64EncodedString(), responseID: responseID))
            }
        case .assistantTranscriptDelta(let text, let responseID, _):
            for chunk in WatchLimits.voiceTextChunks(text) {
                emit(.init(.voiceTranscript, requestID: id, text: chunk, responseID: responseID))
            }
        case .transcriptionDelta(let text, let itemID, _):
            for chunk in WatchLimits.voiceTextChunks(text) {
                emit(.init(.voiceUserTranscriptDelta, requestID: id, text: chunk, responseID: itemID))
            }
        case .transcriptionCompleted(let text, let itemID, _):
            let final = WatchEvent(.voiceUserTranscript, requestID: id, text: text,
                                   responseID: itemID)
            if text.utf8.count <= 16_000, (try? encode(WatchWire.event(final))) != nil {
                emit(final)
                break
            }
            for (index, chunk) in WatchLimits.voiceTextChunks(text).enumerated() {
                emit(.init(index == 0 ? .voiceUserTranscript : .voiceUserTranscriptDelta,
                           requestID: id, text: chunk, responseID: itemID))
            }
        case .responseDone(let responseID):
            emit(.init(.voiceState, requestID: id, text: "Playback finished", responseID: responseID))
        case .responseCancelled(let responseID):
            emit(.init(.interrupt, requestID: id, responseID: responseID))
            if voiceResponseID == responseID { voiceResponseID = nil }
        case .sessionFailed(let retryable, _):
            emit(.init(.interrupt, requestID: id, responseID: voiceResponseID))
            voiceResponseID = nil
            if retryable {
                emit(.init(.voiceState, requestID: id, text: "Reconnecting"))
            } else {
                Task {
                    guard voiceID == id else { return }
                    await stopVoice()
                }
            }
        case .sessionEnded:
            Task {
                guard voiceID == id else { return }
                await stopVoice()
            }
        default: break
        }
    }
    /// False only when the iPhone has no network path at all, so a request could not leave it.
    private static func hasNetworkPath() async -> Bool {
        let monitor = NWPathMonitor()
        defer { monitor.cancel() }
        let paths = AsyncStream<Bool> { continuation in
            monitor.pathUpdateHandler = {
                continuation.yield($0.status != .unsatisfied)
                continuation.finish()
            }
            monitor.start(queue: .global(qos: .userInitiated))
        }
        for await path in paths { return path }
        return true
    }
    private func todayTasks(client: JarvisClient, now: Date = Date(), calendar: Calendar = .current) async throws -> [VaultTask] {
        try await WatchDashboardReader(client: client).taskLists(now: now, calendar: calendar).today
    }
    private func dashboard(client: JarvisClient) async throws -> WatchDashboardSnapshot {
        var value = try await WatchDashboardReader(client: client).dashboard()
        // Weight, fat and lean are exactly what the iPhone's widget computed; it carries its own read time.
        if let store = JarvisWidgetSnapshotStore.appGroup(), case .snapshot(let widgets) = store.load() {
            value.composition = widgets.composition.value
        }
        return value
    }
    private func dashboardPage(_ request: WatchRequest) throws -> WatchPageRequest {
        guard let data = request.data else { return .init() }
        guard let page = try? JSONDecoder().decode(WatchPageRequest.self, from: data), page.isValid else { throw WatchFailure.invalidRequest }
        return page
    }
    private func publishContext(health: Data? = nil, dashboard: Data? = nil) {
        var context = WCSession.default.applicationContext
        if let health { context["health"] = health }
        if let dashboard { context["dashboard"] = dashboard }
        try? WCSession.default.updateApplicationContext(context)
    }
    /// A read that started before the last one sent never replaces it.
    private func publishHealth(_ snapshot: WatchHealthSnapshot, data: Data) {
        guard snapshot.generatedAt >= publishedHealthAt else { return }
        publishedHealthAt = snapshot.generatedAt
        publishContext(health: data)
    }
    private func publishDashboard(_ snapshot: WatchDashboardSnapshot, data: Data) {
        if let sent = dashboardSnapshot, snapshot.generatedAt < sent.generatedAt { return }
        dashboardSnapshot = snapshot
        publishContext(dashboard: data)
    }
    private func snapshot(client: JarvisClient) async throws -> WatchHealthSnapshot {
        let now = Date(); let calendar = Calendar.current
        var result = WatchHealthSnapshot(now: now, calendar: calendar)
        if let tasks = try? await todayTasks(client: client, now: now, calendar: calendar) { result.tasksToday = tasks.count }
        // Nil on a refusal or outage, so the Watch never shows it as zero.
        result.taskSummary = try? await WatchDashboardReader(client: client).taskSummary()
        if let targets = try? await JarvisHealthClient(client: client).trainingTargets().targets {
            result.trainingTargetsRead = true
            result.stepGoal = positiveTarget(targets.dailySteps)
            result.gymGoal = positiveTarget(targets.gymSessionsPerWeek)
            result.runGoal = positiveTarget(targets.runSessionsPerWeek)
        }
        // No permission prompts in a background companion request. Missing Health data stays nil.
        let store = HKHealthStore()
        if let steps = try? await healthSum(store, type: .stepCount, start: result.dayStart, end: now, interval: .init(hour: 1)) {
            result.hourlySteps = steps; result.steps = steps.reduce(0, +)
        }
        var mondays = Calendar(identifier: .iso8601); mondays.timeZone = calendar.timeZone
        if let monday = mondays.dateInterval(of: .weekOfYear, for: now)?.start,
           let days = try? await healthSum(store, type: .stepCount, start: monday, end: now) {
            result.weekSteps = Dictionary(days.enumerated().compactMap { offset, steps in
                calendar.date(byAdding: .day, value: offset, to: monday)
                    .map { (JarvisTodayTaskLists.dayKey($0, calendar: calendar), steps) }
            }, uniquingKeysWith: +)
        }
        result.dailyKcal = try? await healthSum(store, type: .activeEnergyBurned, start: result.dayStart, end: now).reduce(0, +)
        result.weeklyKcal = try? await healthSum(store, type: .activeEnergyBurned, start: result.weekStart, end: now).reduce(0, +)
        if let training = try? await watchTraining(client: client).read(since: result.weekStart) {
            // Partial counts would replace good ones on the Watch and drop a workout Apple Health could not give.
            if training.complete {
                let counts = WatchTraining.counts(training.entries, since: result.weekStart, now: now)
                result.gym = counts.gym
                result.runs = counts.runs
            } else {
                result.trainingIncomplete = true
            }
        }
        return result
    }
    private func watchTraining(client: JarvisClient) -> WatchTraining {
        let health = JarvisHealthClient(client: client)
        return WatchTraining(
            saved: JarvisManualWorkoutSource(client: health),
            device: JarvisHealthKitWorkoutSource(requestsAccess: false),
            synced: JarvisSyncedWorkoutSource(client: health)
        )
    }
    func publishSnapshotIfReachable() async {
        await refreshDictationCredential()
        let epoch = generation
        guard let client, WCSession.default.activationState == .activated, WCSession.default.isPaired, WCSession.default.isWatchAppInstalled,
              let snapshot = try? await snapshot(client: client), let data = try? encode(snapshot), epoch == generation else { return }
        publishHealth(snapshot, data: data)
        guard !publishingDashboard else { dashboardOutdated = true; return }
        publishingDashboard = true
        defer { publishingDashboard = false }
        repeat {
            dashboardOutdated = false
            guard var dashboard = try? await dashboard(client: client), epoch == generation else { return }
            if let dashboardBrief, dashboardBrief.isCurrent(at: Date()) { dashboard.brief = dashboardBrief }
            dashboard.homeBriefing = homeBriefing
            guard let bounded = try? dashboard.bounded(), let dashboardData = try? encode(bounded) else { return }
            publishDashboard(bounded, data: dashboardData)
        } while dashboardOutdated
    }
    /// The owner's tasks changed on the iPhone: the ring and lists are read again for the Watch. Changes close
    /// together make one read, and one that arrives during a read makes another.
    func tasksChanged() {
        guard taskRelay == nil else { return }
        taskRelay = Task {
            try? await Task.sleep(for: .seconds(1))
            taskRelay = nil
            await publishSnapshotIfReachable()
        }
    }
    /// The Home briefing store changed: a read, a dismissal, a replacement, an expiry or a sign-out. The Watch gets the
    /// new copy at once, merged into the dashboard snapshot last sent, so it never keeps showing a message the iPhone
    /// no longer shows, and the page behind the glance opens the full text of the same message. Nothing is read again
    /// and no model runs. Before the Watch has asked for a dashboard, or when nobody is signed in, the copy waits for
    /// the next snapshot.
    func homeBriefingChanged(_ briefing: WatchHomeBriefing) {
        homeBriefing = briefing
        guard client != nil, var snapshot = dashboardSnapshot, WCSession.default.activationState == .activated,
              WCSession.default.isPaired, WCSession.default.isWatchAppInstalled else { return }
        snapshot.homeBriefing = homeBriefing
        guard let bounded = try? snapshot.bounded(), let data = try? encode(bounded) else { return }
        dashboardSnapshot = bounded
        publishContext(dashboard: data)
    }
    private func positiveTarget(_ value: Double?) -> Int? {
        guard let value, value.isFinite, value > 0, value < 1_000_000 else { return nil }
        return Int(value)
    }
    private func healthSum(_ store: HKHealthStore, type identifier: HKQuantityTypeIdentifier, start: Date, end: Date, interval: DateComponents = .init(day: 1)) async throws -> [Int] {
        guard let type = HKQuantityType.quantityType(forIdentifier: identifier) else { throw WatchFailure.failed }
        return try await withCheckedThrowingContinuation { continuation in
            let query = HKStatisticsCollectionQuery(quantityType: type, quantitySamplePredicate: HKQuery.predicateForSamples(withStart: start, end: end), options: .cumulativeSum, anchorDate: start, intervalComponents: interval)
            query.initialResultsHandler = { _, collection, error in
                if let error { continuation.resume(throwing: error); return }
                var values: [Int] = []; var found = false
                collection?.enumerateStatistics(from: start, to: end) { statistic, _ in
                    let quantity = statistic.sumQuantity(); found = found || quantity != nil
                    let value = Int(quantity?.doubleValue(for: identifier == .stepCount ? .count() : .kilocalorie()).rounded() ?? 0)
                    if interval.hour == 1 {
                        let hour = Calendar.current.component(.hour, from: statistic.startDate)
                        while values.count <= hour { values.append(0) }
                        values[hour] += value // Merge the repeated clock hour on a daylight-saving transition.
                    } else { values.append(value) }
                }
                if found { continuation.resume(returning: values) } else { continuation.resume(throwing: WatchFailure.unavailable) }
            }
            store.execute(query)
        }
    }
}
