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
// - `LiveBroker` carries `connect` and the `jarvis.live.*` frames. The shared fixture names the channel (`hostInputs.controls`):
//   the existing authenticated Jarvis host channel, addressed by the session, grant and epoch of the connect result, and
//   never the peer's `oai-events` data channel or the Foundry sideband. The host provides that channel; this package
//   does not. The device sends no `response.*` or `session.*` frame on any channel.
// - `LiveTypedChannel` is the existing authenticated Voice socket, used only for typed text (see
//   LiveTypedChannel.swift). Typed text never goes through the broker or the peer, and the session holds the real
//   JarvisCore `VoiceTypedInput`, so its receipts are scoped by `binding` and nothing is resent by itself.
// - A saved receipt proves persistence only. It clears the draft and is remembered, but it never cuts speech and is
//   never shown as heard. Only `typedReachedLive(messageID:binding:)`, which the host calls when a delivery signal it
//   trusts arrives, can cut the playback that was already running at Send. That signal is injection evidence (the
//   saved answer was written to the Live session), never speech: no signal says a word was spoken (`LiveTypedSpeech`).
// - Typed words are kept, not forgotten. Every press is a `LiveTypedHold` with its original id, words, conversation and
//   call. It leaves only through a receipt of that same call or authoritative proof (`reconcileTyped`), never because
//   the same words, a later call or a resend under a fresh id exists. It survives a lost connection and a resumable end
//   and a new call must announce typing again before anything is sent. At an actual end the unsent words and the
//   uncertainty are offered once to the same conversation's Chat (`LiveTypedHandoffOffer`); the draft and the holds leave
//   only when the host confirms Chat has them, so a handoff nobody took loses nothing. Nothing is sent over a missing
//   connection to make that happen.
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
// - Grant. A `ready` carries `grantId` on connect and on resume (fixture at fc93067a5), so the call is bound at once, with
//   no queue and no frame first: a hangup right after `ready` is addressed from the result alone (fixture steps 21 and
//   22). Each call accepts only frames of its own grant, and a frame under another grant or session is refused by the
//   broker. A `ready` without one is still handled as at 595ec3317 (finding H1) though the fixture never produces it: the
//   session learns the grant from the first frame the broker stamps, and a control issued before that waits in order.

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
    /// Dan ended a call that is still connecting. A broker that can tell the host (an entry that has an End before
    /// `ready`) does so; the default does nothing, which is how the fixture broker and the existing tests behave.
    func cancelConnect()
}

extension LiveBroker {
    public func cancelConnect() {}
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
    /// `handoff` is the offer an actual end makes for the unsent words and any press without a confirmed outcome. It is
    /// nil for a resumable end (the same conversation may continue, so nothing leaves) and when there is nothing to hand
    /// over. See `confirmTypedHandoff`.
    case ended(LiveEnd, handoff: LiveTypedHandoffOffer?)
    /// The same offer for an end that was only decided later: `abandonResumption()`, a different conversation answering
    /// the next call, or a fall back.
    case typedHandoff(LiveTypedHandoffOffer)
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
    /// The broker's proposed outbox bound, reused here as the cap on controls queued before the grant is known. Frames
    /// RECEIVED before the answer have no cap: a dropped one could be the evidence of a press or a stopped motion.
    public static let pendingFrameLimit = 64
    /// Saved typed messages still waiting for evidence that Live received them; the oldest leaves first.
    private static let typedSavedLimit = 64
    /// Presses without a confirmed outcome. Never dropped to make room: at the limit nothing more is sent.
    static let typedHoldLimit = 32
    /// What the phone remembers about each saved message's speech and each message it told "no reply" for.
    private static let typedMemoryLimit = 64

    public private(set) var phase: LivePhase = .idle
    public private(set) var videoNegotiated = false
    public private(set) var activeShare: LiveShareSource?
    public private(set) var work: [String: LiveWork] = [:]
    public private(set) var isPlaybackCut = false
    public private(set) var isMuted = false
    public private(set) var isInterrupted = false
    public private(set) var isMapsSpeaking = false
    /// Dan's typed draft. Read only; `setDraft` changes it. Which press a draft still is, is known by its input session
    /// and edit count and never by its words (`LiveTypedComposer`).
    public var draft: String { typedDraft.text }
    public private(set) var typed = VoiceTypedInput()
    /// The speech the host last announced (`speechStarted()`), or the one open at ready. Typed interruption cuts this
    /// one only when it existed at Send.
    public private(set) var speechSegment: String?
    /// Every press whose outcome the phone has not confirmed, oldest first. See `LiveTypedHold`.
    public private(set) var typedHolds: [LiveTypedHold] = []
    /// The offer an actual end made and the host has not confirmed or refused. One at a time; a later actual end replaces it.
    public private(set) var pendingTypedHandoff: LiveTypedHandoffOffer?
    /// Messages the host told this call have no reply, in the order told. Each is told once.
    public private(set) var typedUnanswered: [String] = []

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
    // The newest message this call accepted: the only one the host may tell "no reply" for (the core's own rule).
    private var typedNewestAccepted: String?
    private var typedSpeechKnown: [(messageID: String, speech: LiveTypedSpeech)] = []
    private let typedOwner: String?
    // The signed-in session the press scope is made under. Without it no press has a scope, so none can be matched.
    private let typedOwnerEpoch: Int?
    private var typedDraft = LiveTypedComposer()
    // The press most recently sent: the one the core is waiting on while `typed.isSending`.
    private var typedLastSubmitted: String?
    // Proof that arrived while its press was still waiting for the relay's receipt, by press id. It is applied when the
    // press stops waiting (timeout, a lost connection, a failed write, the call's end), and dropped if a receipt answers.
    private var parkedProofs: [String: LiveTypedProof] = [:]
    private var handoffSerial = 0
    // False from the moment a call was answered until an actual end was offered, so a resumable end can still be offered once.
    private var endOffered = true
    private var media: (any LiveMedia)?
    private var identity: (sessionId: String, epoch: Int)?
    private var grant: String?
    private var awaitingGrant: [(requestId: String?, control: LiveControl)] = []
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
    // The grant each known call was reported under. The broker keeps a separate ledger per grant, so a frame about a
    // call is evidence only under the grant that call began under.
    private var callGrant: [LiveCallKey: String] = [:]
    // The receipt a device reported for a call that physically stopped, once per call: the only proof of a stopped motion.
    private var stopReceipts: [LiveCallKey: String] = [:]
    private var knownSession: String?
    private var retained: Set<LiveCallKey> = []
    private var effects: [LiveCallKey: LiveCode] = [:]
    private var resumedKeys: Set<LiveCallKey>?

    /// `requestIDs` replaces the default request id source (used by the shared fixture, which names its requests).
    /// Ids must match `^[A-Za-z0-9_-]{1,128}$` and not repeat within one broker session.
    /// `typedOwner` is the signed-in owner `reconcileTyped` proof must name; without one no proof is ever accepted.
    /// `typedOwnerEpoch` is the signed-in session of that owner: a press is scoped by it and the conversation it was made
    /// in, and only proof read for that same session settles it. Without one no press has a scope, so none is matched.
    public init(
        makeMedia: @escaping @MainActor () -> any LiveMedia,
        broker: any LiveBroker,
        typed typedChannel: (any LiveTypedChannel)? = nil,
        requestIDs: (@MainActor () -> String)? = nil,
        typedOwner: String? = nil,
        typedOwnerEpoch: Int? = nil,
        onEvent: @escaping @MainActor (LivePeerEvent) -> Void
    ) {
        self.makeMedia = makeMedia
        self.broker = broker
        self.typedChannel = typedChannel
        self.requestIDs = requestIDs
        self.typedOwner = typedOwner
        self.typedOwnerEpoch = typedOwnerEpoch
        self.onEvent = onEvent
    }

    /// Nil until the broker answered. Valid for this call only.
    public var binding: LiveBinding? {
        identity.map { LiveBinding(sessionId: $0.sessionId, epoch: $0.epoch, call: callSerial) }
    }

    /// The grant the broker's answer named for this call; nil until it answered and after the call ended. A frame that
    /// names another grant is not this call's, whatever session and epoch it carries.
    public var callGrantID: String? { identity == nil ? nil : grant }

    /// Work the broker keeps running without a media session: after a lost or replaced peer, and until it finishes,
    /// is stopped, or Dan hangs up.
    public var retainedWork: [LiveWork] {
        retained.compactMap { known[$0] }.sorted { $0.callId < $1.callId }
    }

    /// The receipt the device gave when this call's motion physically stopped (`device_stopped` under the call's own
    /// epoch, delegation and grant), once. Nil is not "still moving": a cancel, a timeout, `work.finished`, a stop
    /// result or a lost connection are all other facts, and none of them is derived into this.
    public func deviceStopReceipt(of work: LiveWork) -> String? { stopReceipts[work.key] }

    private static func isReceiptID(_ value: String) -> Bool {
        (1...128).contains(value.utf8.count) && value.utf8.allSatisfy {
            ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x5F || $0 == 0x2D
        }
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
                    // Another conversation answered: a resumable end that was still open is the actual end of the old
                    // one. Its unsent words and its uncertainty are offered to its own Chat before anything is forgotten.
                    if !endOffered { offerTypedHandoff(for: knownSession) }
                    retained = []
                    forgetCalls()
                    typed.reset()
                }
                // From here the call's end, if resumable, stays open until the host gives up resuming.
                endOffered = false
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
    /// also stops the work the broker kept, so it is reported ended; cancelling while connecting sends no hangup, so
    /// kept work stays as it was. The broker is told (`cancelConnect`): the entry sends End only for a call it never
    /// answered, and never for a reconnect of one that exists.
    public func hangUp() {
        switch phase {
        case .connecting:
            broker.cancelConnect()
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

    /// Held by the app until it is sent or handed over. No end clears it: a handoff Chat has confirmed does
    /// (`confirmTypedHandoff`), and only if Dan has not changed the words since. A resumable end (a lost peer, a
    /// desynchronised call, an epoch the broker ended and may resume) keeps it for the next call and offers nothing.
    /// Any change of the words counts as an edit, so editing away and back to the same words is a new message, not the
    /// press that was sent from it.
    public func setDraft(_ text: String) { typedDraft.replace(with: text) }

    // MARK: Typed text

    /// Whether Send would write a frame now. Typing is offered only on a live call whose voice socket announced it.
    public var canSendTyped: Bool {
        acceptsAudio && typedChannel != nil && typed.isAvailable && !typed.isSending
            && typedHolds.count < Self.typedHoldLimit
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// The press the core is waiting on a receipt for, or nil. The host's one receipt timer belongs to it: a receipt for
    /// another press (a late one for an earlier message) must not stop this timer, and the host stops it only when this
    /// is nil or another id.
    public var typedPendingMessageID: String? { typed.isSending ? typedLastSubmitted : nil }

    /// Dan presses Send. The draft stays where it is: only a receipt that says `accepted` clears it, and only if Dan
    /// has not changed it since. Returns the message id when a frame went out, so the host can start its receipt
    /// timer and call `typedReceiptTimedOut`. Nil means nothing was sent; `typed.notice` says why. Never resends.
    /// Whether capture is held (an interruption or Apple Maps, never Dan's mute) is read here, at the press, and passed
    /// on for that one frame; it is not remembered, and the Voice client decides whether the relay may be told.
    /// Every frame that went out is a hold under its own id, conversation and call until a receipt of that call or
    /// authoritative proof settles it. A draft that is still exactly as an unconfirmed press left it is that press's
    /// deliberate retry and goes under its id; anything else (even the same words typed again) is a new message under a
    /// new id and leaves the first press unresolved: a resend is not proof that the first one was not saved.
    @discardableResult
    public func sendTyped() -> String? {
        guard acceptsAudio, let typedChannel, typedHolds.count < Self.typedHoldLimit,
              let submission = typed.submitPress(
                  of: typedDraft, scope: LivePressScope(epoch: typedOwnerEpoch, sessionID: knownSession)) else { return nil }
        typedLastSubmitted = submission.clientMessageID
        typedDraft.claim(submission.clientMessageID, words: submission.text)
        if let speechSegment { typedSegmentAtSend[submission.clientMessageID] = speechSegment }
        let hold = LiveTypedHold(
            clientMessageID: submission.clientMessageID, text: submission.text, conversationID: knownSession, binding: binding)
        // A deliberate retry reuses the id of a press that did leave the phone, and its hold with it.
        let earlier = typedHolds.first { $0.clientMessageID == submission.clientMessageID }
        if let index = typedHolds.firstIndex(where: { $0.clientMessageID == submission.clientMessageID }) {
            // It is this call's now, and a receipt of this call settles it.
            typedHolds[index] = hold
        } else {
            typedHolds.append(hold)
        }
        let captureSuspended = (isInterrupted || isMapsSpeaking) && !isMuted
        let mine = typedGeneration
        Task { @MainActor [weak self] in
            do {
                try await typedChannel.sendInputText(
                    clientMessageID: submission.clientMessageID, text: submission.text, captureSuspended: captureSuspended)
            } catch {
                guard let self, self.typedGeneration == mine else { return }
                if case VoiceProtocolError.invalidState = error {
                    // Nothing left the phone this time. A new press has nothing to hold; a retry still has the press that
                    // did leave, which stays uncertain under its own id.
                    if let earlier, let index = self.typedHolds.firstIndex(where: { $0.clientMessageID == earlier.clientMessageID }) {
                        self.typedHolds[index] = earlier
                    } else {
                        self.typedHolds.removeAll { $0.clientMessageID == submission.clientMessageID }
                        self.typedDraft.release(submission.clientMessageID)
                    }
                    self.typed.sendRefused(submission.clientMessageID)
                } else {
                    self.typed.outcomeUnknown(submission.clientMessageID)
                    self.reapplyParkedProofs()
                }
            }
        }
        return submission.clientMessageID
    }

    /// A message from the voice socket. `binding` is the one that socket was opened under: anything stamped with
    /// another call's binding, or arriving when no call is live, is dropped. Only the typed announcement, the receipt
    /// and the reply-unavailable notice are read; the relay's own response events are not Live's. A new grant or epoch
    /// is a new call here, so a receipt the host stamped with the old one lands in the guard and moves nothing.
    public func receiveTyped(_ message: VoiceServerMessage, binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding else { return }
        switch message {
        case .inputTextReady:
            // The shared fixture ignores a `ready` whose maxChars is not an integer from 1 to 4000. The core would clamp
            // a larger one; the session leaves the connection unannounced instead, as the reference client does.
            guard let cap = message.typedReadyMaxChars, (1...4_000).contains(cap) else { return }
            typed.receive(message)
        case let .replyUnavailable(messageID, reason):
            // Only the newest accepted message of this call, and each only once. The host's notice means a real
            // timeout (nothing stored, nothing injected); an ambiguous one leaves the speech unknown.
            guard messageID == typedNewestAccepted, !typedUnanswered.contains(messageID) else { return }
            typed.receive(message)
            typedUnanswered.append(messageID)
            if typedUnanswered.count > Self.typedMemoryLimit { typedUnanswered.removeFirst() }
            if reason == .timeout { rememberSpeech(.none, for: messageID) }
        case let .inputTextReceipt(clientMessageID, status):
            let outcome = typed.receive(message)
            // Only a press of this call settles: a hold carries the call it was pressed in.
            guard let index = typedHolds.firstIndex(where: { $0.clientMessageID == clientMessageID && $0.binding == binding }) else {
                typedSegmentAtSend[clientMessageID] = nil
                return
            }
            let hold = typedHolds.remove(at: index)
            parkedProofs[clientMessageID] = nil
            guard case let .accepted(messageID) = status else {
                typedSegmentAtSend[clientMessageID] = nil
                typedDraft.release(clientMessageID)
                return
            }
            if case .accepted = outcome { typedNewestAccepted = messageID }
            // The draft clears only while it is exactly as this press left it, known by this receipt's own id. Another
            // message's receipt, an edit, and the same words typed again all leave it alone.
            completeStored(hold, messageID: messageID, viaReceipt: true)
        default:
            break
        }
    }

    /// What the phone may say about a saved message's speech: never that it was spoken, and unspoken only on the host's
    /// word. Nil for a message this call has not seen saved.
    public func typedSpeech(messageID: String) -> LiveTypedSpeech? {
        typedSpeechKnown.last { $0.messageID == messageID }?.speech
    }

    /// Authoritative proof, from the owner of the stored messages, that a held press was saved. Accepted only when it names
    /// this session's owner and signed-in session (epoch), the press's own conversation and its ORIGINAL id (any letter
    /// case), and a root from the server. Where the shared core has the press matcher the proof is judged by it
    /// (`VoiceHeldPress.isProven(by:epoch:)`), never by a rule written here. It settles that one hold and clears the draft
    /// only while the draft is still exactly as that press left it; it cuts nothing and starts no confirmation, replay or
    /// resend. A press still waiting for the relay's receipt keeps its own timer: the proof waits for it and applies when
    /// the press stops waiting (a timeout, a drop, a failed write or the call's end), and a receipt that answers first
    /// makes it unnecessary. The proof carries no "not saved" (the storage owner has not defined one), and nothing else
    /// resolves a hold. Returns whether the proof was taken (applied, or kept for that moment).
    @discardableResult
    public func reconcileTyped(_ proof: LiveTypedProof) -> Bool {
        guard let typedOwner, typedOwner == proof.owner,
              let ownerEpoch = typedOwnerEpoch, proof.epoch == ownerEpoch,
              let root = proof.sourceTurnID, !root.isEmpty,
              let hold = typedHolds.first(where: {
                  $0.clientMessageID.lowercased() == proof.clientMessageID.lowercased() && $0.conversationID == proof.conversationID
              }),
              isProof(proof, ofHold: hold, root: root, epoch: ownerEpoch) else { return false }
        if hold.clientMessageID == typedPendingMessageID {
            parkedProofs[hold.clientMessageID] = proof
            return true
        }
        settleStored(hold, by: proof)
        return true
    }

    #if JARVISCORE_PRESS_RECEIPT
    /// Reads the owner's History for the held presses: each is settled only by its own stored message, found by the shared
    /// matcher (`VoiceHeldPress.receipt(in:epoch:)`): same signed-in session, the owner's own message, the press's
    /// original id, kind `voice`, the conversation it was made in and a `sourceTurnId`. Words, another device, another
    /// kind or one page that does not list the message prove nothing, and none of them resends anything. Returns how many
    /// presses were taken.
    @discardableResult
    public func reconcileTyped(history page: ChatHistoryPage, owner: String, epoch: Int) -> Int {
        var taken = 0
        for hold in typedHolds {
            guard let scope = LivePressScope(epoch: epoch, sessionID: hold.conversationID),
                  let receipt = VoiceHeldPress(clientMessageID: hold.clientMessageID, scope: scope).receipt(in: page, epoch: epoch)
            else { continue }
            let proof = LiveTypedProof(
                owner: owner, conversationID: receipt.sessionID, clientMessageID: hold.clientMessageID,
                messageID: receipt.messageID, sourceTurnID: receipt.sourceTurnID, epoch: epoch)
            if reconcileTyped(proof) { taken += 1 }
        }
        return taken
    }
    #endif

    private func isProof(_ proof: LiveTypedProof, ofHold hold: LiveTypedHold, root: String, epoch: Int) -> Bool {
        #if JARVISCORE_PRESS_CLAIM
        guard let scope = LivePressScope(epoch: epoch, sessionID: hold.conversationID),
              let receipt = pressReceipt(of: proof, root: root) else { return false }
        return VoiceHeldPress(clientMessageID: hold.clientMessageID, scope: scope).isProven(by: receipt, epoch: epoch)
        #else
        true
        #endif
    }

    #if JARVISCORE_PRESS_CLAIM
    private func pressReceipt(of proof: LiveTypedProof, root: String) -> VoicePressReceipt? {
        ChatSubmissionID(proof.clientMessageID).map {
            VoicePressReceipt(submissionID: $0, sessionID: proof.conversationID, messageID: proof.messageID, sourceTurnID: root)
        }
    }
    #endif

    /// The press is saved by proof: its hold goes, the core's warning for that press goes with it, and the draft clears
    /// only while it is still that press's own.
    private func settleStored(_ hold: LiveTypedHold, by proof: LiveTypedProof) {
        #if JARVISCORE_PRESS_CLAIM
        if let ownerEpoch = typedOwnerEpoch, let root = proof.sourceTurnID, let receipt = pressReceipt(of: proof, root: root) {
            typed.settle(receipt, epoch: ownerEpoch)
        }
        #endif
        typedHolds.removeAll { $0.clientMessageID == hold.clientMessageID }
        completeStored(hold, messageID: proof.messageID)
    }

    /// A press is known saved, by its own receipt or its own proof. Storage is all it says.
    private func completeStored(_ hold: LiveTypedHold, messageID: String, viaReceipt: Bool = false) {
        parkedProofs[hold.clientMessageID] = nil
        typedDraft.clearIfUnchanged(since: hold.clientMessageID)
        typedDraft.release(hold.clientMessageID)
        rememberSpeech(.unknown, for: messageID)
        dismissSettledUncertainty()
        guard viaReceipt else {
            typedSegmentAtSend[hold.clientMessageID] = nil
            onEvent(.typedSaved(text: hold.text, messageID: messageID))
            return
        }
        // Persistence is all a receipt proves. Which speech this message may cut is decided now, from the relay's
        // opt-in and the speech open at Send, and acted on only when Live is known to have received the words.
        let cuts = typedSegmentAtSend.removeValue(forKey: hold.clientMessageID).flatMap { typed.isSilenced(responseID: $0) ? $0 : nil }
        typedSaved.append((messageID, cuts))
        if typedSaved.count > Self.typedSavedLimit { typedSaved.removeFirst() }
        onEvent(.typedSaved(text: hold.text, messageID: messageID))
    }

    /// Proof that waited for its press to stop waiting for a receipt. Applied now that it has.
    private func reapplyParkedProofs() {
        for (id, proof) in parkedProofs.sorted(by: { $0.key < $1.key }) where id != typedPendingMessageID {
            parkedProofs[id] = nil
            guard let hold = typedHolds.first(where: { $0.clientMessageID == id }) else { continue }
            settleStored(hold, by: proof)
        }
    }

    /// Evidence that Live received a saved typed message, from whatever the broker owner defines for it (see
    /// `LiveTypedChannel.swift`; no such signal exists today, and the session never derives it from the receipt itself).
    /// It is injection evidence, not speech: the answer was written to the Live session, and nothing says it was
    /// voiced. Needs the message to be saved on this binding, and counts once. It cuts the speech that was playing at
    /// Send, and only while that speech is still the one playing: later speech, mute, the microphone and running work
    /// are untouched.
    public func typedReachedLive(messageID: String, binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding,
              let index = typedSaved.firstIndex(where: { $0.messageID == messageID }) else { return }
        let saved = typedSaved.remove(at: index)
        onEvent(.typedReachedLive(messageID: messageID))
        cutPlayback(for: saved.cuts)
    }

    /// The voice socket dropped or closed. The Live call, its work and its share are not touched: typing is only
    /// offered again after the next connection announces it. A message still waiting for a receipt is unknown, and its
    /// hold stays with its original id and call.
    public func typedPathLost(binding: LiveBinding) {
        guard acceptsAudio, binding == self.binding else { return }
        typed.connectionLost()
        reapplyParkedProofs()
        typedSegmentAtSend = [:]
        typedNewestAccepted = nil
        // The speech still playing is what the next Send interrupts; the lost connection forgot it.
        if let speechSegment { typed.receive(.responseCreated(responseID: speechSegment, delegationID: nil)) }
    }

    /// The host's receipt timer ran out. The message may or may not be saved. This is the one timer: the session has no
    /// second watchdog, and the host's `reply.unavailable` notice is a different fact (an accepted message got no answer).
    /// Proof that arrived for this press while it was still waiting is applied now.
    public func typedReceiptTimedOut(_ clientMessageID: String) {
        guard acceptsAudio else { return }
        typed.outcomeUnknown(clientMessageID)
        reapplyParkedProofs()
    }

    public func dismissTypedNotice() { typed.dismissNotice() }

    /// The host gave up resuming this conversation (Dan left Voice, or nothing will start another call): that was the
    /// actual end. The unsent words and the uncertainty are offered once, as `.typedHandoff`. Nothing happens while a call
    /// is running, when the end was already offered, or when there is nothing to hand over.
    public func abandonResumption() {
        guard !acceptsAudio, phase != .connecting, !endOffered else { return }
        endOffered = true
        offerTypedHandoff(for: knownSession)
    }

    /// Chat of the offer's conversation took the handoff. The draft clears only while it is still exactly the one the offer
    /// was made from (an edit made since stays, even one that returned to the same words where the core can tell), and the
    /// presses the offer spoke for are released. Idempotent, and a stale id does nothing.
    public func confirmTypedHandoff(_ id: Int) {
        guard let offer = pendingTypedHandoff, offer.id == id else { return }
        pendingTypedHandoff = nil
        if typedDraft.composer == offer.draftAtOffer, !offer.draftAtOffer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            typedDraft.clear()
        }
        let released = Set(offer.holds.map(\.clientMessageID))
        typedHolds.removeAll { released.contains($0.clientMessageID) }
        for pressID in released {
            parkedProofs[pressID] = nil
            typedDraft.release(pressID)
        }
        // The warning travelled with the words. With no call running and nothing else unresolved, the next call starts clean;
        // while a call runs, the core's own warn-by-text memory cannot be lowered without losing its announcement.
        if typedHolds.isEmpty, !acceptsAudio { typed.reset() }
    }

    /// Chat did not take the handoff. Everything stays where it is, and the same end is not offered again.
    public func refuseTypedHandoff(_ id: Int) {
        guard pendingTypedHandoff?.id == id else { return }
        pendingTypedHandoff = nil
    }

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
            // The broker flushes buffered events before it returns the answer, so frames can beat the reply. All of them
            // are kept, in order, and read once the call is live: a frame dropped for a count could be the one that carries
            // a stopped motion's receipt. (The host bounds its own flush; nothing here adds a second limit.)
            held.append(frame)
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
            // Only work kept from an earlier epoch may report under it: a call this device knows, under the grant it was
            // reported under (the broker keeps one ledger per grant, so another grant's frame is no evidence about it).
            guard frame.epoch < identity.epoch, let callId = frame.event.workCallId else { return }
            let key = LiveCallKey(epoch: frame.epoch, callId: callId)
            guard known[key] != nil, callGrant[key] == frame.grantId else { return }
        }
        switch frame.event {
        case let .state(state):
            setPhase(state == .degraded ? .degraded : .live)
        case let .workStarted(delegationId, callId, tool):
            let started = LiveWork(delegationId: delegationId, callId: callId, tool: tool, epoch: frame.epoch)
            // A start repeated for a call already known is not new work: it must not replace what the call was.
            guard known[started.key] == nil else { return }
            work[delegationId] = started
            known[started.key] = started
            callGrant[started.key] = frame.grantId
            onEvent(.workStarted(started))
        case let .workFinished(delegationId, callId, outcome):
            let key = LiveCallKey(epoch: frame.epoch, callId: callId)
            if retained.contains(key), let finished = known[key], finished.delegationId == delegationId {
                retained.remove(key)
                onEvent(.workFinished(finished, outcome: outcome))
            } else if frame.epoch == identity.epoch, let finished = work[delegationId], finished.callId == callId {
                work[delegationId] = nil
                onEvent(.workFinished(finished, outcome: outcome))
            }
        case let .workEffect(delegationId, callId, effect, receiptId):
            let key = LiveCallKey(epoch: frame.epoch, callId: callId)
            guard let reported = known[key], reported.delegationId == delegationId, effects[key] == nil else { return }
            // One report per call, as the broker records one. Only the two effects it relays count, and a stop needs the
            // receipt the device gave: a frame that says another thing, or a stop with none, is not evidence and leaves
            // the call's slot for the real one.
            let valid = receiptId.map(Self.isReceiptID) ?? false
            switch effect {
            case .deviceStopped where valid:
                stopReceipts[key] = receiptId
            case .deviceNotStopped where receiptId == nil || valid:
                break
            default:
                return
            }
            effects[key] = effect
            onEvent(.workEffect(reported, effect: effect, receiptId: receiptId))
        case let .shareRevoke(source, _):
            revokeShare(source)
        case let .sessionEnded(reason, reconnectable, retainedCallIds):
            finish(LiveEnd(reason: reason, reconnectable: reconnectable), keeping: .only(Set(retainedCallIds)))
        case let .sessionResumed(calls):
            adoptResumed(calls, grant: frame.grantId)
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

    private func controlFrame(_ control: LiveControl, requestId: String?, grant: String) -> LiveControlFrame? {
        guard let identity else { return nil }
        return LiveControlFrame(jarvisSessionId: identity.sessionId, grantId: grant, epoch: identity.epoch, requestId: requestId, control: control)
    }

    @discardableResult
    private func send(_ control: LiveControl, pending request: Pending = .ack) -> String? {
        guard identity != nil else { return nil }
        // A hangup is final: nothing waits for its answer, so it has no request id.
        let requestId = control == .hangup ? nil : mintRequestID()
        guard let grant else {
            guard awaitingGrant.count < Self.pendingFrameLimit else { return nil }
            if let requestId { pending[requestId] = request }
            awaitingGrant.append((requestId, control))
            return requestId
        }
        if let requestId { pending[requestId] = request }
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
        typedNewestAccepted = nil
        typedUnanswered = []
        typedSpeechKnown = []
    }

    /// Typed words reach Live only when Live says so, not when the relay saves them. A cut needs all of: that evidence,
    /// the relay's `interruptResponse` opt-in at the receipt, and the speech that was playing at Send still playing.
    /// It is local only: a speech stop touches no work (A6), and no broker frame is needed. The microphone holds and
    /// every running call are untouched.
    private func cutPlayback(for cuts: String?) {
        guard let cuts, cuts == speechSegment else { return }
        cutPlayback()
    }

    private func adoptResumed(_ calls: [LiveRetainedCall], grant: String) {
        var confirmed = resumedKeys ?? []
        for call in calls {
            let key = LiveCallKey(epoch: call.epoch, callId: call.callId)
            confirmed.insert(key)
            let entry = known[key] ?? LiveWork(delegationId: call.delegationId, callId: call.callId, tool: call.tool, epoch: call.epoch)
            known[key] = entry
            // A call this device did not start is the broker's word under this grant.
            if callGrant[key] == nil { callGrant[key] = grant }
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
        forgetCalls()
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
    }

    /// Nothing about the calls this device knew is evidence any more: the broker's ledger for them is gone.
    private func forgetCalls() {
        known = [:]
        effects = [:]
        stopReceipts = [:]
        callGrant = [:]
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
        // The existing Realtime path takes over: whatever a resumable end was holding is the actual end.
        if !endOffered {
            endOffered = true
            offerTypedHandoff(for: knownSession)
        }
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
        // Read before the typed state is changed: the words and any press without a confirmed outcome leave with an
        // offer to the same conversation's Chat, as ordinary Voice hands them over. An end that may be followed by another
        // call in the same conversation (reconnectable) offers nothing and keeps Dan's words in the composer, as the
        // Voice screen keeps them across a reconnect; the host calls `abandonResumption()` if it never resumes. The holds
        // keep what the phone does not know about sent words (the relay forgot their ids), and the core's own memory makes
        // the next press of the same text warn before it sends under a new id. Neither end clears the draft or the holds:
        // only a handoff Chat confirmed does.
        // Proof that waited for the one press still waiting for its receipt is applied before the end is read: the call is
        // over for that press, so it is unknown now, and proof says it was saved.
        if let waiting = typedPendingMessageID, parkedProofs[waiting] != nil {
            typed.outcomeUnknown(waiting)
            reapplyParkedProofs()
        }
        let offer = end.reconnectable ? nil : makeTypedHandoffOffer(for: knownSession)
        forgetTypedDelivery()
        typed.connectionLost()
        endOffered = !end.reconnectable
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
        if case .none = keeping { forgetCalls() }
        work = [:]
        setPhase(.ended)
        detached.forEach { onEvent(.workDetached($0)) }
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
        if let share { onEvent(.releaseShare(share)) }
        onEvent(.ended(end, handoff: offer))
    }

    /// The words and the uncertainty an actual end leaves, as one offer to the conversation's own Chat; nil when there are
    /// neither. The notice comes from the holds, never from the words: a press the phone cannot settle is uncertain even
    /// when Dan has since edited or cleared the box, and a settled one is not. On a core that carries presses apart from
    /// the draft (`pressTexts`), each uncertain press travels as its own message, oldest first, one each, and a draft that
    /// is still exactly the copy of one of them is not sent a second time as unsent text; an edited draft, even back to
    /// the same words, is Dan's own new message and travels as well. `holds` keeps each press's original id.
    private func makeTypedHandoffOffer(for conversation: String?) -> LiveTypedHandoffOffer? {
        let mine = typedHolds.filter { $0.conversationID == conversation }
        let notice: VoiceTypedInput.Notice? = mine.isEmpty ? nil : (typed.uncertaintyNotice == .mayBeSent ? .mayBeSent : .unconfirmed)
        #if JARVISCORE_DRAFT_ORIGIN
        let draftIsAPress = typedDraft.isCopyOfAny(mine.map(\.clientMessageID))
        guard let handoff = VoiceTypedHandoff(
            draft: draftIsAPress ? "" : draft, pressTexts: mine.map(\.text), notice: notice) else { return nil }
        #else
        guard let handoff = VoiceTypedHandoff(draft: draft, notice: notice) else { return nil }
        #endif
        handoffSerial += 1
        let offer = LiveTypedHandoffOffer(
            id: handoffSerial, conversationID: conversation, handoff: handoff, holds: mine, draftAtOffer: typedDraft.composer)
        pendingTypedHandoff = offer
        return offer
    }

    private func offerTypedHandoff(for conversation: String?) {
        if let offer = makeTypedHandoffOffer(for: conversation) { onEvent(.typedHandoff(offer)) }
    }

    /// A settled press leaves nothing in doubt only when no other press is: the core's notice is lowered then, not before.
    private func dismissSettledUncertainty() {
        if typedHolds.isEmpty, typed.notice == .unconfirmed || typed.notice == .mayBeSent { typed.dismissNotice() }
    }

    private func rememberSpeech(_ speech: LiveTypedSpeech, for messageID: String) {
        typedSpeechKnown.removeAll { $0.messageID == messageID }
        typedSpeechKnown.append((messageID, speech))
        if typedSpeechKnown.count > Self.typedMemoryLimit { typedSpeechKnown.removeFirst() }
    }

    /// A reply for a call that is no longer wanted. The session it created is hung up with the identity the reply
    /// carries, so the broker does not keep billing for it. Without a grant in the reply (finding H1) no valid control
    /// can be made: the peer is closed and the broker finds out from the lost peer.
    private func abandon(_ outcome: LiveConnectOutcome, _ attempt: any LiveMedia, call: Int) {
        attempt.close()
        guard case let .ready(ready) = outcome, let grantId = ready.grantId else { return }
        broker.send(LiveControlFrame(
            jarvisSessionId: ready.jarvisSessionId, grantId: grantId, epoch: ready.epoch, requestId: nil, control: .hangup))
        // The hangup stops the work the broker kept for that session, but only when no later call has begun: the later
        // call's `session.resumed` says what still runs, and its hangup may be stale at the broker.
        if ready.jarvisSessionId == knownSession, call == callSerial { endRetained() }
    }
}
