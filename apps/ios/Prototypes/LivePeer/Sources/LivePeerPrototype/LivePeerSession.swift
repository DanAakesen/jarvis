import Foundation
import JarvisCore

// What this prototype stands in for, and where it ends:
//
// - `LiveMedia` is the one seam to a native WebRTC library (an RTCPeerConnection with one audio track, an optional
//   video track and one data channel). Nothing in this package links one: iOS has no system WebRTC. The sibling
//   package `NativeAdapter/` implements the seam over stasel/WebRTC 159.0.0 and depends on this one, never the reverse,
//   so this package and its offline tests stay buildable without any native binary.
// - `begin(offerVideo:)` is how a host starts a call: it runs `start` up to its first real suspension at once, so an
//   End pressed in the same breath finds a call to end instead of an idle session.
// - `LiveBroker` carries `connect` and the `jarvis.live.*` frames. The contract does not say which channel that is (W3).
// - `LiveTypedChannel` is the existing authenticated Voice socket, used only for typed text (see
//   LiveTypedChannel.swift). Typed text never goes through the broker or the peer, and the session holds the real
//   JarvisCore `VoiceTypedInput`, so its receipts are scoped by `binding` and nothing is resent by itself.
// - A saved receipt proves persistence only. It clears the draft and is remembered, but it never cuts speech and is
//   never shown as heard. Only `typedReachedLive(messageID:binding:)`, which the host calls when a delivery signal it
//   trusts arrives, can cut the playback that was already running at Send.
// - The session never touches AVAudioSession, the microphone, the camera or ReplayKit. Audio session ownership today
//   sits with the Voice audio engine (JarvisCore's VoiceAudioEngine owns the session category and the capture engine);
//   a native WebRTC library wants to own the audio unit for the length of a Live call. The adapter's manual audio mode
//   keeps it stopped until the broker accepted the call, and `LiveAudioHandoff` is where the host stops Voice's engine
//   first and takes the session back after. None of that has run on a device.
// - Speech segments. The broker cannot cut model speech (W5) and no frame says a new response begins, so a typed
//   interruption can only silence the playback that already existed at Send if the host says where speech starts:
//   `speechStarted()`. Candidate sources, none verified: output-audio-buffer events on the peer's data channel (if
//   Foundry sends them), the inbound-audio stats of the peer connection, or a broker frame (a contract ask). It must be
//   a response boundary, not audio level on the track.
// - Grant. A `ready` stamped with `grantId` (proposed: the broker owner is adding it on connect and resume) binds the
//   call at once, with no queue, and each call accepts only frames of its own grant. Until the shared fixture carries
//   it, a `ready` without one is still handled as at 595ec3317 (finding H1): the session learns the grant from the first
//   frame the broker stamps, and a control issued before that waits in order and goes out the moment it is known.

/// The single seam to the native peer connection. One instance serves one connect attempt.
@MainActor
public protocol LiveMedia: AnyObject {
    /// Builds the peer connection and its local offer. Whether video exists is decided here and cannot change mid-call.
    func makeOffer(withVideo: Bool) async throws -> String
    func apply(answer: String) async throws
    /// Enables or disables sending the microphone track. Capture keeps running; the track carries silence.
    func setMicrophoneEnabled(_ enabled: Bool)
    /// Plays or silences the remote audio track locally. The broker cannot cut model speech (W5).
    func setRemotePlaybackEnabled(_ enabled: Bool)
    /// Routes captured frames of this source into the single video sender, replacing any other source.
    func attachVideo(_ source: LiveShareSource)
    func detachVideo()
    /// Tears down the peer connection and every track on it, video included. The session can call it more than once for
    /// one attempt (the end, then a late reply), so it must be safe to repeat.
    func close()
}

@MainActor
public protocol LiveBroker: AnyObject {
    func connect(offerSDP: String) async -> LiveConnectOutcome
    func send(_ frame: LiveControlFrame)
}

public enum LivePhase: Equatable, Sendable { case idle, connecting, live, degraded, ended, fellBack }

public struct LiveEnd: Equatable, Sendable {
    public let reason: LiveCode
    public let reconnectable: Bool
}

public struct LiveWork: Equatable, Sendable {
    public let delegationId: String
    public let callId: String
    public let tool: String
    /// The epoch the call started in. Work kept past a lost session keeps it, and so do the broker's frames about it.
    public let epoch: Int
}

struct LiveCallKey: Hashable, Sendable {
    let epoch: Int
    let callId: String
}

extension LiveWork {
    var key: LiveCallKey { LiveCallKey(epoch: epoch, callId: callId) }
}

private extension LiveServerEvent {
    /// The call a work event is about; only these may arrive stamped with an earlier epoch.
    var workCallId: String? {
        switch self {
        case let .workFinished(_, callId, _), let .workEffect(_, callId, _, _): callId
        default: nil
        }
    }
}

/// The session, grant-independent identity of this call as the host binds its voice socket to it. The host stamps every
/// voice-socket message it hands to `receiveTyped` with the binding that socket's typed association was made under, so
/// a message of another call, epoch or session cannot land here. A new epoch is a new binding: the host re-stamps or
/// reopens deliberately. `call` is local to this device and keeps two calls with the same ids apart.
public struct LiveBinding: Equatable, Sendable {
    public let sessionId: String
    public let epoch: Int
    public let call: Int
}

public enum LivePeerEvent: Equatable, Sendable {
    case phase(LivePhase)
    /// Nothing of Live exists for this call: the host runs the existing Realtime path.
    case fellBack(LiveCode)
    /// `handoff` is what a typed draft takes with it: the words and, when a message has no confirmed outcome, why.
    case ended(LiveEnd, handoff: VoiceTypedHandoff?)
    /// The capture owner (camera session or broadcast extension) stops capturing this source.
    case releaseShare(LiveShareSource)
    case shareRefused(LiveShareSource, LiveCode)
    case workStarted(LiveWork)
    case workFinished(LiveWork, outcome: LiveCode)
    /// The session ended but the broker keeps this call running. It is not finished and not stopped.
    case workDetached(LiveWork)
    /// A device receipt the host reported, relayed by the broker: only this says a stopped call's motion stopped.
    case workEffect(LiveWork, effect: LiveCode, receiptId: String?)
    case stopResult(LiveStopTarget, LiveControlResult)
    /// The relay saved a typed message. Saved only: it says nothing about Jarvis hearing or answering it.
    case typedSaved(text: String, messageID: String)
    /// Live received a saved message. Only the host's `typedReachedLive` evidence produces this; a receipt never does.
    case typedReachedLive(messageID: String)
}

/// Device-side state machine for one Live call: handshake, identity, mute and interruption holds, playback cut and
/// work stop, share lifecycle, retained work and draft preservation. It reacts to `receive(_:)` and to its own calls only.
@MainActor
public final class LivePeerSession {
    /// The broker's proposed outbox bound, reused here as the cap on frames held before the answer arrives.
    public static let pendingFrameLimit = 64
    /// Saved typed messages still waiting for evidence that Live received them; the oldest leaves first.
    private static let typedSavedLimit = 64

    public private(set) var phase: LivePhase = .idle
    public private(set) var videoNegotiated = false
    public private(set) var activeShare: LiveShareSource?
    public private(set) var work: [String: LiveWork] = [:]
    public private(set) var isPlaybackCut = false
    public private(set) var isMuted = false
    public private(set) var isInterrupted = false
    public private(set) var isMapsSpeaking = false
    public private(set) var draft = ""
    public private(set) var typed = VoiceTypedInput()
    /// The speech the host last announced (`speechStarted()`), or the one open at ready. Typed interruption cuts this
    /// one only when it existed at Send.
    public private(set) var speechSegment: String?

    private enum Pending { case ack, share(LiveShareSource), stop(LiveStopTarget) }
    private enum Keeping { case none, all, only(Set<String>) }

    private let makeMedia: @MainActor () -> any LiveMedia
    private let broker: any LiveBroker
    private let typedChannel: (any LiveTypedChannel)?
    private let requestIDs: (@MainActor () -> String)?
    private let onEvent: @MainActor (LivePeerEvent) -> Void
    private var typedGeneration = 0
    // Typed words and the speech they may cut, per call. `typedSegmentAtSend` is the speech playing when Send was
    // pressed (by client id); `typedSaved` is what a receipt has saved, with the speech that message may cut, waiting
    // for evidence that Live received it. Both are forgotten when the call changes.
    private var typedSegmentAtSend: [String: String] = [:]
    private var typedSaved: [(messageID: String, cuts: String?)] = []
    private var media: (any LiveMedia)?
    private var identity: (sessionId: String, epoch: Int)?
    private var grant: String?
    private var awaitingGrant: [(requestId: String, control: LiveControl)] = []
    private var generation = 0
    private var callSerial = 0
    private var segmentSerial = 0
    private var held: [LiveServerFrame] = []
    private var pending: [String: Pending] = [:]
    private var requestCounter = 0
    private let requestPrefix = String(UUID().uuidString.prefix(8)).lowercased()
    private var micEnabled: Bool?
    // Every call of this session seen so far, kept past its end so a late `work.effect` finds it.
    private var known: [LiveCallKey: LiveWork] = [:]
    private var knownSession: String?
    private var retained: Set<LiveCallKey> = []
    private var effects: [LiveCallKey: LiveCode] = [:]
    private var resumedKeys: Set<LiveCallKey>?

    /// `requestIDs` replaces the default request id source (used by the shared fixture, which names its requests).
    /// Ids must match `^[A-Za-z0-9_-]{1,128}$` and not repeat within one broker session.
    public init(
        makeMedia: @escaping @MainActor () -> any LiveMedia,
        broker: any LiveBroker,
        typed typedChannel: (any LiveTypedChannel)? = nil,
        requestIDs: (@MainActor () -> String)? = nil,
        onEvent: @escaping @MainActor (LivePeerEvent) -> Void
    ) {
        self.makeMedia = makeMedia
        self.broker = broker
        self.typedChannel = typedChannel
        self.requestIDs = requestIDs
        self.onEvent = onEvent
    }

    /// Nil until the broker answered. Valid for this call only.
    public var binding: LiveBinding? {
        identity.map { LiveBinding(sessionId: $0.sessionId, epoch: $0.epoch, call: callSerial) }
    }

    /// Work the broker keeps running without a media session: after a lost or replaced peer, and until it finishes,
    /// is stopped, or Dan hangs up.
    public var retainedWork: [LiveWork] {
        retained.compactMap { known[$0] }.sorted { $0.callId < $1.callId }
    }

    // MARK: Handshake

    /// Offers audio, and video when asked. A denial for video is retried once as audio only. A late reply for a call
    /// Dan already ended or replaced is not applied; the session it created is hung up instead.
    public func start(offerVideo: Bool = false) async {
        guard phase == .idle || phase == .ended || phase == .fellBack else { return }
        generation += 1
        callSerial += 1
        let mine = generation
        let call = callSerial
        identity = nil
        grant = nil
        awaitingGrant = []
        resumedKeys = nil
        speechSegment = nil
        held = []
        pending = [:]
        work = [:]
        activeShare = nil
        videoNegotiated = false
        isPlaybackCut = false
        forgetTypedDelivery()
        setPhase(.connecting)
        var withVideo = offerVideo
        while true {
            let attempt = makeMedia()
            media = attempt
            micEnabled = nil
            applyCapture()
            let outcome: LiveConnectOutcome
            do {
                let offer = try await attempt.makeOffer(withVideo: withVideo)
                guard mine == generation else { attempt.close(); return }
                if let broken = LiveOfferShape.check(offer) {
                    attempt.close()
                    if mine == generation { fallBack(broken) }
                    return
                }
                outcome = await broker.connect(offerSDP: offer)
            } catch {
                attempt.close()
                if mine == generation { fallBack(.localFailure) }
                return
            }
            guard mine == generation else { abandon(outcome, attempt, call: call); return }
            switch outcome {
            case .denied(.videoNotPermitted) where withVideo:
                attempt.close()
                withVideo = false
            case let .denied(reason):
                attempt.close()
                // A revoked grant stops everything the broker kept; any other refusal says nothing about it.
                finish(LiveEnd(reason: reason, reconnectable: false), keeping: reason == .revoked ? .none : .all)
                return
            case let .fallback(reason):
                attempt.close()
                fallBack(reason)
                return
            case let .ready(ready):
                do { try await attempt.apply(answer: ready.sdpAnswer) } catch {
                    abandon(outcome, attempt, call: call)
                    if mine == generation { fallBack(.localFailure) }
                    return
                }
                guard mine == generation else { abandon(outcome, attempt, call: call); return }
                if let knownSession, knownSession != ready.jarvisSessionId {
                    known = [:]
                    retained = []
                    effects = [:]
                    typed.reset()
                }
                knownSession = ready.jarvisSessionId
                identity = (ready.jarvisSessionId, ready.epoch)
                grant = ready.grantId
                videoNegotiated = ready.video
                openSpeechSegment()
                setPhase(.live)
                applyCapture()
                let early = held
                held = []
                early.forEach(receive)
                reconcileRetained()
                return
            }
        }
    }

    /// Starts a call from a button. The connecting phase and the new media exist before this returns, so an End pressed
    /// right after it always finds a call to end: `Task { await start() }` would not have run yet, and `hangUp()` does
    /// nothing while idle. The returned task finishes when the broker has answered or the call was ended.
    @discardableResult
    public func begin(offerVideo: Bool = false) -> Task<Void, Never> {
        Task.immediate { await self.start(offerVideo: offerVideo) }
    }

    /// Dan ends the call, or cancels one still connecting. The broker cannot cancel an in-flight connect: until its
    /// reply arrives, a control would be answered `not_live`. The reply is hung up on arrival (see `start`). A hangup
    /// also stops the work the broker kept, so it is reported ended; cancelling while connecting sends nothing, so
    /// kept work stays as it was.
    public func hangUp() {
        switch phase {
        case .connecting:
            finish(LiveEnd(reason: .hangup, reconnectable: false), keeping: .all)
        case .live, .degraded:
            send(.hangup)
            finish(LiveEnd(reason: .hangup, reconnectable: false))
        default:
            break
        }
    }

    /// The peer connection failed or closed under the call. Work the broker kept is not reported ended: the broker owns
    /// that, and the next call says which calls still run (`session.resumed`).
    public func transportLost() {
        guard phase == .live || phase == .degraded else { return }
        finish(LiveEnd(reason: .transportLost, reconnectable: true), keeping: .all)
    }

    // MARK: Dan's inputs

    /// Mute, a system interruption and Apple Maps speaking are three separate holds on the microphone. Ending one
    /// never lifts another, and a new call starts with the microphone held until every hold is clear. Typed
    /// interruption touches none of them.
    public func setMuted(_ muted: Bool) { isMuted = muted; applyCapture() }
    public func setAudioInterrupted(_ interrupted: Bool) { isInterrupted = interrupted; applyCapture() }
    public func setMapsSpeaking(_ speaking: Bool) { isMapsSpeaking = speaking; applyCapture() }

    /// Held by the app until it is sent or handed over. A reconnectable end (a lost peer, a desynchronised call, an
    /// epoch the broker ended and may resume) keeps it for the next call; any other end (hang up, revoked, denied)
    /// clears it. Either end reports the words in its handoff, so the host deposits them in Chat only when it does not
    /// start another call, and then clears the draft itself.
    public func setDraft(_ text: String) { draft = text }

    // MARK: Typed text

    /// Whether Send would write a frame now. Typing is offered only on a live call whose voice socket announced it.
    public var canSendTyped: Bool {
        acceptsAudio && typedChannel != nil && typed.isAvailable && !typed.isSending
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Dan presses Send. The draft stays where it is: only a receipt that says `accepted` clears it, and only if Dan
    /// has not changed it since. Returns the message id when a frame went out, so the host can start its receipt
    /// timer and call `typedReceiptTimedOut`. Nil means nothing was sent; `typed.notice` says why. Never resends.
    /// Whether capture is held (an interruption or Apple Maps, never Dan's mute) is read here, at the press, and passed
    /// on for that one frame; it is not remembered, and the Voice client decides whether the relay may be told.
    @discardableResult
    public func sendTyped() -> String? {
        guard acceptsAudio, let typedChannel, let submission = typed.submit(draft: draft) else { return nil }
        if let speechSegment { typedSegmentAtSend[submission.clientMessageID] = speechSegment }
        let captureSuspended = (isInterrupted || isMapsSpeaking) && !isMuted
        let mine = typedGeneration
        Task { @MainActor [weak self] in
            do {
                try await typedChannel.sendInputText(
                    clientMessageID: submission.clientMessageID, text: submission.text, captureSuspended: captureSuspended)
            } catch {
                guard let self, self.typedGeneration == mine else { return }
                if case VoiceProtocolError.invalidState = error {
                    self.typed.sendRefused(submission.clientMessageID)
                } else {
                    self.typed.outcomeUnknown(submission.clientMessageID)
                }
            }
        }
        return submission.clientMessageID
    }

    /// A message from the voice socket. `binding` is the one that socket was opened under: anything stamped with
    /// another call's binding, or arriving when no call is live, is dropped. Only the typed announcement, the receipt
    /// and the reply-unavailable notice are read; the relay's own response events are not Live's.
    public func receiveTyped(_ message: VoiceServerMessage, binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding else { return }
        switch message {
        case .inputTextReady, .replyUnavailable:
            typed.receive(message)
        case let .inputTextReceipt(clientMessageID, status):
            guard case let .accepted(text) = typed.receive(message), case let .accepted(messageID) = status else {
                typedSegmentAtSend[clientMessageID] = nil
                return
            }
            if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
            // Persistence is all a receipt proves. Which speech this message may cut is decided now, from the relay's
            // opt-in and the speech open at Send, and acted on only when Live is known to have received the words.
            let cuts = typedSegmentAtSend.removeValue(forKey: clientMessageID).flatMap { typed.isSilenced(responseID: $0) ? $0 : nil }
            typedSaved.append((messageID, cuts))
            if typedSaved.count > Self.typedSavedLimit { typedSaved.removeFirst() }
            onEvent(.typedSaved(text: text, messageID: messageID))
        default:
            break
        }
    }

    /// Evidence that Live received a saved typed message, from whatever the broker owner defines for it (see
    /// `LiveTypedChannel.swift`; no such signal exists today, and the session never derives it from the receipt itself).
    /// Needs the message to be saved on this binding, and counts once. It cuts the speech that was playing at Send, and
    /// only while that speech is still the one playing: later speech, mute, the microphone and running work are untouched.
    public func typedReachedLive(messageID: String, binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding,
              let index = typedSaved.firstIndex(where: { $0.messageID == messageID }) else { return }
        let saved = typedSaved.remove(at: index)
        onEvent(.typedReachedLive(messageID: messageID))
        cutPlayback(for: saved.cuts)
    }

    /// The voice socket dropped or closed. The Live call, its work and its share are not touched: typing is only
    /// offered again after the next connection announces it. A message still waiting for a receipt is unknown.
    public func typedPathLost(binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding else { return }
        typed.connectionLost()
        typedSegmentAtSend = [:]
        // The speech still playing is what the next Send interrupts; the lost connection forgot it.
        if let speechSegment { typed.receive(.responseCreated(responseID: speechSegment, delegationID: nil)) }
    }

    /// The host's receipt timer ran out. The message may or may not be saved.
    public func typedReceiptTimedOut(_ clientMessageID: String) {
        guard acceptsAudio else { return }
        typed.outcomeUnknown(clientMessageID)
    }

    public func dismissTypedNotice() { typed.dismissNotice() }

    /// The model starts a new spoken response. Whatever Dan interrupted before this stays interrupted; this speech and
    /// every later one plays. The contract has no frame that says so (see the header), so the host finds the source.
    public func speechStarted() {
        guard acceptsAudio else { return }
        openSpeechSegment()
        if isPlaybackCut { resumePlayback() }
    }

    /// Dan taps to cut the voice. Only this device's playback goes quiet and the broker is told (a speech stop touches
    /// no work); running work is untouched.
    public func cutSpeech() {
        guard acceptsAudio else { return }
        cutPlayback()
        send(.stop(.speech), pending: .stop(.speech))
    }

    public func resumePlayback() {
        isPlaybackCut = false
        media?.setRemotePlaybackEnabled(true)
    }

    /// Dan stops work. Playback and the microphone are untouched. `work.finished` is what removes it from `work`, and
    /// the stop result alone does not say the motion stopped (see `workEffect`).
    public func stopWork(delegationId: String) {
        guard acceptsAudio else { return }
        send(.stop(.work(delegationId: delegationId)), pending: .stop(.work(delegationId: delegationId)))
    }

    public func stopAllWork() {
        guard acceptsAudio else { return }
        send(.stop(.allWork), pending: .stop(.allWork))
    }

    /// Stops a call the broker kept after the session was lost. Only while a session is up: the broker accepts the stop
    /// without one, but the contract names no device channel for it (W3).
    public func stopRetainedWork(_ retainedCall: LiveWork) {
        guard acceptsAudio, retained.contains(retainedCall.key) else { return }
        let target = LiveStopTarget.retainedWork(epoch: retainedCall.epoch, callId: retainedCall.callId)
        send(.stop(target), pending: .stop(target))
    }

    /// Asks the broker; the track is attached only when it answers `applied`. Video that was not negotiated at the
    /// offer is refused (`video_not_negotiated`) and needs a new call.
    public func startShare(_ source: LiveShareSource) {
        guard acceptsAudio else { onEvent(.shareRefused(source, .notLive)); return }
        if let active = activeShare, active != source { stopShare(active) }
        send(.share(source, started: true), pending: .share(source))
    }

    /// Dan ends a share himself.
    public func stopShare(_ source: LiveShareSource) {
        dropPendingShares(of: source)
        if activeShare == source {
            media?.detachVideo()
            activeShare = nil
        }
        send(.share(source, started: false))
        onEvent(.releaseShare(source))
    }

    // MARK: Broker frames

    public func receive(_ frame: LiveServerFrame) {
        switch phase {
        case .connecting:
            // The broker flushes buffered events before it returns the answer, so frames can beat the reply.
            if held.count < Self.pendingFrameLimit { held.append(frame) }
            return
        case .live, .degraded:
            break
        case .idle, .ended, .fellBack:
            return
        }
        guard let identity, frame.jarvisSessionId == identity.sessionId else { return }
        if grant == nil, frame.epoch == identity.epoch {
            grant = frame.grantId
            flushAwaitingGrant()
        }
        guard frame.grantId == grant else { return }
        if frame.epoch != identity.epoch {
            // Only work kept from an earlier epoch may report under it, and only calls this device knows.
            guard frame.epoch < identity.epoch, let callId = frame.event.workCallId,
                  known[LiveCallKey(epoch: frame.epoch, callId: callId)] != nil else { return }
        }
        switch frame.event {
        case let .state(state):
            setPhase(state == .degraded ? .degraded : .live)
        case let .workStarted(delegationId, callId, tool):
            let started = LiveWork(delegationId: delegationId, callId: callId, tool: tool, epoch: frame.epoch)
            work[delegationId] = started
            known[started.key] = started
            onEvent(.workStarted(started))
        case let .workFinished(delegationId, callId, outcome):
            if let kept = retained.first(where: { $0.callId == callId }), let finished = known[kept], finished.delegationId == delegationId {
                retained.remove(kept)
                onEvent(.workFinished(finished, outcome: outcome))
            } else if frame.epoch == identity.epoch, let finished = work[delegationId], finished.callId == callId {
                work[delegationId] = nil
                onEvent(.workFinished(finished, outcome: outcome))
            }
        case let .workEffect(delegationId, callId, effect, receiptId):
            let key = LiveCallKey(epoch: frame.epoch, callId: callId)
            guard let reported = known[key], reported.delegationId == delegationId, effects[key] == nil else { return }
            effects[key] = effect
            onEvent(.workEffect(reported, effect: effect, receiptId: receiptId))
        case let .shareRevoke(source, _):
            revokeShare(source)
        case let .sessionEnded(reason, reconnectable, retainedCallIds):
            finish(LiveEnd(reason: reason, reconnectable: reconnectable), keeping: .only(Set(retainedCallIds)))
        case let .sessionResumed(calls):
            adoptResumed(calls)
        case let .controlResult(_, requestId, result):
            handle(result, for: requestId)
        case .unrecognised:
            break
        }
    }

    // MARK: Internals

    private var acceptsAudio: Bool { phase == .live || phase == .degraded }

    private func applyCapture() {
        let enabled = acceptsAudio && !isMuted && !isInterrupted && !isMapsSpeaking
        guard enabled != micEnabled else { return }
        micEnabled = enabled
        media?.setMicrophoneEnabled(enabled)
    }

    private func setPhase(_ next: LivePhase) {
        guard next != phase else { return }
        phase = next
        onEvent(.phase(next))
    }

    private func mintRequestID() -> String {
        if let requestIDs { return requestIDs() }
        requestCounter += 1
        return "r\(requestPrefix)-\(requestCounter)"
    }

    private func controlFrame(_ control: LiveControl, requestId: String, grant: String) -> LiveControlFrame? {
        guard let identity else { return nil }
        return LiveControlFrame(jarvisSessionId: identity.sessionId, grantId: grant, epoch: identity.epoch, requestId: requestId, control: control)
    }

    @discardableResult
    private func send(_ control: LiveControl, pending request: Pending = .ack) -> String? {
        guard identity != nil else { return nil }
        let requestId = mintRequestID()
        guard let grant else {
            guard awaitingGrant.count < Self.pendingFrameLimit else { return nil }
            pending[requestId] = request
            awaitingGrant.append((requestId, control))
            return requestId
        }
        pending[requestId] = request
        if let frame = controlFrame(control, requestId: requestId, grant: grant) { broker.send(frame) }
        return requestId
    }

    private func flushAwaitingGrant() {
        guard let grant else { return }
        let queued = awaitingGrant
        awaitingGrant = []
        for item in queued {
            if let frame = controlFrame(item.control, requestId: item.requestId, grant: grant) { broker.send(frame) }
        }
    }

    private func dropPendingShares(of source: LiveShareSource) {
        pending = pending.filter { if case .share(source) = $0.value { false } else { true } }
    }

    /// The broker withdrew a source. The track leaves the sender before anything else, the broker is told, and the
    /// capture owner is asked to stop. The ack is sent every time: it is what keeps the broker from ending the call.
    private func revokeShare(_ source: LiveShareSource) {
        dropPendingShares(of: source)
        if activeShare == source {
            media?.detachVideo()
            activeShare = nil
        }
        send(.share(source, started: false))
        onEvent(.releaseShare(source))
    }

    /// Starts a new speech segment and tells the typed input it exists, as ordinary Voice does with a response id, so
    /// that a message sent while it plays can silence it and a segment opened later cannot be silenced by that message.
    private func openSpeechSegment() {
        segmentSerial += 1
        let segment = "c\(callSerial)-s\(segmentSerial)"
        speechSegment = segment
        typed.receive(.responseCreated(responseID: segment, delegationID: nil))
    }

    private func cutPlayback() {
        isPlaybackCut = true
        media?.setRemotePlaybackEnabled(false)
    }

    private func forgetTypedDelivery() {
        typedGeneration += 1
        typedSegmentAtSend = [:]
        typedSaved = []
    }

    /// Typed words reach Live only when Live says so, not when the relay saves them. A cut needs all of: that evidence,
    /// the relay's `interruptResponse` opt-in at the receipt, and the speech that was playing at Send still playing.
    /// It is local only: a speech stop touches no work (A6), and no broker frame is needed. The microphone holds and
    /// every running call are untouched.
    private func cutPlayback(for cuts: String?) {
        guard let cuts, cuts == speechSegment else { return }
        cutPlayback()
    }

    private func adoptResumed(_ calls: [LiveRetainedCall]) {
        var confirmed = resumedKeys ?? []
        for call in calls {
            let key = LiveCallKey(epoch: call.epoch, callId: call.callId)
            confirmed.insert(key)
            let entry = known[key] ?? LiveWork(delegationId: call.delegationId, callId: call.callId, tool: call.tool, epoch: call.epoch)
            known[key] = entry
            if retained.insert(key).inserted { onEvent(.workDetached(entry)) }
        }
        resumedKeys = confirmed
    }

    /// Kept work the new session did not list is not claimed to run. Its real outcome is unknown to the device: the
    /// answer, if any, is in the host's store, not in a frame.
    private func reconcileRetained() {
        let confirmed = resumedKeys ?? []
        resumedKeys = nil
        guard acceptsAudio else { return }
        let gone = retained.subtracting(confirmed).compactMap { known[$0] }.sorted { $0.callId < $1.callId }
        retained.subtract(gone.map(\.key))
        gone.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
    }

    private func endRetained() {
        let ended = retainedWork
        retained = []
        known = [:]
        effects = [:]
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
    }

    private func handle(_ result: LiveControlResult, for requestId: String?) {
        // A second answer for a settled request, or an answer to one this device never made, settles nothing.
        let request = requestId.flatMap { pending.removeValue(forKey: $0) }
        if case let .rejected(reason) = result {
            if reason == .revoked {
                finish(LiveEnd(reason: .revoked, reconnectable: false))
                return
            }
            let outOfStep: Set<LiveCode> = [.notLive, .staleEpoch, .sessionMismatch, .staleGrant]
            if request != nil, outOfStep.contains(reason) {
                finish(LiveEnd(reason: .desynchronised, reconnectable: true), keeping: .all)
                return
            }
        }
        guard let request else { return }
        switch (request, result) {
        case let (.share(source), .applied):
            media?.attachVideo(source)
            activeShare = source
        case let (.share(source), .rejected(reason)):
            onEvent(.shareRefused(source, reason))
        case let (.stop(target), result):
            onEvent(.stopResult(target, result))
        case (.share, .nothingRunning), (.ack, _):
            break
        }
    }

    private func fallBack(_ reason: LiveCode) {
        generation += 1
        media = nil
        micEnabled = nil
        setPhase(.fellBack)
        onEvent(.fellBack(reason))
    }

    private func keeps(_ callId: String, _ keeping: Keeping) -> Bool {
        switch keeping {
        case .none: false
        case .all: true
        case let .only(ids): ids.contains(callId)
        }
    }

    private func finish(_ end: LiveEnd, keeping: Keeping = .none) {
        guard phase == .connecting || acceptsAudio else { return }
        generation += 1
        media?.close()
        media = nil
        identity = nil
        grant = nil
        awaitingGrant = []
        resumedKeys = nil
        speechSegment = nil
        held = []
        pending = [:]
        micEnabled = nil
        let share = activeShare
        // Read before the typed state is cleared: the words and any message without a confirmed outcome leave with the
        // handoff, as ordinary Voice hands them to Chat. An end that may be followed by another call in the same
        // conversation (reconnectable) keeps Dan's words in the composer, as the Voice screen keeps them across a
        // reconnect, and keeps what it does not know about sent words (the relay forgot their ids), so the next press
        // of the same text warns before it sends under a new id. Any other end clears both: the next call starts clean.
        let handoff = VoiceTypedHandoff(draft: draft, notice: typed.uncertaintyNotice)
        forgetTypedDelivery()
        if end.reconnectable {
            typed.connectionLost()
        } else {
            typed.reset()
            draft = ""
        }
        activeShare = nil
        var detached: [LiveWork] = []
        var ended: [LiveWork] = []
        for running in work.values.sorted(by: { $0.delegationId < $1.delegationId }) {
            if keeps(running.callId, keeping) {
                retained.insert(running.key)
                detached.append(running)
            } else {
                ended.append(running)
            }
        }
        let dropped = retained.filter { !keeps($0.callId, keeping) }
        ended += dropped.compactMap { known[$0] }.sorted { $0.callId < $1.callId }
        retained.subtract(dropped)
        if case .none = keeping {
            known = [:]
            effects = [:]
        }
        work = [:]
        setPhase(.ended)
        detached.forEach { onEvent(.workDetached($0)) }
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
        if let share { onEvent(.releaseShare(share)) }
        onEvent(.ended(end, handoff: handoff))
    }

    /// A reply for a call that is no longer wanted. The session it created is hung up with the identity the reply
    /// carries, so the broker does not keep billing for it. Without a grant in the reply (finding H1) no valid control
    /// can be made: the peer is closed and the broker finds out from the lost peer.
    private func abandon(_ outcome: LiveConnectOutcome, _ attempt: any LiveMedia, call: Int) {
        attempt.close()
        guard case let .ready(ready) = outcome, let grantId = ready.grantId else { return }
        broker.send(LiveControlFrame(
            jarvisSessionId: ready.jarvisSessionId, grantId: grantId, epoch: ready.epoch, requestId: mintRequestID(), control: .hangup))
        // The hangup stops the work the broker kept for that session, but only when no later call has begun: the later
        // call's `session.resumed` says what still runs, and its hangup may be stale at the broker.
        if ready.jarvisSessionId == knownSession, call == callSerial { endRetained() }
    }
}
