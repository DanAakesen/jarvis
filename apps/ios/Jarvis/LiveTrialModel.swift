import Foundation
import JarvisCore
import LivePeerPrototype
import Observation
import UIKit

/// Why a Live call is not running, in the words the page shows. Resolved to copy in `LiveTrialCopy`.
enum LiveTrialFailure: Equatable {
    case signInRequired, microphoneOff, voiceRunning, unavailable
    case couldNotStart, couldNotReach, notAvailable
    case stopped, dropped, ended
}

/// The Settings > Live trial call. Live 1.2 is a separate, explicitly chosen call: nothing here connects until Dan
/// presses Start, a fall back never starts Voice, and normal Voice is untouched (it ends a running Live call before it
/// starts, and Live is refused while Voice is busy). The model owns the one `LiveEntryCall`, the host's receipt timer, the
/// check of held presses against the shared matcher, and the offer of unsent words to Chat.
///
/// `LivePeerSession` is not observable. `revision` moves on every event and after every action; a light poll catches the
/// changes that arrive with no event (a typed notice, a receipt that settled a press).
@MainActor
@Observable
final class LiveTrialModel {
    static let shared = LiveTrialModel()

    /// Names Dan's signed-in owner to the session. The phone has one owner, and the epoch tells the signed-in sessions apart.
    private static let typedOwner = "signed-in"
    private static let pollInterval: Duration = .milliseconds(300)
    private static let typedReceiptWait: Duration = .seconds(12)

    private(set) var failure: LiveTrialFailure?
    private(set) var isPreparing = false
    private(set) var movedToChat = false
    /// Dan's choice, made before Start: the call declares the camera when it is offered, and the camera is on from the
    /// moment the call is ready. The host takes the declaration with the offer, so a call started without it cannot have
    /// the camera added. Kept in memory only, and off again when the app is.
    private(set) var offersCamera = false
    private var revision = 0

    @ObservationIgnored private var call: LiveEntryCall?
    @ObservationIgnored private var epoch: Int?
    // `serial` names the call whose events and timers are still current; `attempt` names the Start still preparing.
    @ObservationIgnored private var serial = 0
    @ObservationIgnored private var attempt = 0
    @ObservationIgnored private var startTask: Task<Void, Never>?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var receiptTask: Task<Void, Never>?
    @ObservationIgnored private var receiptMessageID: String?
    @ObservationIgnored private var matchTask: Task<Void, Never>?
    @ObservationIgnored private var fingerprint = ""
    @ObservationIgnored private var chatOrigin: VoiceHeldPress.LaunchOrigin?
    @ObservationIgnored private var videoState = LiveVideoState()
    // `videoSerial` names the camera request still current; a stop or the end of the call voids it.
    @ObservationIgnored private var videoSerial = 0
    @ObservationIgnored private var videoTask: Task<Void, Never>?

    // MARK: What the page reads

    var phase: LivePhase {
        _ = revision
        return call?.session.phase ?? .idle
    }

    var isRunning: Bool { phase == .connecting || phase == .live || phase == .degraded }
    var isLive: Bool { phase == .live || phase == .degraded }
    /// A call that was started here has ended. This is Jarvis's own record: only the provider's receipt confirms it closed.
    var hasEnded: Bool { phase == .ended || phase == .fellBack }
    var isConnecting: Bool { isPreparing || phase == .connecting }

    var canStart: Bool { !isPreparing && !isRunning && !voiceIsBusy }

    /// Live and Voice never share the microphone; Start waits until the Voice call has ended.
    var voiceIsBusy: Bool { VoiceScreenModel.shared.isVoiceBusy }

    var isMuted: Bool {
        _ = revision
        return call?.session.isMuted ?? false
    }

    var draft: String {
        _ = revision
        return call?.session.draft ?? ""
    }

    var canSend: Bool {
        _ = revision
        return call?.session.canSendTyped ?? false
    }

    var isSending: Bool {
        _ = revision
        return call?.session.typed.isSending ?? false
    }

    var isTypingAvailable: Bool {
        _ = revision
        return call?.session.typed.isAvailable ?? false
    }

    /// The core's notice for the last press, except "no reply", which the reply notices below already carry.
    var typedNotice: VoiceTypedInput.Notice? {
        _ = revision
        guard let notice = call?.session.typed.notice, notice != .unanswered else { return nil }
        return notice
    }

    var replyNotices: [LiveReplyNotice] {
        _ = revision
        return call?.session.typedReplyNotices ?? []
    }

    /// The live call has video: the camera was declared with the offer and the host accepted it.
    var hasVideo: Bool {
        _ = revision
        return isLive && call?.session.videoNegotiated == true
    }

    /// What the camera is doing.
    var camera: LiveVideoState.Status {
        _ = revision
        return videoState.camera
    }

    /// The host withdrew the camera on this call. The consent was given with the offer, so only a new call can give it again.
    var cameraWithdrawn: Bool {
        _ = revision
        return call?.session.withdrawnShares.contains(.camera) == true
    }

    /// Dan stopped the camera, or it stopped by itself, and the call still has the camera to give back.
    var canStartCamera: Bool { hasVideo && !cameraWithdrawn && !camera.isBusy }

    // MARK: Dan's actions

    func setOffersCamera(_ on: Bool) {
        guard !isPreparing, !isRunning else { return }
        offersCamera = on
    }

    /// Starts the camera again in the same call, only because Dan asked.
    func startCamera() {
        guard canStartCamera else { return }
        changeVideo { $0.requested(.camera) }
        videoSerial += 1
        let mine = videoSerial
        videoTask?.cancel()
        videoTask = Task { [weak self] in await self?.prepareCamera(serial: mine) }
    }

    /// Stops the camera at once, or cancels one that has not begun. The call goes on.
    func stopCamera() {
        let status = videoState.camera
        guard status.isBusy else { return }
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
        changeVideo { $0.stopped(.camera) }
        // The host is told only of a share the phone had asked it for.
        if status != .preparing { call?.session.stopShare(.camera) }
        refresh(force: true)
    }

    func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    func start() {
        guard canStart else { return }
        failure = nil
        movedToChat = false
        isPreparing = true
        attempt += 1
        let mine = attempt
        startTask?.cancel()
        startTask = Task { [weak self] in await self?.prepare(attempt: mine) }
    }

    /// End a running call, or cancel one that is still preparing.
    func end() {
        if isPreparing {
            leave()
            return
        }
        guard isRunning else { return }
        endVideo()
        if let call { hangUp(call) }
        refresh(force: true)
    }

    /// The hang-up is written first and the peer connection is let go once the host has heard it, a moment later. When Dan
    /// has just left the app that moment is spent in the background, so the app asks to stay awake for it.
    private func hangUp(_ call: LiveEntryCall) {
        let lease = JarvisBackgroundTaskLease()
        let task = UIApplication.shared.beginBackgroundTask(withName: "jarvis.live.hangup") { [lease] in
            _ = lease.end(synchronous: true)
        }
        lease.install(task)
        call.hangUp(whenPeerReleased: { _ = lease.end(synchronous: true) })
    }

    func toggleMute() {
        guard let session = call?.session, isLive else { return }
        session.setMuted(!session.isMuted)
        refresh(force: true)
    }

    func setDraft(_ text: String) {
        call?.session.setDraft(text)
        refresh(force: true)
    }

    func send() {
        guard let session = call?.session, session.canSendTyped else { return }
        session.sendTyped()
        refresh(force: true)
    }

    func dismissTypedNotice() {
        call?.session.dismissTypedNotice()
        refresh(force: true)
    }

    func dismissReplyNotice(messageID: String) {
        call?.session.dismissReplyNotice(messageID: messageID)
        refresh(force: true)
    }

    /// Dan left the page or the app. A call nobody can see or end is never left running, and what he typed goes to Chat.
    func leave() {
        attempt += 1
        startTask?.cancel()
        startTask = nil
        isPreparing = false
        endVideo()
        // The call's own events still count while it ends: they carry the handoff to Chat.
        if let call {
            hangUp(call)
            call.abandonResumption()
        }
        serial += 1
        stopWatching()
        call = nil
        epoch = nil
        failure = nil
        movedToChat = false
        fingerprint = ""
        revision += 1
    }

    /// The Chat Dan left to open Settings, named by that Chat as it went. A call started from here begins from it, so what
    /// he typed and any press that stayed uncertain can be found again in that conversation. Nil when he reached Settings
    /// from anywhere else: nothing is ever taken from the Chat that happens to be open when the call ends.
    func rememberChatOrigin(_ origin: VoiceHeldPress.LaunchOrigin?) {
        chatOrigin = origin
    }

    /// Voice is about to start: the two never share the microphone, so a Live call that is starting or running ends first.
    /// Nothing happens while Live is idle.
    func yieldToVoice() {
        guard isPreparing || isRunning else { return }
        leave()
    }

    // MARK: Starting

    private func prepare(attempt mine: Int) async {
        func current() -> Bool { attempt == mine && !Task.isCancelled }
        guard let epoch = VoiceScreenModel.shared.typedHandoffEpoch else {
            return finishPreparing(.signInRequired, attempt: mine)
        }
        do {
            guard try await KeychainTokenStore().read() != nil else { throw JarvisClientError.signInRequired }
            guard current() else { return }
            guard await VoiceAudioEngine.requestMicrophonePermission() else {
                return finishPreparing(.microphoneOff, attempt: mine)
            }
            guard current() else { return }
            // The camera starts the moment the call is ready, so the phone's permission is asked now, before the offer.
            // Without it the call goes on with audio only and says why.
            var declaresCamera = false
            if offersCamera {
                changeVideo { next in
                    next.callEnded()
                    next.requested(.camera)
                }
                declaresCamera = await VoiceCameraCapture.requestAccess()
                guard current() else { return }
                if declaresCamera {
                    changeVideo { $0.asked(.camera) }
                } else {
                    changeVideo { $0.blocked(.camera, .permissionDenied) }
                }
            }
            let baseURL = try JarvisComposition.apiBaseURL()
            guard !VoiceScreenModel.shared.isVoiceBusy else { return finishPreparing(.voiceRunning, attempt: mine) }
            begin(baseURL: baseURL, epoch: epoch, declaresCamera: declaresCamera)
            isPreparing = false
        } catch let error as JarvisClientError {
            if case .signInRequired = error {
                finishPreparing(.signInRequired, attempt: mine)
            } else {
                finishPreparing(.unavailable, attempt: mine)
            }
        } catch {
            finishPreparing(.unavailable, attempt: mine)
        }
    }

    private func finishPreparing(_ reason: LiveTrialFailure, attempt mine: Int) {
        guard attempt == mine else { return }
        isPreparing = false
        failure = reason
        changeVideo { $0.callEnded() }
    }

    /// A call that ended or fell back keeps its own session (and the presses it could not settle) for the next Start while
    /// the signed-in session is the same one; anything else starts a new call.
    private func begin(baseURL: URL, epoch: Int, declaresCamera: Bool) {
        if let existing = call, self.epoch == epoch, !isRunning {
            existing.session.stageLaunchOrigin(chatOrigin)
            existing.start(offerVideo: declaresCamera, declaring: .camera)
            refresh(force: true)
            return
        }
        if let old = call {
            old.abandonResumption()
            stopWatching()
        }
        serial += 1
        let mine = serial
        self.epoch = epoch
        let created = LiveEntryCall(
            baseURL: baseURL,
            token: { try await Self.sessionToken() },
            transport: { LiveURLSessionTransport() },
            makeMedia: { [weak self] in
                LiveTrialNative.makeMedia(
                    session: {
                        guard let self, self.serial == mine else { return nil }
                        return self.call?.session
                    },
                    captureFailed: { source in
                        guard let self, self.serial == mine else { return }
                        self.changeVideo { $0.captureFailed(source) }
                    })
            },
            typedOwner: Self.typedOwner,
            typedOwnerEpoch: epoch,
            onEvent: { [weak self] event in self?.receive(event, serial: mine) }
        )
        call = created
        fingerprint = ""
        startPolling(serial: mine)
        created.session.stageLaunchOrigin(chatOrigin)
        created.start(offerVideo: declaresCamera, declaring: .camera)
        refresh(force: true)
    }

    /// The same owner session token Voice uses, read when the socket opens, so a token refreshed since is the one sent.
    nonisolated private static func sessionToken() async throws -> String {
        guard let token = try await KeychainTokenStore().read() else { throw JarvisClientError.signInRequired }
        return token
    }

    // MARK: Events

    private func receive(_ event: LivePeerEvent, serial mine: Int) {
        guard mine == serial else { return }
        changeVideo { $0.apply(event) }
        switch event {
        case .fellBack(let code):
            endVideo()
            failure = Self.failure(fellBack: code)
        case .ended(let end, let offer):
            endVideo()
            failure = Self.failure(ended: end)
            if let offer { deliver(offer) } else if end.reconnectable { matchHolds() }
        case .typedHandoff(let offer):
            deliver(offer)
        default:
            break
        }
        refresh(force: true)
    }

    private static func failure(fellBack code: LiveCode) -> LiveTrialFailure? {
        switch code {
        case .hangup: nil
        case .localFailure: .couldNotStart
        case .transportLost: .couldNotReach
        default: .notAvailable
        }
    }

    private static func failure(ended end: LiveEnd) -> LiveTrialFailure? {
        switch end.reason {
        case .hangup: nil
        case .revoked, "replaced": .stopped
        case .transportLost, .desynchronised: .dropped
        default: .ended
        }
    }

    /// The unsent words and the presses the call could not settle go to the same inbox a Voice call uses, so Chat takes
    /// them once and keeps a press apart. Nothing is sent from here. The session keeps them until Chat has them.
    private func deliver(_ offer: LiveTypedHandoffOffer) {
        guard let session = call?.session else { return }
        if let epoch, VoiceScreenModel.shared.depositLiveHandoff(offer.handoff, epoch: epoch) {
            session.confirmTypedHandoff(offer.id)
            movedToChat = true
        } else {
            session.refuseTypedHandoff(offer.id)
        }
    }

    // MARK: Camera

    /// Moves the video state and tells the page only when it changed, so the light poll never redraws for nothing.
    private func changeVideo(_ change: (inout LiveVideoState) -> Void) {
        var next = videoState
        change(&next)
        guard next != videoState else { return }
        videoState = next
        revision += 1
    }

    /// Starts the camera again in a call that was declared with it. The permission was given before the offer, and is
    /// asked again here because Dan may have turned it off since; then the host is told the camera has started.
    private func prepareCamera(serial mine: Int) async {
        func current() -> Bool { videoSerial == mine && !Task.isCancelled }
        let allowed = await VoiceCameraCapture.requestAccess()
        guard current() else { return }
        guard allowed else { return changeVideo { $0.blocked(.camera, .permissionDenied) } }
        guard let session = call?.session, isLive else { return }
        changeVideo { $0.asked(.camera) }
        session.startShare(.camera)
        refresh(force: true)
    }

    /// Nothing from the camera outlives the call, the page or the app.
    private func endVideo() {
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
        changeVideo { $0.callEnded() }
    }

    // MARK: Watching

    private func startPolling(serial mine: Int) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.pollInterval)
                guard let self, self.serial == mine else { return }
                // Signing out, or another account, ends the call; its words go nowhere because the inbox refuses them.
                if let epoch = self.epoch, epoch != VoiceScreenModel.shared.typedHandoffEpoch, self.isRunning {
                    if let call = self.call { self.hangUp(call) }
                }
                self.refresh()
            }
        }
    }

    private func stopWatching() {
        pollTask?.cancel()
        pollTask = nil
        receiptTask?.cancel()
        receiptTask = nil
        receiptMessageID = nil
        matchTask?.cancel()
        matchTask = nil
    }

    private func refresh(force: Bool = false) {
        guard let session = call?.session else {
            if force { revision += 1 }
            return
        }
        let current = [
            "\(session.phase)", "\(session.isMuted)", "\(session.typed.isSending)", "\(session.typed.isAvailable)",
            "\(session.canSendTyped)", session.typed.notice.map { "\($0)" } ?? "",
            "\(session.typedHolds.count)", session.typedReplyNotices.map(\.messageID).joined(separator: ","),
            "\(session.pendingTypedHandoff?.id ?? 0)", session.draft,
            session.activeShare.map { "\($0)" } ?? "", "\(session.videoNegotiated)",
            "\(session.withdrawnShares.contains(.camera))",
        ].joined(separator: "|")
        changeVideo { $0.sending(session.activeShare) }
        if force || current != fingerprint {
            fingerprint = current
            revision += 1
        }
        watchReceipt(session)
    }

    /// The host owns the one receipt timer: it belongs to the press the session is waiting on, and stops when that is
    /// another press or none. When it runs out the press is unknown, and the owner's records are asked.
    private func watchReceipt(_ session: LivePeerSession) {
        let pending = session.typedPendingMessageID
        guard pending != receiptMessageID else { return }
        receiptTask?.cancel()
        receiptTask = nil
        receiptMessageID = pending
        guard let pending else { return }
        let mine = serial
        receiptTask = Task { [weak self] in
            try? await Task.sleep(for: Self.typedReceiptWait)
            guard !Task.isCancelled, let self, self.serial == mine, let session = self.call?.session,
                  session.typedPendingMessageID == pending else { return }
            session.typedReceiptTimedOut(pending)
            self.matchHolds()
            self.refresh(force: true)
        }
    }

    /// Asks the owner's own records (the shared exact lookup, then a bounded History read) whether a press the call lost
    /// track of was stored. The session runs the shared matcher and settles by its own rules: it only reads, a press the
    /// server does not confirm or cannot be read for stays with its words and goes to Chat with the call, and nothing is
    /// sent again.
    private func matchHolds() {
        guard let session = call?.session, let epoch, epoch == VoiceScreenModel.shared.typedHandoffEpoch,
              !session.typedHolds.isEmpty else { return }
        matchTask?.cancel()
        let mine = serial
        matchTask = Task { [weak self] in
            guard let client = try? JarvisComposition.makeClient(accessTokenProvider: MissingVoiceAccessTokenProvider()) else {
                return
            }
            let chat = JarvisChatClient(client: client)
            await session.reconcileTyped(
                checking: { try await chat.submission($0) },
                readPage: { sessionID, before in
                    try? await chat.history(limit: VoicePressHistorySearch.pageSize, before: before, sessionId: sessionID)
                },
                readMessage: { sessionID, id in
                    try? await chat.storedMessage(id: id, sessionId: sessionID)
                }
            )
            guard !Task.isCancelled, let self, self.serial == mine else { return }
            self.refresh(force: true)
        }
    }
}
