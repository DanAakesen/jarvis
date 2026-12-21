import Foundation
import JarvisCore
import LivePeerPrototype
import Observation
import UIKit

/// Why a Live call is not running, in the words Voice shows. Resolved to copy in `LiveVoiceCopy`.
enum LiveVoiceFailure: Equatable {
    case signInRequired, microphoneOff, voiceRunning, unavailable
    case couldNotStart, couldNotReach, notAvailable
    case stopped, dropped, ended
}

/// What Voice says about the source the Live call was started with, when something needs saying.
struct LiveVoiceSourceNotice: Equatable {
    let text: String
    /// A source that is not on and will not start by itself, as against a picture that is not arriving yet.
    let isProblem: Bool
}

/// The Live 1.2 call behind the Voice screen, used when this device's Voice setting is Live. It is the same call Voice
/// always starts: nothing connects until the usual Voice button is pressed, a fall back never starts Realtime, and a
/// Realtime call is never running beside it. The model owns the one `LiveEntryCall`, the host's receipt timer, the check
/// of held presses against the shared matcher, and the offer of unsent words to Chat. `VoiceScreenModel` is the Voice
/// shell around it and reads it through `onChange`.
///
/// `LivePeerSession` is not observable. `revision` moves on every event and after every action; a light poll catches the
/// changes that arrive with no event (a typed notice, a receipt that settled a press).
@MainActor
@Observable
final class LiveVoiceCall {
    static let shared = LiveVoiceCall()

    /// Runs after every change Voice should see, so the shell can mirror the call's state. Set once by `VoiceScreenModel`.
    @ObservationIgnored var onChange: (() -> Void)?

    /// Names Dan's signed-in owner to the session. The phone has one owner, and the epoch tells the signed-in sessions apart.
    private static let typedOwner = "signed-in"
    private static let pollInterval: Duration = .milliseconds(300)
    private static let typedReceiptWait: Duration = .seconds(12)
    private static let broadcastPoll: Duration = .milliseconds(500)
    /// How long an earlier request may take to end its broadcast: its lease (15 s) with a margin.
    private static let endingBroadcastWait: Duration = .seconds(20)

    private(set) var failure: LiveVoiceFailure?
    private(set) var isPreparing = false
    private(set) var movedToChat = false
    /// Moves each time the system's broadcast sheet is asked for; Voice presents it.
    private(set) var broadcastPickerToken = 0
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
    @ObservationIgnored private var endReported = false
    @ObservationIgnored private var chatOrigin: VoiceHeldPress.LaunchOrigin?
    @ObservationIgnored private var videoState = LiveVideoState()
    // What the camera's statistics last said (counts and the track's state), shown beside its status.
    @ObservationIgnored private var cameraReading: LiveVideoFlowSample?
    // The source Dan started this call with (Chat's Video), nil for none: the only one it may share. The call declares it
    // with the offer, and the host takes the declaration with the offer, so a call started without a source cannot have one
    // added, and a call never shares any other source. Every call asks for its source again; it is never carried over.
    @ObservationIgnored private var callShare: LiveShareSource?
    // `videoSerial` names the camera or screen request still current; a stop or the end of the call voids it.
    @ObservationIgnored private var videoSerial = 0
    @ObservationIgnored private var videoTask: Task<Void, Never>?
    // The screen hand-off lives as long as the model: the media is made again for every call, the feed it takes is the same.
    @ObservationIgnored private let screen = LiveVoiceScreen()

    // MARK: What Voice reads

    var phase: LivePhase {
        _ = revision
        return call?.session.phase ?? .idle
    }

    var isRunning: Bool { phase == .connecting || phase == .live || phase == .degraded }
    var isLive: Bool { phase == .live || phase == .degraded }
    /// A call that was started here has ended. This is Jarvis's own record: only the provider's receipt confirms it closed.
    /// The end is counted when the engine reports it, so the finished call a restart still holds is never taken for the new one.
    var hasEnded: Bool { endReported && (phase == .ended || phase == .fellBack) }
    var isConnecting: Bool { isPreparing || phase == .connecting }

    /// A call can start when none is starting or running and no Realtime call holds the microphone.
    var canStart: Bool { !isPreparing && !isRunning && !VoiceScreenModel.shared.isRealtimeBusy }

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

    /// The live call has video: its source was declared with the offer and the host accepted it.
    var hasVideo: Bool {
        _ = revision
        return isLive && call?.session.videoNegotiated == true
    }

    /// The source this call was started with, while a call is starting or running: the one Voice shows the status of.
    var callSource: LiveShareSource? { isPreparing || isRunning ? callShare : nil }

    /// What that source is doing.
    var shareStatus: LiveVideoState.Status {
        _ = revision
        guard let source = callSource else { return .off }
        return videoState.status(source)
    }

    /// The host withdrew the source on this call. The consent was given with the offer, so only a new call can give it again.
    var shareWithdrawn: Bool {
        _ = revision
        guard let source = callShare else { return false }
        return call?.session.withdrawnShares.contains(source) == true
    }

    /// What the camera's statistics last said, while the camera is starting, on or without a picture: counts and the
    /// track's state, never a frame or anything of the call.
    var cameraFacts: LiveVideoFlowSample? {
        _ = revision
        guard callSource == .camera, shareStatus.isBusy else { return nil }
        return cameraReading
    }

    /// What Voice says about the call's source: the sheet to answer, the camera's counts while its picture is awaited,
    /// a camera that sends no picture (with the counts that show where it stops) or a source that is not on, and why. Nil
    /// while the source is off or on, so a working call says nothing.
    var sourceNotice: LiveVoiceSourceNotice? {
        guard let source = callSource else { return nil }
        switch shareStatus {
        case .noPicture(let fault):
            let facts = source == .camera ? cameraFacts.map(LiveVoiceCopy.cameraFacts) : nil
            return LiveVoiceSourceNotice(
                text: [LiveVoiceCopy.noPicture(fault), facts].compactMap { $0 }.joined(separator: "\n"), isProblem: false
            )
        case .problem(let problem):
            let text = problem == .endedByHost && shareWithdrawn
                ? LiveVoiceCopy.withdrawn(source) : LiveVoiceCopy.problem(problem, source)
            return LiveVoiceSourceNotice(text: text, isProblem: true)
        case .preparing where source == .screen:
            return LiveVoiceSourceNotice(text: LiveVoiceCopy.screenSheet, isProblem: false)
        case .starting where source == .camera:
            // While the picture is awaited, the counts show where it stops if it does not arrive.
            return cameraFacts.map { LiveVoiceSourceNotice(text: LiveVoiceCopy.cameraFacts($0), isProblem: false) }
        case .off, .preparing, .starting, .on:
            return nil
        }
    }

    /// Dan stopped the source, or it stopped by itself, and the call still has it to give back.
    var canStartShare: Bool {
        guard let source = callSource, hasVideo, call?.session.declaredShare == source else { return false }
        return !shareWithdrawn && !shareStatus.isBusy
    }

    // MARK: Dan's actions

    /// Starts the call's source again in the same call, only because Dan asked. Never another source.
    func startShare() {
        guard canStartShare, let source = callShare else { return }
        changeVideo { $0.requested(source) }
        videoSerial += 1
        let mine = videoSerial
        videoTask?.cancel()
        videoTask = Task { [weak self] in await self?.prepareShare(source, serial: mine) }
    }

    /// Stops the call's source at once, or cancels one that has not begun. The call goes on.
    func stopShare() {
        guard let source = callSource else { return }
        let status = videoState.status(source)
        guard status.isBusy else { return }
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
        changeVideo { $0.stopped(source) }
        // The host is told only of a share the phone had asked it for.
        if status != .preparing { call?.session.stopShare(source) }
        if source == .screen { screen.stop() }
        refresh(force: true)
    }

    func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    /// Starts the call, from the usual Voice button. `source` is the one source Dan asked for before it began (Chat's
    /// Video), or nil for audio only. `origin` names the Chat he started from, so what he typed and any press that stayed
    /// uncertain can be found again in that conversation; nil when he did not start from a Chat.
    func start(origin: VoiceHeldPress.LaunchOrigin?, sharing source: LiveShareSource?) {
        guard canStart else { return }
        failure = nil
        movedToChat = false
        endReported = false
        callShare = source
        chatOrigin = origin
        isPreparing = true
        attempt += 1
        let mine = attempt
        startTask?.cancel()
        startTask = Task { [weak self] in await self?.prepare(attempt: mine) }
        changed()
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

    /// Ends the call, or cancels a start that is still preparing. What was typed and not sent goes to Chat with the call.
    func leave() {
        attempt += 1
        startTask?.cancel()
        startTask = nil
        isPreparing = false
        endVideo()
        callShare = nil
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
        changed()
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
            // The source Dan chose is made ready before the offer: the host takes it with the offer, and it starts the
            // moment the call is ready. One that cannot be made ready is not declared, so the call goes on with audio only
            // and says why. Another source is never put in its place.
            var declared: LiveShareSource?
            if let source = callShare {
                videoSerial += 1
                let video = videoSerial
                changeVideo { next in
                    next.callEnded()
                    next.requested(source)
                }
                let ready = await makeReady(source, current: { current() && videoSerial == video })
                guard current(), videoSerial == video else { return }
                if ready {
                    changeVideo { $0.asked(source) }
                    if source == .screen {
                        screen.start { [weak self] in self?.screenBroadcastEnded(serial: video) }
                    }
                    declared = source
                }
            }
            let baseURL = try JarvisComposition.apiBaseURL()
            guard !VoiceScreenModel.shared.isRealtimeBusy else { return finishPreparing(.voiceRunning, attempt: mine) }
            begin(baseURL: baseURL, epoch: epoch, declaring: declared)
            isPreparing = false
            changed()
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

    private func finishPreparing(_ reason: LiveVoiceFailure, attempt mine: Int) {
        guard attempt == mine else { return }
        isPreparing = false
        failure = reason
        endVideo()
        changed()
    }

    /// A call that ended or fell back keeps its own session (and the presses it could not settle) for the next start while
    /// the signed-in session is the same one; anything else starts a new call. `share` is the one source the offer names,
    /// or nil for a call that shares nothing.
    private func begin(baseURL: URL, epoch: Int, declaring share: LiveShareSource?) {
        if let existing = call, self.epoch == epoch, !isRunning {
            existing.session.stageLaunchOrigin(chatOrigin)
            existing.start(offerVideo: share != nil, declaring: share)
            startPolling(serial: serial)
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
        let handoff = self.screen
        let created = LiveEntryCall(
            baseURL: baseURL,
            token: { try await Self.sessionToken() },
            transport: { LiveURLSessionTransport() },
            makeMedia: { [weak self] in
                LiveVoiceNative.makeMedia(
                    session: {
                        guard let self, self.serial == mine else { return nil }
                        return self.call?.session
                    },
                    screen: handoff,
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
        created.start(offerVideo: share != nil, declaring: share)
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
            endReported = true
            endVideo()
            failure = Self.failure(fellBack: code)
        case .ended(let end, let offer):
            endReported = true
            endVideo()
            failure = Self.failure(ended: end)
            if let offer { deliver(offer) } else if end.reconnectable { matchHolds() }
        case .typedHandoff(let offer):
            deliver(offer)
        case .releaseShare(.screen), .shareRefused(.screen, _):
            // The share is over for any reason: the frames stop, and the system's recording ends with them.
            screen.stop()
        default:
            break
        }
        refresh(force: true)
    }

    private static func failure(fellBack code: LiveCode) -> LiveVoiceFailure? {
        switch code {
        case .hangup: nil
        case .localFailure: .couldNotStart
        case .transportLost: .couldNotReach
        default: .notAvailable
        }
    }

    private static func failure(ended end: LiveEnd) -> LiveVoiceFailure? {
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

    // MARK: Camera and screen

    /// Moves the video state and tells Voice only when it changed, so the light poll never redraws for nothing.
    private func changeVideo(_ change: (inout LiveVideoState) -> Void) {
        var next = videoState
        change(&next)
        guard next != videoState else { return }
        videoState = next
        changed()
    }

    /// The phone gets ready for the source, before the host is asked. The camera needs permission. The screen needs the
    /// system's own broadcast sheet, which Dan answers in his own time: nothing here gives up waiting, he cancels. False
    /// when the source cannot be shared, with the reason already in the video state.
    private func makeReady(_ source: LiveShareSource, current: () -> Bool) async -> Bool {
        switch source {
        case .camera:
            guard await VoiceCameraCapture.requestAccess() else {
                if current() { changeVideo { $0.blocked(.camera, .permissionDenied) } }
                return false
            }
        case .screen:
            guard VoiceBroadcastExtension.isInstalled else {
                changeVideo { $0.blocked(.screen, .unavailable) }
                return false
            }
            // An earlier request is still ending its broadcast (a second or two at most, up to its lease
            // when the app was killed): the system's sheet would offer to stop it instead of starting a new one.
            let deadline = ContinuousClock.now + Self.endingBroadcastWait
            while screen.occupant == .endingLive, ContinuousClock.now < deadline {
                try? await Task.sleep(for: Self.broadcastPoll)
                guard current() else { return false }
            }
            // Chat, Voice or Control Center is recording: it is never taken over and never ended from here.
            guard screen.occupant == .free else {
                changeVideo { $0.blocked(.screen, .broadcastBusy) }
                return false
            }
            screen.begin()
            broadcastPickerToken += 1
            while !screen.isBroadcasting {
                try? await Task.sleep(for: Self.broadcastPoll)
                // A newer attempt or the end of the call has already ended this request. It is not touched again: the
                // request now open may be the next attempt's.
                guard current() else { return false }
                if screen.occupant == .elsewhere {
                    screen.stop()
                    changeVideo { $0.blocked(.screen, .broadcastBusy) }
                    return false
                }
                screen.renew()
            }
        }
        return current()
    }

    /// Starts the call's source again in a call that declared it. The camera's permission was given before the offer, and
    /// is asked again because Dan may have turned it off since; the screen needs its broadcast running. Then the host is
    /// told the source has started.
    private func prepareShare(_ source: LiveShareSource, serial mine: Int) async {
        func current() -> Bool { videoSerial == mine && !Task.isCancelled }
        guard await makeReady(source, current: current), current() else { return }
        guard let session = call?.session, isLive else { return }
        changeVideo { $0.asked(source) }
        if source == .screen {
            screen.start { [weak self] in self?.screenBroadcastEnded(serial: mine) }
        }
        session.startShare(source)
        refresh(force: true)
    }

    /// The system's broadcast stopped on its own (Dan used the red recording indicator, or the extension ended).
    private func screenBroadcastEnded(serial mine: Int) {
        guard videoSerial == mine, videoState.screen.isBusy else { return }
        videoTask = nil
        changeVideo { $0.blocked(.screen, .broadcastEnded) }
        call?.session.stopShare(.screen)
        screen.stop()
        refresh(force: true)
    }

    /// Nothing from the camera or the screen outlives the call.
    private func endVideo() {
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
        screen.stop()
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
                self.checkCameraFlow(self.call?.session)
                // An ended call has nothing left to watch; the next start watches again.
                if self.hasEnded {
                    self.pollTask = nil
                    return
                }
            }
        }
    }

    /// Asks the session for a fresh reading of the camera's picture while the camera is shared. The session reads at most
    /// once a second and never twice at once, so the poll can call this on every tick. The verdict reaches Voice through
    /// the next `refresh`, which this ends with.
    private func checkCameraFlow(_ session: LivePeerSession?) {
        guard let session, session.activeShare == .camera else { return }
        let mine = serial
        Task { [weak self] in
            await session.checkCameraFlow()
            guard let self, self.serial == mine else { return }
            self.refresh()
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
            if force { changed() }
            return
        }
        // A share Voice does not show as starting or on is never left running: one that began at ready after Dan
        // stopped it, or after its broadcast ended, is ended at once.
        if session.phase == .live || session.phase == .degraded,
           let active = session.activeShare, !videoState.status(active).isBusy {
            session.stopShare(active)
            return
        }
        let current = [
            "\(session.phase)", "\(session.isMuted)", "\(session.typed.isSending)", "\(session.typed.isAvailable)",
            "\(session.canSendTyped)", session.typed.notice.map { "\($0)" } ?? "",
            "\(session.typedHolds.count)", session.typedReplyNotices.map(\.messageID).joined(separator: ","),
            "\(session.pendingTypedHandoff?.id ?? 0)", session.draft,
            session.activeShare.map { "\($0)" } ?? "", "\(session.videoNegotiated)",
            "\(session.withdrawnShares.contains(.camera))", "\(session.withdrawnShares.contains(.screen))",
        ].joined(separator: "|")
        changeVideo { $0.sending(session.activeShare) }
        if session.activeShare == .camera { changeVideo { $0.flow(session.cameraFlow) } }
        let reading = session.activeShare == .camera ? session.cameraReading : nil
        if reading != cameraReading {
            cameraReading = reading
            changed()
        }
        if force || current != fingerprint {
            fingerprint = current
            changed()
        }
        watchReceipt(session)
    }

    /// Tells Voice. The model is not observable through the session, so the revision moves with every change and the
    /// shell mirrors what it shows.
    private func changed() {
        revision += 1
        onChange?()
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
