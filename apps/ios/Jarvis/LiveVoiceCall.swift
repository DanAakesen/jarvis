import Foundation
import JarvisCore
import LivePeerPrototype
import Observation
import UIKit

/// Why a Live call is not running, in the words Voice shows. Resolved to copy in `LiveVoiceCopy`.
enum LiveVoiceFailure: Equatable {
    case signInRequired, microphoneOff, voiceRunning, unavailable
    case couldNotStart, couldNotReach, notAvailable
    /// `replaced` is the host ending this call because a newer Live call took its place: the host's own reason, not a fault.
    case stopped, replaced, dropped, ended
    /// The host no longer holds the dropped call's conversation, so nothing was started. Start again is a new call.
    case notRejoined
    /// The same, from a host that cannot check for other calls: Start again only asks to return, so End comes first.
    case cannotRejoin
    /// The host started nothing: another call runs, or it cannot tell whether one does.
    case callActive, callUnknown
    /// The host refused the Home message the call was opened for, before it created anything: the message changed, or it
    /// can no longer be found. No call started, and none starts by itself without the message.
    case briefingStale, briefingUnavailable
}

/// What Voice says about the camera or screen Dan asked for last, when something needs saying.
struct LiveVoiceSourceNotice: Equatable {
    /// What Dan can press about it. No capture is started or stopped without that press.
    enum Recovery: Equatable {
        /// A source with no picture: stop it and ask for it again, or only stop it.
        case restart(LiveShareSource)
        case stop(LiveShareSource)
        /// A source that is not on: ask for it again.
        case retry(LiveShareSource)
        case openSettings
    }

    let text: String
    /// A source that is not on and will not start by itself, as against a picture that is not arriving yet.
    let isProblem: Bool
    var recovery: Recovery?
}

/// The Home message a running Live call was opened for is lost, and where Dan's first ask stood when it was: `notSent` is
/// that ask withheld before it left, `interrupted` is that ask already sent and given no answer. The status is why.
enum LiveBriefingNotice: Equatable {
    case notSent(VoiceHomeBriefingStatus)
    case interrupted(VoiceHomeBriefingStatus)
}

/// The Live 1.2 call behind the Voice screen, used when the server's Voice model is Live. It is the same call Voice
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
    /// What this call handed to Chat: words Dan had not sent, and presses whose outcome nobody knows.
    private(set) var movedUnsentWords = false
    private(set) var movedUnconfirmedPresses = false
    /// The Home message the call was opened for had changed or gone, and the host said so for Dan's first ask: either that
    /// ask was withheld before it was sent, or it was sent and then interrupted (`LiveBriefingNotice`). Set from the host's
    /// own frames, the first loss only, until Dan dismisses it or the next call starts. A message that was taken shows nothing.
    private(set) var briefingNotice: LiveBriefingNotice?
    /// Moves each time the system's broadcast sheet is asked for; Voice presents it.
    private(set) var broadcastPickerToken = 0
    /// Dan hid the picture of what the camera sends. The camera goes on sending, and Voice still says so.
    private(set) var isPreviewHidden = false
    private var revision = 0
    // What was said in this call, for Voice's captions. Kept in memory only, and dropped by the next start or Dan's End.
    @ObservationIgnored private var captionState = LiveCaptions()

    var captions: VoiceCaptions { captionState.captions }

    // The running call's camera, for the picture of what it sends. The call's media owns it.
    @ObservationIgnored private weak var cameraFeed: (any LiveCameraFeed)?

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
    // The Home message Dan opened this call to discuss (its id and revision, never its text), carried by the first offer of
    // the call that begins from this Start and by nothing else.
    @ObservationIgnored private var homeBriefing: JarvisHomeBriefingRef?
    @ObservationIgnored private var videoState = LiveVideoState()
    // What the camera's statistics last said (counts and the track's state), shown beside its status.
    @ObservationIgnored private var cameraReading: LiveVideoFlowSample?
    @ObservationIgnored private var shownFraming: CameraFraming?
    // The source Dan asked for last: Chat's Video at the start of the call, then whichever he started from the "+" popup.
    // Voice's notice and the camera's counts are about this one. Nothing starts a source for him: a source starts only
    // from his choice, and every call asks again; it is never carried over.
    @ObservationIgnored private var callShare: LiveShareSource?
    // `videoSerial` names the camera or screen request still being made ready; a cancel, a newer request or the end of the
    // call voids it. A source that is already sending is not a request, so stopping it leaves a newer request alone.
    @ObservationIgnored private var videoSerial = 0
    @ObservationIgnored private var videoTask: Task<Void, Never>?
    // `screenRun` names the screen share that is running, so its end is heard only while it is the one running.
    @ObservationIgnored private var screenRun = 0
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

    /// The host refused the call's Home message before creating anything. This is not a call that opened: it has no usage
    /// record to check, and it is not offered one.
    var refusedHomeBriefing: Bool { failure == .briefingStale || failure == .briefingUnavailable }

    var isMuted: Bool {
        _ = revision
        return call?.session.isMuted ?? false
    }

    var isInterrupted: Bool {
        _ = revision
        return call?.session.isInterrupted ?? false
    }

    /// Dan can be heard now: the transport is up and the microphone is going out (or he holds it muted).
    var canSendAudio: Bool {
        _ = revision
        return call?.session.canSendAudio ?? false
    }

    var isTransportDown: Bool {
        _ = revision
        return call?.session.sendReadiness.isDisconnected ?? false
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

    /// Only the current binding can give the conversation a voice session.
    var conversationID: String? {
        _ = revision
        return isLive ? call?.session.binding?.sessionId : nil
    }

    /// Dan's Start behind the live call, so a later call is told apart even when it continues the same conversation.
    var liveStartNumber: Int? { isLive ? attempt : nil }
    var messagesCall: JarvisMessageDraft.Call? {
        guard let sessionID = conversationID, let start = liveStartNumber,
              let grantID = call?.session.callGrantID else { return nil }
        return .init(sessionID: sessionID, grantID: grantID, start: start)
    }
    /// A screen share goes on behind other apps, so it sees whatever they show.
    var isSharingScreen: Bool { status(.screen).isBusy }

    /// The work the call has seen start and not finish: its own, the lookups for typed messages and what the host kept
    /// running through a reconnect. A watch registration is left out. Voice only shows it; nothing is said or asked.
    var runningWork: Set<String> {
        _ = revision
        guard isLive, let session = call?.session else { return [] }
        let running = Array(session.work.values) + session.hostLookups + session.retainedWork
        return Set(running.filter { $0.tool != "watch_for_change" }
            .map { "\($0.epoch)/\($0.delegationId ?? "")/\($0.callId)" })
    }

    /// The live call has a video section: the host accepted the offer's video, with a source or with the reservation.
    var hasVideo: Bool {
        _ = revision
        return isLive && call?.session.videoNegotiated == true
    }

    /// The call is live and the host did not take its video, so a camera or screen cannot be added to it. Only a new call
    /// can have one, and nothing here starts it.
    var lacksVideo: Bool {
        _ = revision
        return isLive && call?.session.videoNegotiated != true
    }

    /// The source Dan asked for last, while a call is starting or running: the one the notice is about.
    var callSource: LiveShareSource? { isPreparing || isRunning ? callShare : nil }

    /// What one source is doing.
    func status(_ source: LiveShareSource) -> LiveVideoState.Status {
        _ = revision
        return isPreparing || isRunning ? videoState.status(source) : .off
    }

    /// What the source Dan asked for last is doing.
    var shareStatus: LiveVideoState.Status {
        guard let source = callSource else { return .off }
        return status(source)
    }

    /// The host withdrew the source on this call. It stays withdrawn for the rest of the call, and the other one is not
    /// put in its place.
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

    /// What Voice says about the call's source: the sheet to answer, a camera whose picture is awaited or missing (with
    /// the counts that show where it stops) or a source that is not on, and why, with what Dan can do about it. Nil while
    /// the source is off or on, so a working call says nothing.
    var sourceNotice: LiveVoiceSourceNotice? {
        guard let source = callSource else { return nil }
        let facts = source == .camera ? cameraFacts.map(LiveVoiceCopy.cameraFacts) : nil
        func lines(_ first: String) -> String { [first, facts].compactMap { $0 }.joined(separator: "\n") }
        // The chosen zoom cannot be framed, so nothing is being sent; another zoom or Stop are the ways on.
        if source == .camera, let zoom = cameraFraming?.unavailable {
            return LiveVoiceSourceNotice(
                text: JarvisVoiceLocalization.string(.cameraZoomUnavailable, zoom: zoom), isProblem: true,
                recovery: .stop(source))
        }
        switch shareStatus {
        case .noPicture(let fault):
            // A host that did not take the video gets nothing from another start.
            return LiveVoiceSourceNotice(
                text: lines(LiveVoiceCopy.noPicture(fault)), isProblem: false,
                recovery: fault != .notAccepted && canRestartShare(source) ? .restart(source) : .stop(source)
            )
        case .problem(let problem):
            let text = problem == .endedByHost && shareWithdrawn
                ? LiveVoiceCopy.withdrawn(source) : LiveVoiceCopy.problem(problem, source)
            return LiveVoiceSourceNotice(text: text, isProblem: true, recovery: recovery(from: problem, source))
        case .preparing where source == .screen:
            return LiveVoiceSourceNotice(text: LiveVoiceCopy.screenSheet, isProblem: false)
        case .starting where source == .camera:
            return LiveVoiceSourceNotice(text: lines(LiveVoiceCopy.cameraStarting), isProblem: false)
        case .off, .preparing, .starting, .on:
            return nil
        }
    }

    private func recovery(from problem: LiveVideoProblem, _ source: LiveShareSource) -> LiveVoiceSourceNotice.Recovery? {
        switch problem {
        case .permissionDenied: .openSettings
        case .captureFailed, .refused, .endedByHost, .broadcastEnded, .broadcastBusy, .leftApp, .phoneLocked:
            canStartShare(source) ? .retry(source) : nil
        case .notAllowed, .noVideo, .unavailable: nil
        }
    }

    /// What the camera is sending, while it is shared. The picture Dan is shown is the track the call sends, so there is
    /// no second capture, and there is none once the share is over.
    var cameraPreviewFeed: (any LiveCameraFeed)? {
        switch status(.camera) {
        case .starting, .on, .noPicture: cameraFeed
        case .off, .preparing, .problem: nil
        }
    }

    var canFlipCamera: Bool { cameraPreviewFeed?.canFlipCamera == true }

    /// The zoom choices of the camera being sent and what it frames.
    var cameraFraming: CameraFraming? {
        _ = revision
        return cameraPreviewFeed?.cameraFraming
    }

    func setCameraZoom(_ choice: CameraZoomChoice) {
        cameraPreviewFeed?.setCameraZoom(choice)
        changed()
    }

    /// The source can be started now, in this call: the call has video (the offer carried it and the host accepted it),
    /// the host has not withdrawn the source, the source is not already running, and the call's own rules allow it.
    /// Another source that is running does not stop it: Dan is switching.
    func canStartShare(_ source: LiveShareSource) -> Bool {
        guard hasVideo, call?.session.canStartShare(source) == true else { return false }
        return !status(source).isBusy
    }

    // MARK: Dan's actions

    /// Starts the source in this call, only because Dan asked for it, and never another source in its place. A source
    /// already running keeps running while the new one is made ready, and is stopped just before the new one starts, so
    /// a switch that cannot start (permission off, a recording already running, Dan cancelling) loses nothing.
    func startShare(_ source: LiveShareSource) {
        guard canStartShare(source) else {
            // Chat's Video can ask on a call without video; say so instead of doing nothing.
            if lacksVideo {
                callShare = source
                changeVideo { $0.requested(source) }
                changeVideo { $0.blocked(source, .noVideo) }
            }
            return
        }
        // A source still waiting for permission or the system's sheet has not reached the host: the newer choice replaces it.
        for waiting in LiveShareSource.allCases where waiting != source && videoState.status(waiting) == .preparing {
            stopSource(waiting)
        }
        callShare = source
        if source == .camera { isPreviewHidden = false }
        changeVideo { $0.requested(source) }
        videoSerial += 1
        let mine = videoSerial
        videoTask?.cancel()
        videoTask = Task { [weak self] in await self?.prepareShare(source, serial: mine) }
    }

    /// Stops one source at once, or cancels one that has not begun. The call, its audio and anything it is looking up go on.
    func stopShare(_ source: LiveShareSource) {
        guard isPreparing || isRunning, videoState.status(source).isBusy else { return }
        if videoState.status(source) == .preparing { cancelPreparingShare() }
        stopSource(source)
        refresh(force: true)
    }

    /// Dan left the app during a live call. The camera never runs behind another app and does not start again by itself.
    /// A screen share is Dan's own choice to show other apps, so it goes on.
    func appLeft() { suspendShare(.camera, because: .leftApp) }

    /// The phone locked: nothing on a locked phone is shared.
    func phoneLocked() { suspendShare(.screen, because: .phoneLocked) }

    private func suspendShare(_ source: LiveShareSource, because problem: LiveVideoProblem) {
        guard isLive else { return }
        let status = videoState.status(source)
        guard status.isBusy else { return }
        if status == .preparing { cancelPreparingShare() }
        changeVideo { $0.blocked(source, problem) }
        if status != .preparing { call?.session.stopShare(source) }
        if source == .screen { stopScreen() }
        refresh(force: true)
    }

    private func cancelPreparingShare() {
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
    }

    /// Dan's tap on a source that shows no picture: it is stopped and asked for again in the same call. Nothing is
    /// stopped unless the call can start it again.
    func restartShare(_ source: LiveShareSource) {
        guard canRestartShare(source) else { return }
        stopShare(source)
        startShare(source)
    }

    private func canRestartShare(_ source: LiveShareSource) -> Bool {
        hasVideo && call?.session.canStartShare(source) == true
    }

    func openSettings() {
        guard let url = URL(string: UIApplication.openSettingsURLString) else { return }
        UIApplication.shared.open(url)
    }

    /// Starts the call, from the usual Voice button. `source` is the one source Dan asked for before it began (Chat's
    /// Video), or nil for audio only. `origin` names the Chat he started from, so what he typed and any press that stayed
    /// uncertain can be found again in that conversation; nil when he did not start from a Chat. `homeBriefing` is the one
    /// Home message he opened Voice from, when he did: it rides this start's first offer only, and a refusal of it ends
    /// the start with its reason instead of starting a plain call.
    func start(
        origin: VoiceHeldPress.LaunchOrigin?, sharing source: LiveShareSource?,
        homeBriefing ref: JarvisHomeBriefingRef? = nil
    ) {
        guard canStart else { return }
        // Start again after a loss asks for the same conversation: its captions and Dan's mute stay. A Home message,
        // another sign-in or Dan's own End makes a new call, which starts clean.
        let returns = ref == nil && call?.session.continuableConversationID != nil
            && epoch == VoiceScreenModel.shared.typedHandoffEpoch
        if returns {
            captionState.startSession()
        } else {
            captionState = LiveCaptions()
            call?.session.setMuted(false)
        }
        failure = nil
        briefingNotice = nil
        movedUnsentWords = false
        movedUnconfirmedPresses = false
        endReported = false
        callShare = source
        isPreviewHidden = false
        chatOrigin = origin
        homeBriefing = ref
        isPreparing = true
        attempt += 1
        let mine = attempt
        startTask?.cancel()
        startTask = Task { [weak self] in await self?.prepare(attempt: mine) }
        changed()
    }

    /// End a running call, or cancel one that is still preparing. A call that dropped could still resume; Dan's End gives
    /// that up, so what he typed and any press without a confirmed outcome reach Chat now. A new session's reset is not
    /// Dan's End (`byDan` false): the saved conversation stays as it is.
    func end(byDan: Bool = true) {
        captionState = LiveCaptions()
        if byDan {
            // Also after a relaunch, when no call object exists to give the conversation up.
            VoiceLiveRecovery().save(nil)
        } else {
            call?.stopSavingConversation()
        }
        if isPreparing {
            leave()
            return
        }
        guard isRunning else {
            call?.abandonResumption()
            return
        }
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

    /// Dan dismisses the notice that his first ask was withheld or interrupted. The call goes on, and the message does not
    /// come back.
    func dismissBriefingNotice() {
        guard briefingNotice != nil else { return }
        briefingNotice = nil
        changed()
    }

    /// Ends the call, or cancels a start that is still preparing. What was typed and not sent goes to Chat with the call.
    /// The saved conversation stays as it is: a lapsed session keeps it, while Dan's End and sign-out remove it themselves.
    func leave() {
        attempt += 1
        startTask?.cancel()
        startTask = nil
        isPreparing = false
        homeBriefing = nil
        briefingNotice = nil
        endVideo()
        callShare = nil
        // The call's own events still count while it ends: they carry the handoff to Chat.
        if let call {
            call.stopSavingConversation()
            hangUp(call)
            call.abandonResumption()
        }
        serial += 1
        stopWatching()
        call = nil
        epoch = nil
        captionState = LiveCaptions()
        failure = nil
        movedUnsentWords = false
        movedUnconfirmedPresses = false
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
            // and says why, and so is one Dan cancels while it is made ready. Another source is never put in its place;
            // either can still be started from the "+" popup once the call is live.
            var declared: LiveShareSource?
            changeVideo { $0.callEnded() }
            if let source = callShare {
                videoSerial += 1
                let video = videoSerial
                changeVideo { $0.requested(source) }
                let ready = await makeReady(source, current: { current() && videoSerial == video })
                guard current() else { return }
                if ready, videoSerial == video {
                    changeVideo { $0.asked(source) }
                    if source == .screen { startScreen() }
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
    /// or nil when Dan chose none. Every offer also reserves the video section, so either source can be started from the
    /// "+" popup during the call; a host that does not offer the reservation gets an audio-only call, said in the popup.
    private func begin(baseURL: URL, epoch: Int, declaring share: LiveShareSource?) {
        // A Home message rides a first offer only: the earlier call's socket still holds a call, so an offer on it would
        // be a reconnect and the host ends a reconnect that adds a message. A start with one is a new call on a new socket.
        // It is spent here: nothing offers it again.
        let message = homeBriefing
        homeBriefing = nil
        if message == nil, let existing = call, self.epoch == epoch, !isRunning {
            existing.session.stageLaunchOrigin(chatOrigin)
            existing.start(offerVideo: true, declaring: share, reserving: true)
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
                let media = LiveVoiceNative.makeMedia(
                    session: {
                        guard let self, self.serial == mine else { return nil }
                        return self.call?.session
                    },
                    screen: handoff,
                    captureFailed: { source in
                        guard let self, self.serial == mine else { return }
                        self.changeVideo { $0.captureFailed(source) }
                    })
                if let self, self.serial == mine { self.cameraFeed = media }
                return media
            },
            typedOwner: Self.typedOwner,
            typedOwnerEpoch: epoch,
            recovery: VoiceLiveRecovery(),
            onEvent: { [weak self] event in self?.receive(event, serial: mine) }
        )
        call = created
        fingerprint = ""
        startPolling(serial: mine)
        created.session.stageLaunchOrigin(chatOrigin)
        created.start(offerVideo: true, declaring: share, reserving: true, homeBriefing: message)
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
            failure = Self.failure(ended: end, stillReturns: call?.session.continuableConversationID != nil)
            if let offer { deliver(offer) } else if end.reconnectable { matchHolds() }
        case .typedHandoff(let offer):
            deliver(offer)
        case .transcript(let fragment):
            // Captions only: nothing else about the call moved.
            if captionState.receive(fragment) { onChange?() }
            return
        case .typedSaved(let text, let messageID):
            // A typed message is not in Live's transcript of Dan's audio, so its caption comes from the save.
            if isLive, captionState.typed(text, messageID: messageID) { onChange?() }
        case .homeBriefing(let status):
            // The host answers the first ask once. A message that was taken says nothing. One that changed or went by then
            // withheld the ask, and the call stays open: the notice stays until Dan dismisses it, and the message is spent.
            if status != .bound { briefingNotice = .notSent(status) }
        case .homeBriefingInterrupted(let status):
            // The ask was sent with the message and the message went while it ran: the call stays open and usable, nothing
            // is asked again or swapped, and Dan is told that his question got no answer.
            briefingNotice = .interrupted(status)
        case .releaseShare(.screen), .shareRefused(.screen, _):
            // The share is over for any reason: the frames stop, and the system's recording ends with them. A request for
            // the screen that Dan has made since, and that is still being made ready, is not touched.
            if !videoState.screen.isBusy { stopScreen() }
        default:
            break
        }
        refresh(force: true)
    }

    private static func failure(fellBack code: LiveCode) -> LiveVoiceFailure? {
        switch code {
        case .hangup: nil
        case .localFailure: .couldNotStart
        case .transportLost, "shutdown": .couldNotReach
        default: .notAvailable
        }
    }

    private static func failure(ended end: LiveEnd, stillReturns: Bool) -> LiveVoiceFailure? {
        switch end.reason {
        case .hangup: nil
        case .revoked: .stopped
        case .staleBriefing: .briefingStale
        case .briefingUnavailable: .briefingUnavailable
        case .conversationUnavailable: stillReturns ? .cannotRejoin : .notRejoined
        case .callActive: .callActive
        case .callStateUnknown, .idleCheckUnsupported: .callUnknown
        case "replaced": .replaced
        case .transportLost, .desynchronised, "shutdown": .dropped
        default: end.reconnectable ? .dropped : .ended
        }
    }

    /// The unsent words and the presses the call could not settle go to the same inbox a Voice call uses, so Chat takes
    /// them once and keeps a press apart. Nothing is sent from here. The session keeps them until Chat has them.
    private func deliver(_ offer: LiveTypedHandoffOffer) {
        guard let session = call?.session else { return }
        if let epoch, VoiceScreenModel.shared.depositLiveHandoff(offer.handoff, epoch: epoch) {
            session.confirmTypedHandoff(offer.id)
            if !offer.handoff.text.isEmpty { movedUnsentWords = true }
            if !offer.handoff.presses.isEmpty { movedUnconfirmedPresses = true }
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
                    stopScreen()
                    changeVideo { $0.blocked(.screen, .broadcastBusy) }
                    return false
                }
                screen.renew()
            }
        }
        return current()
    }

    /// Starts a source in this call. The camera's permission may have been turned off since the call began, so it is asked
    /// again; the screen needs its broadcast running. When Dan is switching, the source that was sending is stopped now,
    /// after the new one is ready and before the host is asked for it: the host records one source at a time, and one that
    /// cannot get ready leaves the old one running. Then the host is told the new source has started.
    private func prepareShare(_ source: LiveShareSource, serial mine: Int) async {
        func current() -> Bool { videoSerial == mine && !Task.isCancelled }
        guard await makeReady(source, current: current), current() else { return }
        guard let session = call?.session, isLive else { return }
        for other in LiveShareSource.allCases where other != source { stopSource(other) }
        changeVideo { $0.asked(source) }
        if source == .screen { startScreen() }
        session.startShare(source)
        refresh(force: true)
    }

    private func startScreen() {
        screenRun += 1
        let run = screenRun
        screen.start { [weak self] in self?.screenBroadcastEnded(run: run) }
    }

    private func stopScreen() {
        screenRun += 1
        screen.stop()
    }

    /// Ends one source: it shows as off at once, the host is told of a share it was asked for, and the system's recording
    /// ends with the screen. Nothing else in the call is touched.
    private func stopSource(_ source: LiveShareSource) {
        let status = videoState.status(source)
        guard status.isBusy else { return }
        changeVideo { $0.stopped(source) }
        // The host is told only of a share the phone had asked it for.
        if status != .preparing { call?.session.stopShare(source) }
        if source == .screen { stopScreen() }
    }

    /// The system's broadcast stopped on its own (Dan used the red recording indicator, or the extension ended).
    private func screenBroadcastEnded(run mine: Int) {
        guard screenRun == mine, videoState.screen.isBusy else { return }
        changeVideo { $0.blocked(.screen, .broadcastEnded) }
        call?.session.stopShare(.screen)
        stopScreen()
        refresh(force: true)
    }

    /// Nothing from the camera or the screen outlives the call.
    private func endVideo() {
        videoSerial += 1
        videoTask?.cancel()
        videoTask = nil
        stopScreen()
        changeVideo { $0.callEnded() }
    }

    // MARK: Preview

    func flipCamera() {
        cameraPreviewFeed?.flipCamera()
        // The other camera's choices can equal these; the next poll still has to show them.
        shownFraming = nil
        changed()
    }

    /// Hiding the picture changes what Dan sees, never what the call sends.
    func hidePreview() {
        isPreviewHidden = true
        changed()
    }

    func showPreview() {
        isPreviewHidden = false
        changed()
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
            "\(session.phase)", "\(session.isMuted)", "\(session.isInterrupted)", "\(session.typed.isSending)",
            "\(session.typed.isAvailable)",
            "\(session.canSendTyped)", session.typed.notice.map { "\($0)" } ?? "",
            "\(session.typedHolds.count)", session.typedReplyNotices.map(\.messageID).joined(separator: ","),
            "\(session.pendingTypedHandoff?.id ?? 0)", session.draft,
            session.activeShare.map { "\($0)" } ?? "", "\(session.videoNegotiated)",
            "\(session.withdrawnShares.contains(.camera))", "\(session.withdrawnShares.contains(.screen))",
        ].joined(separator: "|")
        changeVideo { $0.sending(session.activeShare) }
        if session.activeShare == .camera { changeVideo { $0.flow(session.cameraFlow) } }
        let reading = session.activeShare == .camera ? session.cameraReading : nil
        // The camera's zoom choices arrive once its capture runs, and with no event of their own.
        let framing = cameraFeed?.cameraFraming
        if reading != cameraReading || framing != shownFraming {
            cameraReading = reading
            shownFraming = framing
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
