import Foundation
import JarvisCore

// What this prototype stands in for, and where it ends:
//
// - `LiveMedia` is the one seam to a native WebRTC library (an RTCPeerConnection with one audio track, an optional
//   video track and one data channel). Nothing in this package links one: iOS has no system WebRTC. The sibling
//   package `NativeAdapter/` implements the seam over stasel/WebRTC 159.0.0 and depends on this one, never the reverse,
//   so this package and its offline tests stay buildable without any native binary.
// - `begin(offerVideo:declaring:)` is how a host starts a call: it runs `start` up to its first real suspension at once, so an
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
// - Typed lookups (broker 7ad4ddd9c and d7609e19f; the broker's executor `failed` outcome, contract 7ff62c2f3, is not in
//   any published host yet). For a typed message the host runs a lookup that has a real call id, `typed_<messageId>`, and NO
//   delegation id, which is never made up: it is told apart from provider work by that absence, and the key of a call is
//   epoch, call id and delegation id, so a lookup and a provider call that share the first two stay two calls
//   (`LiveCallKey`). A `work.finished` clears that exact call only, under the session, grant and epoch the call was reported
//   under; `answered` is the executor's success and nothing more (no delivery, no speech, no effect), and a lookup never has
//   a device effect. `failed` is the lookup's own end: one brief failure (`lookupFailed`), told once per message and never
//   when a timeout notice or a visible answer already told Dan, with no word about a write, a retry or a resend.
//   `session_ended` and `stopped` are an abandoned or deliberate end: the call and unrelated work go on and nothing fails.
//   Hangup, speech and a lost transport do not stop a lookup (it is detached, not finished); a revoked end drops it with the
//   grant it ran under. A named stop that two tracked calls could both answer to is refused locally and is never
//   success. `all_work` is one control whose receipt lists every call stopped (queued `never_started`, dispatched
//   `unconfirmed`), both lines of a shared call id included. A press is scoped and proven through JarvisCore's own
//   `VoiceHeldPress` (f904a2872): there is one matcher and one handoff, and the owner epoch is the shell's, never the wire's.
// - A lookup whose finish was lost. A fresh `nothing_running` that answers this session's own still-pending Stop of exactly
//   ONE tracked lookup (`retained_work`) says only that this lookup is no longer running. It leaves the lists as an unknown
//   outcome (`lookupOutcomeUnknown`, `outcomeUnknownLookups`): not a success, a failure, a stop, a delivery or the end of
//   any motion, and every press, hold, history and effect record stays. The lookup's own later `work.finished` refines it
//   once (and never brings it back to the lists); a stale, duplicate, unmatched or bulk result, `unknown_work`, a timeout, a
//   lost socket or provider motion says nothing of the kind. A complete `session.resumed` list speaks only for the retained
//   lookups of its own grant, except after a return: the host closed the earlier grant's runs, so they are settled too.
// - Reply notices. The relay's `reply.unavailable` is told for any message this connection accepted, once, under its own
//   conversation, never attached to a later press: `timeout` is the relay's word that nothing came (and the core's `.unanswered`
//   for the newest press), `ambiguous` is only uncertainty about the reply (the storage outcome was lost), shown as such and
//   never forwarded to the core, which would read it as a definite "no reply". Neither touches work, effects or holds. An exact
//   linked answer read in the conversation's History retires an ambiguous notice (`supersedeReplyNotice`); adjacency, edits,
//   the stored request and speech never do.

/// The single seam to the native peer connection. One instance serves one connect attempt.
@MainActor
public protocol LiveMedia: AnyObject {
    /// Builds the peer connection and its local offer. Whether video exists is decided here and cannot change mid-call.
    func makeOffer(withVideo: Bool) async throws -> String
    func apply(answer: String) async throws
    /// Told every change of whether this media can send Dan's audio. The session sets it before the offer.
    var onSendReadiness: (@MainActor (LiveSendReadiness) -> Void)? { get set }
    /// Tells whether the system holds the audio: at once, then every report in order, until the media is released. The
    /// session follows each new media, so nothing can happen between reading the state and hearing its changes.
    func followAudioInterruption(_ follower: @escaping @MainActor (Bool) -> Void)
    /// Audio already sent proves nothing from here: only packets sent after this count.
    func awaitFreshAudio()
    /// Enables or disables sending the microphone track. Capture keeps running; the track carries silence.
    func setMicrophoneEnabled(_ enabled: Bool)
    /// Plays or silences the remote audio track locally. The broker cannot cut model speech (W5).
    func setRemotePlaybackEnabled(_ enabled: Bool)
    /// Routes captured frames of this source into the single video sender, replacing any other source.
    func attachVideo(_ source: LiveShareSource)
    func detachVideo()
    /// A reading of how far the camera's picture has got, from the library's own statistics, or nil when it cannot say.
    /// The default says nothing, which is how a media with no video of its own behaves.
    func videoFlowSample() async -> LiveVideoFlowSample?
    /// Stops capture and playback and gives the audio session back, but leaves the peer connection up. Dan's hangup uses it
    /// while the host is still being told: the microphone never waits for the host. `close()` releases it too, so both are
    /// safe in either order. The default does nothing, which is how a media with no audio of its own behaves.
    func releaseAudio()
    /// Tears down the peer connection and every track on it, video included. The session can call it more than once for
    /// one attempt (the end, then a late reply), so it must be safe to repeat.
    func close()
}

extension LiveMedia {
    public func releaseAudio() {}

    public func videoFlowSample() async -> LiveVideoFlowSample? { nil }
}

@MainActor
public protocol LiveBroker: AnyObject {
    /// `share` is the one source Dan is sharing on this offer (the video the offer carries), nil for an audio-only offer.
    /// `reserveVideo` keeps the offer's video section with nothing shared, so a source can start later in the call. A broker
    /// whose host does not take the declaration answers `.denied(.videoNotPermitted)` without sending the offer, and one
    /// whose host does not take `reserveVideo` drops it when a share is declared. The `ready` it answers says whether the
    /// reservation was sent (`LiveReady.reserved`).
    /// `homeBriefing` is the one Home message Dan opened this call to discuss, by id and revision. It is never dropped
    /// quietly: a broker that cannot send it (an older host, a reference outside the host's grammar, or an offer on a socket
    /// that already carries a call) answers `.denied(.briefingUnavailable)` and nothing is offered. A host that no longer
    /// holds the message answers `.denied(.staleBriefing)`. Neither is retried without the message or with another one.
    /// `resume` asks to return to the conversation a dropped call left open. A host that no longer holds it answers
    /// `.denied(.conversationUnavailable)` and starts nothing.
    /// `onlyIfIdle` asks, with `resume`, for a new call in that conversation only if no other call runs. A broker whose
    /// host cannot check that answers `.denied(.idleCheckUnsupported)` and nothing is offered.
    func connect(
        offerSDP: String, share: LiveShareSource?, reserveVideo: Bool, homeBriefing: JarvisHomeBriefingRef?, resume: String?,
        onlyIfIdle: Bool
    ) async -> LiveConnectOutcome
    /// Whether the host of the open channel said it can check that no other call runs. The default says it cannot.
    var canStartOnlyIfIdle: Bool { get }
    /// Closes the channel without ending the call there, so the host keeps its conversation for Dan's return. The
    /// default does nothing.
    func drop()
    func send(_ frame: LiveControlFrame)
    /// Dan ended a call that is still connecting. A broker that can tell the host (an entry that has an End before
    /// `ready`) does so; the default does nothing, which is how the fixture broker and the existing tests behave.
    func cancelConnect()
    /// Sends the hangup of a running call and calls `settled` once the host has answered it, or can no longer answer (the
    /// socket was lost, the write failed, or the broker gave up waiting). The peer connection stays up until then: a peer
    /// that closes first drops the provider's side channel under the host, which then cannot close the provider session
    /// and has to treat the hangup as an orphan. `settled` must come exactly once and in bounded time. The default writes
    /// the frame and settles at once, which is how the fixture broker and the existing tests behave.
    func sendHangup(_ frame: LiveControlFrame, settled: @escaping @MainActor () -> Void)
}

extension LiveBroker {
    public var canStartOnlyIfIdle: Bool { false }

    public func connect(offerSDP: String) async -> LiveConnectOutcome {
        await connect(offerSDP: offerSDP, share: nil, reserveVideo: false, homeBriefing: nil, resume: nil, onlyIfIdle: false)
    }

    public func drop() {}

    public func cancelConnect() {}

    public func sendHangup(_ frame: LiveControlFrame, settled: @escaping @MainActor () -> Void) {
        send(frame)
        settled()
    }
}

public enum LivePhase: Equatable, Sendable { case idle, connecting, live, degraded, ended, fellBack }

public struct LiveEnd: Equatable, Sendable {
    public let reason: LiveCode
    public let reconnectable: Bool
}

public struct LiveWork: Equatable, Sendable {
    /// The provider's delegation id. Nil for a lookup the host ran for a message Dan typed (broker 7ad4ddd9c), which has
    /// none and is never given one: it is named by its call id, `typed_<messageId>`, and told apart from provider work
    /// by this being absent, never by the call id alone.
    public let delegationId: String?
    public let callId: String
    public let tool: String
    /// The epoch the call started in. Work kept past a lost session keeps it, and so do the broker's frames about it.
    public let epoch: Int

    public var isHostLookup: Bool { delegationId == nil }
    /// The typed message a host lookup answers; nil for provider work.
    public var messageID: String? { delegationId == nil ? LiveCallID.messageID(ofHostLookup: callId) : nil }
}

/// What the relay's `reply.unavailable` says about one saved message of one conversation. It outlives the call that told it
/// (the conversation is where Dan looks), belongs to that message alone, and is never attached to a later press.
/// `timeout` is the relay's word that no reply came. `ambiguous` is only uncertainty: the reply's storage outcome was
/// lost, so a reply may exist. It never says "no reply", never says anything was or was not saved or done, and never asks
/// for a retry: Dan checks the original conversation. A later exact linked answer in that conversation's History retires
/// it (`LivePeerSession.supersedeReplyNotice`); adjacency, edits, the stored request and speech never do.
public struct LiveReplyNotice: Equatable, Sendable {
    public let messageID: String
    public let reason: VoiceReplyUnavailableReason
    /// The conversation the message was saved in; nil only if the call never learned one.
    public let conversationID: String?
}

/// A call's whole identity. A provider call and a host lookup may share an epoch and a call id (the broker lists the id
/// once in `stoppedCallIds` and keeps both receipt lines), so the delegation id, absent for a lookup, is part of the key.
struct LiveCallKey: Hashable, Sendable {
    let epoch: Int
    let callId: String
    let delegationId: String?

    var isHostLookup: Bool { delegationId == nil }
    /// The broker names a stop by epoch and call id alone: two keys that share both are one name for two calls.
    func sharesName(with other: LiveCallKey) -> Bool { epoch == other.epoch && callId == other.callId }
}

extension LiveWork {
    var key: LiveCallKey { LiveCallKey(epoch: epoch, callId: callId, delegationId: delegationId) }
}

private extension Sequence where Element == LiveWork {
    /// A provider call and a lookup can share a call id, so the order needs the delegation id to be the same every time.
    func ordered() -> [LiveWork] { sorted { ($0.callId, $0.delegationId ?? "") < ($1.callId, $1.delegationId ?? "") } }
}

private extension LiveServerEvent {
    /// The call a work event is about; only these may arrive stamped with an earlier epoch.
    var workIdentity: (callId: String, delegationId: String?)? {
        switch self {
        case let .workFinished(delegationId, callId, _): (callId, delegationId)
        case let .workEffect(delegationId, callId, _, _): (callId, delegationId)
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
    /// `sendReadiness` moved: whether Dan can be heard may have changed.
    case sendReadinessChanged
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
    /// The lookup the host ran for a typed message ended without an answer (`work.finished`, outcome `failed`), told once
    /// per message and not at all when Dan was already told: a no-reply notice or a visible answer came first. It says that
    /// read failed. It says nothing about a write: a lookup has no effect to report, so this is never "nothing changed", and
    /// it neither clears nor re-sends the press.
    case lookupFailed(LiveWork, messageID: String)
    /// A lookup whose finish never arrived is no longer running: this session's own Stop of exactly that lookup was answered
    /// `nothing_running`. Only that. It is not a success, a failure, a stop, a delivery or the end of any motion, and nothing
    /// about the press, its history or any effect is changed. The lookup's own later `workFinished` still refines it, once.
    case lookupOutcomeUnknown(LiveWork)
    /// The relay told that a saved message may have no reply (`reply.unavailable`), once per message, for the message it
    /// names whether or not a later press was accepted since. See `LiveReplyNotice`.
    case replyUnavailable(LiveReplyNotice)
    /// The session ended but the broker keeps this call running. It is not finished and not stopped.
    case workDetached(LiveWork)
    /// A device receipt the host reported, relayed by the broker: only this says a stopped call's motion stopped.
    case workEffect(LiveWork, effect: LiveCode, receiptId: String?)
    case stopResult(LiveStopTarget, LiveControlResult)
    /// The relay saved a typed message. Saved only: it says nothing about Jarvis hearing or answering it.
    case typedSaved(text: String, messageID: String)
    /// What the host did with the Home message the call was opened with, said once with Dan's first ask. `stale` or
    /// `unavailable` here means that ask was withheld before it was sent. See `LivePeerSession.homeBriefingStatus`.
    case homeBriefing(VoiceHomeBriefingStatus)
    /// The host handed Dan's first ask over with the message (`homeBriefing(.bound)`) and then lost the message while that
    /// ask was running: the question was sent and got no answer, the model said nothing and the call goes on. Told once,
    /// only ever as `stale` or `unavailable`, and only after `bound`.
    case homeBriefingInterrupted(VoiceHomeBriefingStatus)
    /// Live received a saved message. Only the host's `typedReachedLive` evidence produces this; a receipt never does.
    case typedReachedLive(messageID: String)
    /// A piece of what Dan or Jarvis said, from the provider's data channel. It is shown as captions and never logged.
    case transcript(LiveTranscriptFragment)
}

/// Device-side state machine for one Live call: handshake, identity, mute and interruption holds, playback cut and
/// work stop, share lifecycle, retained work and draft preservation. It reacts to `receive(_:)` and to its own calls only.
@MainActor
public final class LivePeerSession {
    /// The broker's proposed outbox bound, reused here as the cap on controls queued before the grant is known. Frames
    /// RECEIVED before the answer have no cap: a dropped one could be the evidence of a press or a stopped motion.
    public static let pendingFrameLimit = 64
    // There is no bound on presses without a confirmed outcome or on saved messages waiting for evidence that Live received
    // them: a cutoff would either stop a new press or lose a record that is still unresolved. Each lives under its own
    // conversation and its own session's owner and leaves only by its own evidence.
    /// What the phone remembers about each saved message's speech and each message it told "no reply" for: a cache of
    /// outcomes already told, never of anything unresolved.
    private static let typedMemoryLimit = 64

    public private(set) var phase: LivePhase = .idle
    public private(set) var videoNegotiated = false
    /// What the host's answer says about the call's video: only a verdict, never the answer's text. Unknown for an audio-only
    /// call or an answer that cannot be read.
    public private(set) var answerVideo = LiveAnswerVideo.unknown
    public private(set) var activeShare: LiveShareSource? {
        didSet {
            guard activeShare != oldValue else { return }
            // A new share (or none) starts its own reading: totals from the last one say nothing about it.
            flowWatch = LiveVideoFlowWatch()
            lastFlowRead = nil
            cameraFlow = .checking
            cameraReading = nil
            flowGeneration += 1
        }
    }
    /// What the camera's picture is doing while the camera is the active share: `flowing` only once video bytes are seen
    /// leaving the phone. The host's `video` flag and an approved share say only that the camera was accepted.
    public private(set) var cameraFlow = LiveVideoFlow.checking
    /// The last counts and track state read for the camera, for the page to show beside its status. Counts only.
    public private(set) var cameraReading: LiveVideoFlowSample?
    /// The one source this call's offer declared: Dan chose it before the call, the host starts it at `ready`, and it needs
    /// no `started` from here. Nil for a call with nothing declared. With a reservation (`reservedVideo`) the call may share
    /// either source later; without one, this is the only source it can ever share.
    public private(set) var declaredShare: LiveShareSource?
    /// The call's offer reserved the one video section with nothing shared and the host answered it with video. Dan may then
    /// start the camera or the screen from the "+" menu, one at a time, and stop it again, without a new call. False for
    /// an audio-only call, a call whose host does not take the reservation, and a call whose offer had no video section:
    /// that call never gains one, and a new call is the only way to share on it.
    public private(set) var reservedVideo = false
    /// Sources the host withdrew on this call. It permits nothing more for them, so a `started` would be refused and
    /// would be answered by a second withdrawal: only a new call can share one again.
    public private(set) var withdrawnShares: Set<LiveShareSource> = []
    public private(set) var work: [String: LiveWork] = [:]
    /// Lookups the host runs for messages Dan typed that this call has seen start, oldest call first. They have no
    /// delegation id, so they are not in `work`, and ending the session does not stop them (see `finish`).
    public var hostLookups: [LiveWork] { currentLookups.compactMap { known[$0] }.ordered() }
    public private(set) var isPlaybackCut = false
    public private(set) var isMuted = false
    public private(set) var isInterrupted = false
    public private(set) var isMapsSpeaking = false
    /// What the current media says about sending Dan's audio. Reset for every new media and when the call ends.
    public private(set) var sendReadiness = LiveSendReadiness()
    public typealias AudioDeadline = @MainActor @Sendable () async -> Void
    public static let defaultAudioDeadline: AudioDeadline = { try? await Task.sleep(for: .seconds(15)) }
    private let audioDeadline: AudioDeadline
    private var audioWait: Task<Void, Never>?
    /// Dan can be heard now: see `LiveSendReadiness`. A microphone he or Apple Maps holds needs only the transport.
    public var canSendAudio: Bool {
        acceptsAudio && !isInterrupted && sendReadiness.isConnected
            && (sendReadiness.isSending || isMuted || isMapsSpeaking)
    }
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
    /// Messages the host told this call have no reply (`timeout`), in the order told. Each is told once. An `ambiguous`
    /// notice is not here: it says only that the reply is uncertain (see `typedReplyNotices`).
    public private(set) var typedUnanswered: [String] = []
    /// Every reply notice the relay sent for a message this device saved and that Dan has not yet been spared: in the order
    /// told, one per message, each under its own conversation. A notice outlives the call that told it and leaves only by
    /// `supersedeReplyNotice` or `dismissReplyNotice`; a later press, an edit, a new call and speech never remove or move it.
    public private(set) var typedReplyNotices: [LiveReplyNotice] = []
    /// The Home message this call's offer named, by id and revision, while the host may still say something about it. It
    /// is nil for a call that was not opened for one, and it is never sent again: a reconnect or a new call starts with
    /// none. It is cleared when the host says the message is lost (`stale` or `unavailable`, however late), so nothing
    /// later can replay or replace it.
    public private(set) var homeBriefing: JarvisHomeBriefingRef?
    /// What the host last said of that message, told for Dan's first ask. `bound` is the first ask handed over with it.
    /// `stale` and `unavailable` are final and the first one stands: before the ask was sent the ask was withheld, and
    /// after `bound` (the host's late word) the ask was interrupted. Either way the model said nothing, the call goes on
    /// and only a new call from a current message gets the message back.
    public private(set) var homeBriefingStatus: VoiceHomeBriefingStatus?
    /// Lookups whose finish never arrived and whose own Stop was answered `nothing_running`: no longer running, outcome
    /// unknown, oldest first. Not in `hostLookups` and not in `retainedWork`.
    public var outcomeUnknownLookups: [LiveWork] { unknownOutcome.compactMap { known[$0] }.ordered() }

    /// The lookup a Stop named, as this device tracked it when it asked. A `nothing_running` answer speaks for that
    /// instance only, under the call, session, grant and epoch that sent it.
    private struct TrackedLookup: Equatable {
        let key: LiveCallKey
        let instance: Int
        let grant: String
        let call: Int
        let tool: String
    }

    private enum Pending { case ack, share(LiveShareSource), stop(LiveStopTarget, TrackedLookup?) }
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
    // The messages this connection accepted by receipt, oldest first: the only ones the relay may send a notice for on it.
    // The newest is the one the core itself reads a notice for. `typedNoticeTold` is the ones already told on it.
    private var typedAccepted: [String] = []
    private var typedNoticeTold: Set<String> = []
    private var typedSpeechKnown: [(messageID: String, speech: LiveTypedSpeech)] = []
    private let typedOwner: String?
    // The signed-in session the press scope is made under. Without it no press has a scope, so none can be matched.
    private let typedOwnerEpoch: Int?
    // The conversation kept past this process, for a relaunched app. Nil once the call may no longer change it.
    private var recovery: VoiceLiveRecovery?
    private var typedDraft = LiveTypedComposer()
    // The press most recently sent: the one the core is waiting on while `typed.isSending`.
    private var typedLastSubmitted: String?
    // Proof that arrived while its press was still waiting for the relay's receipt, by press id. It is applied when the
    // press stops waiting (timeout, a lost connection, a failed write, the call's end), and dropped if a receipt answers.
    private var parkedProofs: [String: LiveTypedProof] = [:]
    // The Chat the next conversation is started from, named by that Chat just before the call starts and taken once when it
    // answers. `launchOrigin` is the running conversation's and goes onto every press made in it.
    private var stagedLaunchOrigin: VoiceHeldPress.LaunchOrigin?
    private var launchOrigin: VoiceHeldPress.LaunchOrigin?
    private var handoffSerial = 0
    // False from the moment a call was answered until an actual end was offered, so a resumable end can still be offered once.
    private var endOffered = true
    private var media: (any LiveMedia)?
    // The camera's picture reading: the totals seen so far, a counter for reads that finished after the share changed, and
    // the time of the last read so the 300 ms screen refresh does not ask the library for statistics every time.
    private var flowWatch = LiveVideoFlowWatch()
    private var flowGeneration = 0
    private var isReadingFlow = false
    private var lastFlowRead: ContinuousClock.Instant?
    private static let flowReadInterval = Duration.seconds(1)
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
    // Lookups of the current call; provider work of the current call is `work`.
    private var currentLookups: Set<LiveCallKey> = []
    // Lookups whose own Stop was answered `nothing_running` while their finish never came: off every list, kept (with their
    // grant and effects) only so that their own later finish can refine the outcome, once.
    private var unknownOutcome: Set<LiveCallKey> = []
    // Which tracked instance of a lookup a key names, so an answer for an earlier lookup under a reused name never ends a new one.
    private var instances: [LiveCallKey: Int] = [:]
    private var instanceSerial = 0
    // Messages Dan was already told the outcome of (no reply, failed lookup) or has an answer for in Live, across calls:
    // each is told once, whichever says it first.
    private var typedClosed: [String] = []
    private var effects: [LiveCallKey: LiveCode] = [:]
    private var resumedKeys: Set<LiveCallKey>?

    /// `requestIDs` replaces the default request id source (used by the shared fixture, which names its requests).
    /// Ids must match `^[A-Za-z0-9_-]{1,128}$` and not repeat within one broker session.
    /// `typedOwner` is the signed-in owner `reconcileTyped` proof must name; without one no proof is ever accepted.
    /// `typedOwnerEpoch` is the signed-in session of that owner: a press is scoped by it and the conversation it was made
    /// in, and only proof read for that same session settles it. Without one no press has a scope, so none is matched.
    /// `recovery` keeps the conversation a relaunched app's next plain start returns to; without it nothing is kept.
    /// `audioDeadline` bounds how long a live call may be unable to send Dan's audio (see `settleAudioWait`).
    public init(
        makeMedia: @escaping @MainActor () -> any LiveMedia,
        broker: any LiveBroker,
        typed typedChannel: (any LiveTypedChannel)? = nil,
        requestIDs: (@MainActor () -> String)? = nil,
        typedOwner: String? = nil,
        typedOwnerEpoch: Int? = nil,
        recovery: VoiceLiveRecovery? = nil,
        audioDeadline: @escaping AudioDeadline = LivePeerSession.defaultAudioDeadline,
        onEvent: @escaping @MainActor (LivePeerEvent) -> Void
    ) {
        self.audioDeadline = audioDeadline
        self.makeMedia = makeMedia
        self.broker = broker
        self.typedChannel = typedChannel
        self.requestIDs = requestIDs
        self.typedOwner = typedOwner
        self.typedOwnerEpoch = typedOwnerEpoch
        self.recovery = recovery
        self.onEvent = onEvent
    }

    /// Nil until the broker answered. Valid for this call only.
    public var binding: LiveBinding? {
        identity.map { LiveBinding(sessionId: $0.sessionId, epoch: $0.epoch, call: callSerial) }
    }

    /// The grant the broker's answer named for this call; nil until it answered and after the call ended. A frame that
    /// names another grant is not this call's, whatever session and epoch it carries.
    public var callGrantID: String? { identity == nil ? nil : grant }

    /// The conversation a dropped call left open: Dan's next `start()` returns to it. Nil while a call runs, after an
    /// actual end, and once the host said it cannot hand it back.
    public var resumableConversationID: String? {
        !endOffered && (phase == .ended || phase == .fellBack) ? knownSession : nil
    }

    /// The conversation Dan's next `start()` asks to return to: a dropped call's, or one whose call ended without him
    /// (a stopped service, a lost session, a failure, or a host that could not hand it back and cannot check for other
    /// calls). A return never takes over a call on another device; only Dan's End or the host's word that it cannot be
    /// continued makes the next start a new call.
    public var continuableConversationID: String? {
        resumableConversationID ?? (phase == .ended || phase == .fellBack ? continuationID : nil)
    }

    private var continuationID: String?
    /// The conversation the start under way asked to return to.
    private var returningTo: String?
    private static let endsContinuedAfter: Set<LiveCode> = ["shutdown", "session_lost", "failed"]

    /// Work the broker keeps running without a media session: after a lost or replaced peer, and until it finishes,
    /// is stopped, or Dan hangs up. A host lookup is kept past a hangup too (the broker does not stop it), until the next
    /// session says whether it still runs.
    public var retainedWork: [LiveWork] {
        retained.compactMap { known[$0] }.ordered()
    }

    /// The receipt the device gave when this call's motion physically stopped (`device_stopped` under the call's own
    /// epoch, delegation and grant), once. Nil is not "still moving": a cancel, a timeout, `work.finished`, a stop
    /// result or a lost connection are all other facts, and none of them is derived into this.
    public func deviceStopReceipt(of work: LiveWork) -> String? { stopReceipts[work.key] }

    private static func isReceiptID(_ value: String) -> Bool { LiveCallID.isValid(value) }

    // MARK: Handshake

    /// Offers audio, and video when asked. `share` is the one source Dan is sharing on this offer: the host takes the video
    /// as his consent only with that declaration, and starts it at `ready` without a frame from here. `reserving` keeps the
    /// video section with nothing shared (only with `offerVideo`), so Dan can start either source later in the call; each
    /// start is then his own act and a `started` from here. A denial for video is retried once as audio only (no
    /// reservation either), so a host that cannot take the reservation still gives a working audio call. A late reply for a
    /// call Dan already ended or replaced is not applied; the session it created is hung up instead. `homeBriefing` is the
    /// Home message to discuss: it rides this first offer and the audio-only retry of it (the same offer, so the same
    /// message), and nothing later. A refusal of it ends the call here, with the host's reason, and is never retried.
    public func start(
        offerVideo: Bool = false, declaring share: LiveShareSource? = nil, reserving: Bool = false,
        homeBriefing briefing: JarvisHomeBriefingRef? = nil
    ) async {
        guard phase == .idle || phase == .ended || phase == .fellBack else { return }
        // A dropped call's conversation is asked for by name. A return that does not get through leaves it with the host
        // for Dan's next start; only the host saying it is gone (or revoked) ends it.
        var resume = continuableConversationID
        // A relaunched app holds nothing in memory: it returns to the saved conversation instead of replacing whatever
        // runs. A Home message opens its own new conversation.
        if resume == nil, briefing == nil, let saved = recovery?.conversationID {
            knownSession = saved
            resume = saved
        }
        var onlyIfIdle = false
        generation += 1
        callSerial += 1
        let mine = generation
        let call = callSerial
        returningTo = resume
        defer { if callSerial == call { returningTo = nil } }
        identity = nil
        grant = nil
        awaitingGrant = []
        resumedKeys = nil
        speechSegment = nil
        held = []
        pending = [:]
        work = [:]
        activeShare = nil
        declaredShare = nil
        reservedVideo = false
        let carriedBriefing = homeBriefing
        let carriedBriefingStatus = homeBriefingStatus
        homeBriefing = nil
        homeBriefingStatus = nil
        withdrawnShares = []
        videoNegotiated = false
        answerVideo = .unknown
        isPlaybackCut = false
        forgetTypedDelivery()
        setPhase(.connecting)
        var withVideo = offerVideo
        let declared = offerVideo ? share : nil
        func startFailed(_ reason: LiveCode) {
            guard resume != nil else { return fallBack(reason) }
            homeBriefing = carriedBriefing
            homeBriefingStatus = carriedBriefingStatus
            // A stopping service drops the call session, so there is nothing left to hand back. Dan's words go to Chat, and
            // his next start still asks for this conversation.
            let gone = reason == "shutdown"
            finish(LiveEnd(reason: reason, reconnectable: !gone), keeping: gone ? .none : .all)
        }
        while true {
            let attempt = makeMedia()
            media = attempt
            micEnabled = nil
            follow(attempt)
            applyCapture()
            let outcome: LiveConnectOutcome
            do {
                let offer = try await attempt.makeOffer(withVideo: withVideo)
                guard mine == generation else { attempt.close(); return }
                if let broken = LiveOfferShape.check(offer) {
                    attempt.close()
                    if mine == generation { startFailed(broken) }
                    return
                }
                outcome = await broker.connect(
                    offerSDP: offer, share: withVideo ? declared : nil, reserveVideo: withVideo && reserving,
                    homeBriefing: briefing, resume: resume, onlyIfIdle: onlyIfIdle)
            } catch {
                attempt.close()
                if mine == generation { startFailed(.localFailure) }
                return
            }
            guard mine == generation else { abandon(outcome, attempt, call: call); return }
            switch outcome {
            case .denied(.videoNotPermitted) where withVideo:
                attempt.close()
                withVideo = false
                if let declared { onEvent(.shareRefused(declared, .videoNotPermitted)) }
            case .denied(.conversationUnavailable) where resume != nil && !onlyIfIdle && broker.canStartOnlyIfIdle:
                // The host no longer holds that call. The same start asks, on a new socket, for a new one in the same
                // conversation, only if no other call runs.
                attempt.close()
                broker.drop()
                onlyIfIdle = true
            case let .denied(reason):
                attempt.close()
                let gone = reason == .revoked || reason == .conversationUnavailable
                if resume != nil, !gone, reason != "replaced" {
                    // The host may have claimed it for this offer; it keeps it only if the channel goes without End.
                    broker.drop()
                    return startFailed(reason)
                }
                // A revoked grant or a conversation the host no longer holds keeps none of its work; any other refusal
                // says nothing about it. This end is actual, so Dan's words go to their Chat once. A host that cannot
                // check for other calls is still only asked to return next time.
                let unchecked = reason == .conversationUnavailable && !onlyIfIdle
                finish(
                    LiveEnd(reason: reason, reconnectable: false), keeping: gone ? .none : .all,
                    continuing: unchecked ? resume : nil)
                return
            case let .fallback(reason):
                attempt.close()
                startFailed(reason)
                return
            case let .ready(ready):
                do { try await attempt.apply(answer: ready.sdpAnswer) } catch {
                    if resume != nil, mine == generation {
                        // A hang-up would end the conversation; dropping the channel leaves it for Dan's next start.
                        attempt.close()
                        broker.drop()
                        startFailed(.localFailure)
                    } else {
                        abandon(outcome, attempt, call: call)
                        if mine == generation { fallBack(.localFailure) }
                    }
                    return
                }
                guard mine == generation else { abandon(outcome, attempt, call: call); return }
                if let knownSession, knownSession != ready.jarvisSessionId {
                    // Another conversation answered: a resumable end that was still open is the actual end of the old
                    // one. Its unsent words and its uncertainty are offered to its own Chat before anything is forgotten.
                    if !endOffered { offerTypedHandoff(for: knownSession) }
                    retained = []
                    unknownOutcome = []
                    forgetCalls()
                    typed.reset()
                }
                // A new conversation takes the Chat that was staged for it (none from Home or anywhere that staged nothing, and
                // none made under another sign-in); a resumed one keeps its own.
                if knownSession != ready.jarvisSessionId || endOffered {
                    launchOrigin = stagedLaunchOrigin.flatMap { $0.epoch == typedOwnerEpoch ? $0 : nil }
                }
                stagedLaunchOrigin = nil
                // The message Dan opened this conversation for stays with the conversation: a call resumed on the same host
                // session (the offer of a reconnect carries none) still owes him the notice if the first ask finds it spent, and
                // that also holds when the host says it after `bound`. A message already lost stays cleared and its word stands.
                let resumedBriefing = briefing == nil && knownSession == ready.jarvisSessionId
                // From here the call's end, if resumable, stays open until the host gives up resuming.
                endOffered = false
                knownSession = ready.jarvisSessionId
                recovery?.save(ready.jarvisSessionId)
                identity = (ready.jarvisSessionId, ready.epoch)
                grant = ready.grantId
                videoNegotiated = ready.video
                answerVideo = withVideo ? LiveAnswerVideo(sdp: ready.sdpAnswer) : .unknown
                declaredShare = withVideo ? declared : nil
                if resumedBriefing {
                    homeBriefing = carriedBriefing
                    homeBriefingStatus = carriedBriefingStatus
                } else {
                    homeBriefing = briefing
                }
                // Only a reservation the host answered with video counts: an audio answer to a video offer reserved nothing.
                reservedVideo = withVideo && ready.video && ready.reserved
                // Declared and negotiated: the host starts this share at ready, so it is sending from the first frame and the
                // phone sends no `started`. Set before the phase moves, so nothing reads a live call with the share missing.
                let beginsShare = withVideo && ready.video ? declared : nil
                activeShare = beginsShare
                openSpeechSegment()
                setPhase(.live)
                // The live phase's callbacks have run by now: they may have ended or replaced this call, or stopped the share
                // (Dan stopped it while connecting). A stopped share is never attached, or nothing would detach it again.
                guard mine == generation else { return }
                applyCapture()
                // Before the early frames: a withdrawal that beat the answer must find the capture running to stop it.
                if let beginsShare {
                    if activeShare == beginsShare { media?.attachVideo(beginsShare) }
                } else if withVideo, let declared {
                    onEvent(.shareRefused(declared, .videoNotNegotiated))
                }
                let early = held
                held = []
                early.forEach(receive)
                reconcileRetained(returned: resume != nil)
                settleAudioWait()
                return
            }
        }
    }

    /// Starts a call from a button. The connecting phase and the new media exist before this returns, so an End pressed
    /// right after it always finds a call to end: `Task { await start() }` would not have run yet, and `hangUp()` does
    /// nothing while idle. The returned task finishes when the broker has answered or the call was ended.
    @discardableResult
    public func begin(
        offerVideo: Bool = false, declaring share: LiveShareSource? = nil, reserving: Bool = false,
        homeBriefing: JarvisHomeBriefingRef? = nil
    ) -> Task<Void, Never> {
        Task.immediate {
            await self.start(offerVideo: offerVideo, declaring: share, reserving: reserving, homeBriefing: homeBriefing)
        }
    }

    /// Dan ends the call, or cancels one still connecting. The broker cannot cancel an in-flight connect: until its
    /// reply arrives, a control would be answered `not_live`. The reply is hung up on arrival (see `start`). A hangup
    /// also stops the work the broker kept, so it is reported ended; cancelling while connecting sends no hangup, so
    /// kept work stays as it was. The broker is told (`cancelConnect`): the entry sends End only for a call it never
    /// answered, and never for a reconnect of one that exists. A running call keeps its peer connection up, with the
    /// microphone and speaker already off, until the host has the hangup (see `LiveBroker.sendHangup`);
    /// `whenPeerReleased` comes once the peer is gone, at once when there was nothing to wait for.
    public func hangUp(whenPeerReleased: (@MainActor () -> Void)? = nil) {
        switch phase {
        case .connecting:
            broker.cancelConnect()
            finish(LiveEnd(reason: .hangup, reconnectable: false), keeping: .all)
            whenPeerReleased?()
        case .live, .degraded:
            // The host hears the hangup before the peer goes: the peer closing first drops the provider's side channel,
            // and the host can then only log the hangup as an orphan.
            let held = HeldPeer(media, then: whenPeerReleased)
            media = nil
            sendReadiness = LiveSendReadiness()
            held.quiet()
            sendHangup(settled: { held.release() })
            finish(LiveEnd(reason: .hangup, reconnectable: false))
        default:
            whenPeerReleased?()
        }
    }

    /// A raw event from the provider's data channel. Only transcript text is used, and only while the call is up.
    public func receiveProviderEvent(_ data: Data) {
        guard phase == .live || phase == .degraded, let fragment = LiveTranscriptFragment.decode(data) else { return }
        onEvent(.transcript(fragment))
    }

    /// The peer connection failed or closed under the call, or it never became able to send Dan's audio. Work the broker
    /// kept is not reported ended: the broker owns that, and the next call says which calls still run (`session.resumed`).
    public func transportLost() {
        guard phase == .live || phase == .degraded else { return }
        finish(LiveEnd(reason: .transportLost, reconnectable: true), keeping: .all)
    }

    // MARK: Dan's inputs

    /// Mute, a system interruption and Apple Maps speaking are three separate holds on the microphone. Ending one
    /// never lifts another, and a new call starts with the microphone held until every hold is clear. Typed
    /// interruption touches none of them.
    public func setMuted(_ muted: Bool) { changeHold { isMuted = muted } }
    public func setAudioInterrupted(_ interrupted: Bool) { changeHold { isInterrupted = interrupted } }
    public func setMapsSpeaking(_ speaking: Bool) { changeHold { isMapsSpeaking = speaking } }

    private var isMicrophoneHeld: Bool { isMuted || isInterrupted || isMapsSpeaking }

    private func changeHold(_ change: () -> Void) {
        let held = isMicrophoneHeld
        change()
        applyCapture()
        // The silence sent while the microphone was held says nothing about whether it is heard now.
        if held, !isMicrophoneHeld { media?.awaitFreshAudio() }
        settleAudioWait()
    }

    /// Held by the app until it is sent or handed over. No end clears it: a handoff Chat has confirmed does
    /// (`confirmTypedHandoff`), and only if Dan has not changed the words since. A resumable end (a lost peer, a
    /// desynchronised call, an epoch the broker ended and may resume) keeps it for the next call and offers nothing.
    /// Any change of the words counts as an edit, so editing away and back to the same words is a new message, not the
    /// press that was sent from it.
    public func setDraft(_ text: String) { typedDraft.replace(with: text) }

    /// The Chat names itself just before it opens Voice, so a press made in that conversation can be found again from it.
    /// Only a call that has not started takes it, and nil (a call from Home, CarPlay, the Watch or an Intent) stages nothing:
    /// the Chat open when the call ends is never taken for the one it began in.
    public func stageLaunchOrigin(_ origin: VoiceHeldPress.LaunchOrigin?) {
        stagedLaunchOrigin = phase == .idle || phase == .ended || phase == .fellBack ? origin : nil
    }

    // MARK: Typed text

    /// Whether Send would write a frame now. Typing is offered only on a live call whose voice socket announced it.
    public var canSendTyped: Bool {
        acceptsAudio && typedChannel != nil && typed.isAvailable && !typed.isSending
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
        guard acceptsAudio, let typedChannel,
              let submission = typed.submitPress(
                  of: typedDraft, scope: LivePressScope(epoch: typedOwnerEpoch, sessionID: knownSession),
                  launchOrigin: launchOrigin) else { return nil }
        typedLastSubmitted = submission.clientMessageID
        typedDraft.claim(submission.clientMessageID)
        if let speechSegment { typedSegmentAtSend[submission.clientMessageID] = speechSegment }
        // A deliberate retry reuses the id of a press that did leave the phone, and its hold and origin with it.
        let earlier = typedHolds.first { $0.clientMessageID == submission.clientMessageID }
        let hold = LiveTypedHold(
            clientMessageID: submission.clientMessageID, text: submission.text, conversationID: knownSession, binding: binding,
            launchOrigin: earlier == nil ? launchOrigin : earlier?.launchOrigin)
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
            // For any message THIS connection accepted, once, and for that message alone: a notice that arrives after a later
            // press was accepted is still the earlier message's, and is never attached to the later one. A message Dan was
            // already told about (a failed lookup) or has a visible answer for gets no second notice, and neither does one
            // that was told already.
            guard typedAccepted.contains(messageID), !typedNoticeTold.contains(messageID) else { return }
            // A timeout is the relay's word that no reply came, so it is dropped when Dan already has a visible answer or
            // was told something definite. An ambiguous notice is only that the reply's storage is uncertain; Live having
            // received the words does not remove it.
            if reason != .ambiguous, typedClosed.contains(messageID) { return }
            typedNoticeTold.insert(messageID)
            closeTyped(messageID)
            typedReplyNotices.append(LiveReplyNotice(messageID: messageID, reason: reason, conversationID: knownSession))
            if reason == .timeout {
                // The relay's word that nothing came and nothing was stored or injected. The core shows its "no reply" for the
                // newest accepted message only (its own rule), so an earlier message's timeout lives in this session's own
                // record; the later message's state is never touched.
                if messageID == typedAccepted.last { typed.receive(message) }
                typedUnanswered.append(messageID)
                if typedUnanswered.count > Self.typedMemoryLimit { typedUnanswered.removeFirst() }
                rememberSpeech(.none, for: messageID)
            }
            // Ambiguous is uncertainty about the reply and nothing else: the core would show it as a definite "no reply", so it
            // is never forwarded, and the speech stays unknown.
            onEvent(.replyUnavailable(typedReplyNotices[typedReplyNotices.count - 1]))
        case let .homeBriefing(status):
            // Only a call that was opened with a message, and whose message is not yet lost, hears of it: the host sends
            // nothing for a call that carried none, and a word after the first loss only repeats it. `bound` is not final:
            // a message that goes after the ask was handed over arrives as `stale` or `unavailable` right behind it, also
            // on a call resumed since, and supersedes it exactly once. The notice is the app's to show.
            guard homeBriefing != nil else { return }
            switch status {
            case .bound:
                guard homeBriefingStatus == nil else { return }
                homeBriefingStatus = .bound
                onEvent(.homeBriefing(.bound))
            case .stale, .unavailable:
                let afterDispatch = homeBriefingStatus == .bound
                homeBriefingStatus = status
                homeBriefing = nil
                onEvent(afterDispatch ? .homeBriefingInterrupted(status) : .homeBriefing(status))
            }
        case let .inputTextReceipt(clientMessageID, status):
            typed.receive(message)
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
            if !typedAccepted.contains(messageID) { typedAccepted.append(messageID) }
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
    /// this session's owner and the signed-in session (epoch) this session was created for, the press's own conversation
    /// and its ORIGINAL id (any letter case), and a root from the server. The epoch is the shell's own `contentEpoch`,
    /// supplied at creation: a number that arrived on a Live frame never stands in for it, and with no epoch nothing is
    /// proof. The proof is judged by the core's matcher (`VoiceHeldPress.isProven(by:epoch:)`), never by a rule written
    /// here. It settles that one hold and clears the draft only while the draft is still exactly as that press left it; it
    /// cuts nothing and starts no confirmation, replay or resend. A proof that carries the server's record that the words
    /// were never handed to the model (`dispatch`) settles nothing: the hold stays and goes to Chat with the call. A press
    /// still waiting for the relay's receipt keeps its own timer: the proof waits for it and applies when the press stops
    /// waiting (a timeout, a drop, a failed write or the call's end), and a receipt that answers first makes it
    /// unnecessary. The proof carries no "not saved" (the storage owner has not defined one), and nothing else resolves a
    /// hold. Returns whether the proof was taken (applied, or kept for that moment).
    @discardableResult
    public func reconcileTyped(_ proof: LiveTypedProof) -> Bool {
        guard let typedOwner, typedOwner == proof.owner,
              let ownerEpoch = typedOwnerEpoch, proof.epoch == ownerEpoch,
              let root = proof.sourceTurnID, !root.isEmpty,
              proof.dispatch == nil,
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

    /// Reads the owner's History for the held presses: each is settled only by its own stored message, found by the shared
    /// matcher (`VoiceHeldPress.receipt(in:epoch:)`): same signed-in session, the owner's own message, the press's
    /// original id, kind `voice`, the conversation it was made in and a `sourceTurnId`. Words, another device, another
    /// kind or one page that does not list the message prove nothing, and none of them resends anything. A message the
    /// server marks as never handed to the model is not a settled press either. Returns how many presses were taken.
    /// A page that does not list a press says nothing about it: it is never evidence that the press was not sent.
    @discardableResult
    public func reconcileTyped(history page: ChatHistoryPage, owner: String, epoch: Int) -> Int {
        var taken = 0
        for hold in typedHolds {
            guard let scope = LivePressScope(epoch: epoch, sessionID: hold.conversationID),
                  let receipt = VoiceHeldPress(clientMessageID: hold.clientMessageID, scope: scope).receipt(in: page, epoch: epoch)
            else { continue }
            let proof = LiveTypedProof(
                owner: owner, conversationID: receipt.sessionID, clientMessageID: hold.clientMessageID,
                messageID: receipt.messageID, sourceTurnID: receipt.sourceTurnID, epoch: epoch, dispatch: receipt.dispatch)
            if reconcileTyped(proof) { taken += 1 }
        }
        return taken
    }

    /// Checks the held presses against the server's own records with the shared check (`VoicePressCheck`): the exact
    /// owner-scoped lookup of each press, by its original id and the conversation it was made in, first; only where that
    /// cannot answer, a bounded read of that conversation's History. Everything here only reads: nothing is sent, replayed or
    /// redirected, and no Chat is chosen (the press's own conversation is asked, never the Chat open now). A press the server
    /// holds is settled exactly like any other proof (storage only, and the draft clears only while it is still that press's
    /// own), and the stored answer the server linked to it, once read back from the same conversation as a Jarvis message,
    /// retires that message's own reply notice and says nothing more. A press the server marks as never handed to the model,
    /// one it does not know (an older backend included), a refused or failed read and a page that does not list it all stay
    /// held and go to Chat with the end: reading nothing never means nothing was stored, and only the owner's own action in
    /// Chat may send those words again. The closures are the app's reads (`JarvisChatClient.submission`, `history` and
    /// `storedMessage`). Returns what the shared check found, by press id, so Chat can tell a stored press from one the
    /// server never handed to the model and from one it could not read.
    @discardableResult
    public func reconcileTyped(
        checking lookup: @Sendable (StoredSubmissionExpectation) async throws -> StoredSubmissionLookup,
        readPage: @Sendable (_ sessionID: String, _ before: String?) async -> ChatHistoryPage?,
        readMessage: @Sendable (_ sessionID: String, _ id: String) async -> ChatHistoryMessage?
    ) async -> [String: VoicePressOutcome] {
        guard let typedOwner, let epoch = typedOwnerEpoch else { return [:] }
        let presses = typedHolds.map { hold in
            VoiceHeldPress(
                clientMessageID: hold.clientMessageID, scope: LivePressScope(epoch: epoch, sessionID: hold.conversationID),
                launchOrigin: hold.launchOrigin)
        }
        guard !presses.isEmpty else { return [:] }
        let outcomes = await VoicePressCheck.outcomes(
            for: presses, epoch: epoch, lookup: lookup, readPage: readPage, readMessage: readMessage)
        // The holds may have changed while the server was read; each proof is judged against the hold it names now.
        for press in presses {
            guard case let .stored(receipt, answerMessageID)? = outcomes[press.clientMessageID],
                  reconcileTyped(LiveTypedProof(
                      owner: typedOwner, conversationID: receipt.sessionID, clientMessageID: press.clientMessageID,
                      messageID: receipt.messageID, sourceTurnID: receipt.sourceTurnID, epoch: epoch)),
                  let answerMessageID else { continue }
            supersedeReplyNotice(
                messageID: receipt.messageID, answerMessageID: answerMessageID, conversationID: receipt.sessionID,
                owner: typedOwner, epoch: epoch)
        }
        return outcomes
    }

    private func isProof(_ proof: LiveTypedProof, ofHold hold: LiveTypedHold, root: String, epoch: Int) -> Bool {
        guard let scope = LivePressScope(epoch: epoch, sessionID: hold.conversationID),
              let receipt = pressReceipt(of: proof, root: root) else { return false }
        return VoiceHeldPress(clientMessageID: hold.clientMessageID, scope: scope).isProven(by: receipt, epoch: epoch)
    }

    private func pressReceipt(of proof: LiveTypedProof, root: String) -> VoicePressReceipt? {
        ChatSubmissionID(proof.clientMessageID).map {
            VoicePressReceipt(
                submissionID: $0, sessionID: proof.conversationID, messageID: proof.messageID, sourceTurnID: root,
                dispatch: proof.dispatch)
        }
    }

    /// The press is saved by proof: its hold goes, the core's warning for that press goes with it, and the draft clears
    /// only while it is still that press's own.
    private func settleStored(_ hold: LiveTypedHold, by proof: LiveTypedProof) {
        if let ownerEpoch = typedOwnerEpoch, let root = proof.sourceTurnID, let receipt = pressReceipt(of: proof, root: root) {
            typed.settle(receipt, epoch: ownerEpoch)
        }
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
        closeTyped(messageID)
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
        typedAccepted = []
        typedNoticeTold = []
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

    /// A later exact linked answer to this message was read in its conversation's History: the shared matcher says so,
    /// for the signed-in owner and session this session was created for, and the notice for that message goes. Nothing
    /// else retires it: not an adjacent message, an edit, the stored request, speech or a later press. Refused (false) for
    /// another owner, another signed-in session, another conversation, an answer that is the message itself, or a message
    /// with no notice, and then nothing moves. It touches no work, hold or draft.
    @discardableResult
    public func supersedeReplyNotice(
        messageID: String, answerMessageID: String, conversationID: String, owner: String, epoch: Int
    ) -> Bool {
        guard let typedOwner, typedOwner == owner, let typedOwnerEpoch, typedOwnerEpoch == epoch,
              !answerMessageID.isEmpty, answerMessageID != messageID,
              let index = typedReplyNotices.firstIndex(where: { $0.messageID == messageID && $0.conversationID == conversationID })
        else { return false }
        typedReplyNotices.remove(at: index)
        return true
    }

    /// Dan dismisses a notice himself. Only that message's, and nothing else changes.
    public func dismissReplyNotice(messageID: String) {
        typedReplyNotices.removeAll { $0.messageID == messageID }
    }

    /// The host gave up resuming this conversation (Dan left Voice, or nothing will start another call): that was the
    /// actual end. The unsent words and the uncertainty are offered once, as `.typedHandoff`. Nothing happens while a call
    /// is running, when the end was already offered, or when there is nothing to hand over. Dan's next start is a new call.
    public func abandonResumption() {
        guard !acceptsAudio, phase != .connecting else { return }
        continuationID = nil
        recovery?.save(nil)
        guard !endOffered else { return }
        endOffered = true
        offerTypedHandoff(for: knownSession)
    }

    /// The call is being shut down without Dan ending it (access was lost): what is saved stays as it is, and nothing
    /// this session does or hears later changes it.
    public func stopSavingConversation() { recovery = nil }

    /// The host dropped the call it was keeping for a return (a stopping service): the words go to Chat now, and Dan's
    /// next start still asks for this conversation.
    public func hostDroppedCall() {
        guard !acceptsAudio, phase != .connecting, !endOffered else { return }
        endOffered = true
        continuationID = knownSession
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
        send(.stop(.speech), pending: .stop(.speech, nil))
    }

    public func resumePlayback() {
        isPlaybackCut = false
        media?.setRemotePlaybackEnabled(true)
    }

    /// Dan stops work. Playback and the microphone are untouched. `work.finished` is what removes it from `work`, and
    /// the stop result alone does not say the motion stopped (see `workEffect`). Provider work only: a lookup the host
    /// ran has no delegation to name (`stopRetainedWork`).
    public func stopWork(delegationId: String) {
        guard acceptsAudio else { return }
        send(.stop(.work(delegationId: delegationId)), pending: .stop(.work(delegationId: delegationId), nil))
    }

    /// One frame, and the broker stops every call of this grant once: current and kept provider work, and every host
    /// lookup of any epoch that still runs (queued ones `never_started`, dispatched ones `unconfirmed`). The result
    /// lists a call id shared by a provider call and a lookup once, and its receipt keeps both. Calls leave `work` and
    /// `hostLookups` only by their own `work.finished`.
    public func stopAllWork() {
        guard acceptsAudio else { return }
        send(.stop(.allWork), pending: .stop(.allWork, nil))
    }

    /// Stops one call the broker names by epoch and call id: work kept past a lost media session, or a host lookup, which
    /// has no delegation id to name, whether it started in this call or an earlier one. The stop rides this session and
    /// grant; the target names the call's own epoch. Only while a session is up: the broker accepts the stop without
    /// one, but the contract names no device channel for it (W3). Returns whether a frame went out.
    /// The broker refuses a name that two of its calls answer to and stops neither. If this device holds two calls under
    /// one epoch and call id, nothing is sent and the result is `rejected(ambiguousWork)`: never a stop, and Dan's other
    /// ways to stop remain (`stopWork`, `stopAllWork`). Whatever the broker answers is relayed as it is: only `applied`
    /// is a stop. `nothing_running` for a host lookup this device tracked, answered to this one still-pending request under
    /// the same call, session, grant and epoch, means only that the lookup is no longer running: it leaves the lists as an
    /// outcome unknown (`lookupOutcomeUnknown`) and its press, history and effects stay. For anything else it is a call
    /// that already ended, and the call leaves its list only by its `work.finished`.
    @discardableResult
    public func stopRetainedWork(_ retainedCall: LiveWork) -> Bool {
        guard acceptsAudio, retained.contains(retainedCall.key) || currentLookups.contains(retainedCall.key) else { return false }
        let target = LiveStopTarget.retainedWork(epoch: retainedCall.epoch, callId: retainedCall.callId)
        let sharing = retained.union(currentLookups).union(work.values.map(\.key)).filter { $0.sharesName(with: retainedCall.key) }
        guard sharing.count == 1 else {
            onEvent(.stopResult(target, .rejected(.ambiguousWork)))
            return false
        }
        // Only a host lookup of this grant whose instance this device tracks can later be answered `nothing_running` as
        // "no longer running, outcome unknown"; anything else is relayed as it is and moves no list.
        var tracked: TrackedLookup?
        if let grant, retainedCall.isHostLookup, LiveCallID.isHostLookup(retainedCall.callId),
           callGrant[retainedCall.key] == grant, let instance = instances[retainedCall.key], let entry = known[retainedCall.key] {
            tracked = TrackedLookup(key: retainedCall.key, instance: instance, grant: grant, call: callSerial, tool: entry.tool)
        }
        send(.stop(target), pending: .stop(target, tracked))
        return true
    }

    /// Whether Dan may start `source` now: the call is live, the host answered the offer's video, the host has not withdrawn
    /// the source, and either the offer declared it or the offer reserved the video section (then either source). A call
    /// whose offer had no video section has neither, so it is never offered a start and a new call is the only way to share.
    public func canStartShare(_ source: LiveShareSource) -> Bool {
        acceptsAudio && videoNegotiated && mayShare(source)
    }

    private func mayShare(_ source: LiveShareSource) -> Bool {
        !withdrawnShares.contains(source) && (declaredShare == source || reservedVideo)
    }

    /// Asks the broker; the track is attached only when it answers `applied`. This is how Dan starts a share mid-call on a
    /// reserved video section, and how he starts one again in the same epoch after he stopped it. Starting the other source
    /// while one shares is a switch, done as two explicit steps: the first source's capture is detached and the host told
    /// it stopped, and only then is the second asked for, so the host never records two and this phone never sends one
    /// while the host thinks it is another. Video that was not negotiated at the offer is refused
    /// (`video_not_negotiated`) and needs a new call, and so does one the host withdrew or one the offer neither declared nor
    /// reserved (nothing is sent for either). Nothing here restarts or substitutes a source on its own.
    public func startShare(_ source: LiveShareSource) {
        guard acceptsAudio else { onEvent(.shareRefused(source, .notLive)); return }
        guard mayShare(source) else {
            onEvent(.shareRefused(source, .videoNotPermitted))
            return
        }
        for other in LiveShareSource.allCases where other != source && (activeShare == other || hasPendingShare(of: other)) {
            stopShare(other)
        }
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

    /// Reads the camera's statistics and updates `cameraFlow`. The screen calls it on every refresh while the camera is the
    /// active share; it reads at most once a second, never twice at once, and drops a reading that finished after the share
    /// changed. It does nothing for a screen share, which legitimately sends no frames while the screen is still. A host
    /// answer that does not receive video is named at once, without a reading: no count can change that.
    public func checkCameraFlow(now: ContinuousClock.Instant = .now) async {
        guard activeShare == .camera, !isReadingFlow, let media else { return }
        if answerVideo.refusesVideo {
            cameraFlow = .fault(.notAccepted)
            return
        }
        if let last = lastFlowRead, now - last < Self.flowReadInterval { return }
        lastFlowRead = now
        isReadingFlow = true
        let generation = flowGeneration
        let sample = await media.videoFlowSample()
        isReadingFlow = false
        guard generation == flowGeneration, activeShare == .camera else { return }
        if let sample { cameraReading = sample }
        cameraFlow = flowWatch.observe(sample, now: now)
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
            guard frame.epoch < identity.epoch, let named = frame.event.workIdentity else { return }
            let key = LiveCallKey(epoch: frame.epoch, callId: named.callId, delegationId: named.delegationId)
            guard known[key] != nil, callGrant[key] == frame.grantId else { return }
        }
        switch frame.event {
        case let .state(state):
            setPhase(state == .degraded ? .degraded : .live)
        case let .workStarted(delegationId, callId, tool):
            let started = LiveWork(delegationId: delegationId, callId: callId, tool: tool, epoch: frame.epoch)
            // A start repeated for a call already known is not new work: it must not replace what the call was. A provider
            // call and a host lookup are two calls even under one epoch and call id, so only the same kind repeats.
            guard !known.keys.contains(where: { $0.sharesName(with: started.key) && $0.isHostLookup == started.isHostLookup }) else { return }
            if let delegationId {
                work[delegationId] = started
            } else {
                currentLookups.insert(started.key)
                trackInstance(of: started.key)
            }
            known[started.key] = started
            callGrant[started.key] = frame.grantId
            onEvent(.workStarted(started))
        case let .workFinished(delegationId, callId, outcome):
            let key = LiveCallKey(epoch: frame.epoch, callId: callId, delegationId: delegationId)
            // Only the call this names, by its whole identity, leaves: a provider call's finish never ends a lookup of the
            // same call id, nor the reverse.
            if retained.contains(key), let finished = known[key] {
                retained.remove(key)
                workFinished(finished, outcome: outcome)
            } else if unknownOutcome.contains(key), callGrant[key] == frame.grantId, let finished = known[key] {
                // The lookup's own finish, late: it refines the outcome once. It never puts the lookup back on a list.
                unknownOutcome.remove(key)
                workFinished(finished, outcome: outcome)
            } else if frame.epoch == identity.epoch {
                if let delegationId, let finished = work[delegationId], finished.callId == callId {
                    work[delegationId] = nil
                    workFinished(finished, outcome: outcome)
                } else if delegationId == nil, currentLookups.remove(key) != nil, let finished = known[key] {
                    workFinished(finished, outcome: outcome)
                }
            }
        case let .workEffect(delegationId, callId, effect, receiptId):
            let key = LiveCallKey(epoch: frame.epoch, callId: callId, delegationId: delegationId)
            guard let reported = known[key], effects[key] == nil else { return }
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
        case let .controlResult(operation, requestId, result):
            handle(result, for: requestId, operation: operation)
        case .unrecognised:
            break
        }
    }

    // MARK: Internals

    private var acceptsAudio: Bool { phase == .live || phase == .degraded }

    // A media that is no longer the call's says nothing about it.
    private func follow(_ attempt: any LiveMedia) {
        sendReadiness = LiveSendReadiness()
        attempt.onSendReadiness = { [weak self, weak attempt] next in
            guard let self, let attempt, self.media === attempt, next != self.sendReadiness else { return }
            self.sendReadiness = next
            self.settleAudioWait()
            self.onEvent(.sendReadinessChanged)
        }
        // From here only this media says whether the system holds the audio, starting with how it is now.
        isInterrupted = false
        attempt.followAudioInterruption { [weak self, weak attempt] held in
            guard let self, let attempt, self.media === attempt else { return }
            self.setAudioInterrupted(held)
        }
    }

    /// A live call that cannot send Dan's audio, with nothing holding his microphone and no dropped connection to wait
    /// for (the peer recovers or fails on its own), is ended as lost after a bounded wait: Voice never stays on opening
    /// the microphone, and Start voice returns to the conversation.
    private func settleAudioWait() {
        guard acceptsAudio, !isInterrupted, !canSendAudio, !sendReadiness.isDisconnected else {
            audioWait?.cancel()
            audioWait = nil
            return
        }
        guard audioWait == nil else { return }
        let mine = generation
        audioWait = Task { @MainActor [weak self, audioDeadline] in
            await audioDeadline()
            guard !Task.isCancelled, let self, self.generation == mine else { return }
            self.audioWait = nil
            self.transportLost()
        }
    }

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

    /// The hangup of a running call. Without a call or a grant no frame can be made and nothing can answer it, so it settles
    /// at once: the peer is never held for a hangup that was not sent.
    private func sendHangup(settled: @escaping @MainActor () -> Void) {
        guard identity != nil, let grant, let frame = controlFrame(.hangup, requestId: nil, grant: grant) else {
            settled()
            return
        }
        broker.sendHangup(frame, settled: settled)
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

    private func hasPendingShare(of source: LiveShareSource) -> Bool {
        pending.values.contains { if case .share(source) = $0 { true } else { false } }
    }

    /// The broker withdrew a source. The track leaves the sender before anything else, the broker is told, and the
    /// capture owner is asked to stop. The ack is sent every time: it is what keeps the broker from ending the call. The
    /// source stays withdrawn until a new offer declares it.
    private func revokeShare(_ source: LiveShareSource) {
        dropPendingShares(of: source)
        withdrawnShares.insert(source)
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
        typedAccepted = []
        typedNoticeTold = []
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
            let key = call.key
            confirmed.insert(key)
            // A lookup this call already follows is not kept twice, and one already off the lists is never put back by a list.
            if currentLookups.contains(key) || unknownOutcome.contains(key) { continue }
            let entry = known[key] ?? LiveWork(delegationId: call.delegationId, callId: call.callId, tool: call.tool, epoch: call.epoch)
            known[key] = entry
            // A call this device did not start is the broker's word under this grant.
            if callGrant[key] == nil { callGrant[key] = grant }
            if entry.isHostLookup, instances[key] == nil { trackInstance(of: key) }
            if retained.insert(key).inserted { onEvent(.workDetached(entry)) }
        }
        resumedKeys = confirmed
    }

    private func trackInstance(of key: LiveCallKey) {
        instanceSerial += 1
        instances[key] = instanceSerial
    }

    /// Kept work the new session did not list is not claimed to run. A fresh complete list is the broker's word about its
    /// own grant's ledger only: for work kept under this grant, a provider call that is not listed is over, and a host
    /// lookup that is not listed is no longer running with an outcome the device does not know (the answer, if any, is in
    /// the host's store, not in a frame). Work kept under an earlier grant is not this list's to settle and stays as it
    /// was: nothing is inferred about it. A return (`returned`) is the exception: the host closed the earlier grant's
    /// runs with the lost channel before it handed the conversation back, so its work is settled too.
    private func reconcileRetained(returned: Bool) {
        let confirmed = resumedKeys ?? []
        resumedKeys = nil
        guard acceptsAudio, let grant else { return }
        let unlisted = retained.subtracting(confirmed).filter { returned || callGrant[$0] == grant }
        let gone = unlisted.filter { !$0.isHostLookup }.compactMap { known[$0] }.ordered()
        let unknown = unlisted.filter(\.isHostLookup).compactMap { known[$0] }.ordered()
        retained.subtract(unlisted)
        gone.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
        for lookup in unknown {
            unknownOutcome.insert(lookup.key)
            onEvent(.lookupOutcomeUnknown(lookup))
        }
    }

    /// A reply for a call nobody wants any more was hung up: the broker stops the provider calls it kept for that session
    /// (and says so), and nothing else. A host lookup is not stopped by a hangup, so it stays followed until the next
    /// session says whether it still runs; claiming it ended would be a guess.
    private func endRetained() {
        let ended = retainedWork.filter { !$0.isHostLookup }
        retained.subtract(ended.map(\.key))
        forgetCalls()
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
    }

    /// Nothing about the calls this device knew is evidence any more: the broker's ledger for them is gone. Calls still
    /// kept (a host lookup that outlives a hangup) are the exception: they keep their identity and grant, and so does a
    /// lookup that is only waiting for its own late finish.
    private func forgetCalls() {
        let kept = retained.union(unknownOutcome)
        known = known.filter { kept.contains($0.key) }
        effects = effects.filter { kept.contains($0.key) }
        stopReceipts = stopReceipts.filter { kept.contains($0.key) }
        callGrant = callGrant.filter { kept.contains($0.key) }
        instances = instances.filter { kept.contains($0.key) }
    }

    /// The call is over: tell the host, and for a lookup that failed say so once (`lookupFailed`).
    private func workFinished(_ finished: LiveWork, outcome: LiveCode) {
        onEvent(.workFinished(finished, outcome: outcome))
        guard outcome == .failed, let messageID = finished.messageID, !typedClosed.contains(messageID),
              !typedNoticeTold.contains(messageID) else { return }
        typedNoticeTold.insert(messageID)
        closeTyped(messageID)
        onEvent(.lookupFailed(finished, messageID: messageID))
    }

    private func closeTyped(_ messageID: String) {
        guard !typedClosed.contains(messageID) else { return }
        typedClosed.append(messageID)
        if typedClosed.count > Self.typedMemoryLimit { typedClosed.removeFirst() }
    }

    private func handle(_ result: LiveControlResult, for requestId: String?, operation: String) {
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
            // Set first: a capture that fails inside `attachVideo` stops this share, and that stop must find it active.
            // `startShare` already ended any other source, so this is only a guard: the one video sender carries one
            // source, and the other's owner is told it was released.
            if let other = activeShare, other != source { onEvent(.releaseShare(other)) }
            activeShare = source
            media?.attachVideo(source)
        case let (.share(source), .rejected(reason)):
            onEvent(.shareRefused(source, reason))
        case let (.stop(target, tracked), result):
            onEvent(.stopResult(target, result))
            if case .nothingRunning = result, operation == LiveControl.stop(target).operation, let tracked {
                lookupNoLongerRuns(tracked)
            }
        case (.share, .nothingRunning), (.ack, _):
            break
        }
    }

    /// The broker answered the Stop of one lookup `nothing_running`. That is its word about that exact call and no more:
    /// it is no longer running, and how it ended is not known. The lookup leaves the lists as an outcome unknown; its
    /// press, history and effect evidence stay, and its own later finish may still say how it ended, once. Every part of
    /// the lookup's identity must still be what the Stop was made for: this call, this grant, the same tracked instance of
    /// the same tool, and no other call of this device that answers to the same epoch and call id (a provider call
    /// sharing the id would make the broker's answer ambiguous about which one it meant).
    private func lookupNoLongerRuns(_ tracked: TrackedLookup) {
        let key = tracked.key
        let sharing = retained.union(currentLookups).union(work.values.map(\.key)).filter { $0 != key && $0.sharesName(with: key) }
        guard tracked.call == callSerial, let grant, tracked.grant == grant, acceptsAudio,
              retained.contains(key) || currentLookups.contains(key),
              callGrant[key] == grant, instances[key] == tracked.instance,
              let entry = known[key], entry.isHostLookup, entry.tool == tracked.tool,
              sharing.isEmpty else { return }
        retained.remove(key)
        currentLookups.remove(key)
        unknownOutcome.insert(key)
        onEvent(.lookupOutcomeUnknown(entry))
    }

    private func fallBack(_ reason: LiveCode) {
        generation += 1
        media = nil
        sendReadiness = LiveSendReadiness()
        micEnabled = nil
        setPhase(.fellBack)
        settleAudioWait()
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

    private func finish(_ end: LiveEnd, keeping: Keeping = .none, continuing: String? = nil) {
        guard phase == .connecting || acceptsAudio else { return }
        // Set before the end is reported, so whoever hears it knows whether the next start is a return. A call that was
        // live, or a return still being set up, keeps its conversation when another call replaces it: that call may be
        // running, so the next start only asks to return. A new call that never opened has none.
        let replaced = end.reason == "replaced" && (identity != nil || returningTo != nil) ? knownSession : nil
        continuationID = end.reconnectable
            ? nil : continuing ?? replaced ?? (Self.endsContinuedAfter.contains(end.reason) ? knownSession : nil)
        // A new call that never opened decides nothing about the conversation saved before it, unless Dan ended it.
        if end.reason == .hangup || identity != nil || returningTo != nil {
            recovery?.save(continuationID ?? (end.reconnectable ? knownSession : nil))
        }
        generation += 1
        media?.close()
        media = nil
        sendReadiness = LiveSendReadiness()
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
        // A hangup or a lost session stops the broker's provider ledger (or leaves it kept) and does not stop a host
        // lookup: the host ends it when its grant is over. So a lookup outlives every end but a revoked grant, which ends
        // it and is not carried forward; its words and its answer are in the host's store, not in this call.
        let lookupsOutlive = end.reason != .revoked
        func outlives(_ key: LiveCallKey) -> Bool { key.isHostLookup ? lookupsOutlive : keeps(key.callId, keeping) }
        let following = work.values.sorted { ($0.delegationId ?? "") < ($1.delegationId ?? "") }
            + currentLookups.compactMap { known[$0] }.ordered()
        var detached: [LiveWork] = []
        var ended: [LiveWork] = []
        for running in following {
            if outlives(running.key) {
                retained.insert(running.key)
                detached.append(running)
            } else {
                ended.append(running)
            }
        }
        let dropped = retained.filter { !outlives($0) }
        ended += dropped.compactMap { known[$0] }.ordered()
        retained.subtract(dropped)
        if !lookupsOutlive { unknownOutcome = [] }
        switch keeping {
        case .none: forgetCalls()
        default: if !lookupsOutlive { forgetCalls() }
        }
        work = [:]
        currentLookups = []
        setPhase(.ended)
        settleAudioWait()
        detached.forEach { onEvent(.workDetached($0)) }
        ended.forEach { onEvent(.workFinished($0, outcome: .sessionEnded)) }
        if let share { onEvent(.releaseShare(share)) }
        onEvent(.ended(end, handoff: offer))
    }

    /// The words and the uncertainty an actual end leaves, as one offer to the conversation's own Chat; nil when there are
    /// neither. The notice comes from the holds, never from the words: a press the phone cannot settle is uncertain even
    /// when Dan has since edited or cleared the box, and a settled one is not. Each uncertain press travels as its own
    /// `VoiceTypedHandoff.Press`, oldest first, one each, with the identity it was made under: the signed-in session
    /// (`typedOwnerEpoch`, the shell's own epoch), this call's conversation and its original press id. The root stays
    /// unknown until the owner's History names it, and a press made without an epoch or a conversation is kept without
    /// an identity (it can never be matched). A draft that is still exactly the copy of one of them is not sent a second
    /// time as unsent text; an edited draft, even back to the same words, is Dan's own new message and travels as well.
    /// The offer is bound to this conversation: a different Chat never takes it, so a press made here is never retried,
    /// or targeted, from anywhere else, and the session never makes a request of its own when History cannot be read.
    private func makeTypedHandoffOffer(for conversation: String?) -> LiveTypedHandoffOffer? {
        let mine = typedHolds.filter { $0.conversationID == conversation }
        let notice: VoiceTypedInput.Notice? = mine.isEmpty ? nil : (typed.uncertaintyNotice == .mayBeSent ? .mayBeSent : .unconfirmed)
        let draftIsAPress = typedDraft.isCopyOfAny(mine.map(\.clientMessageID))
        let presses = mine.map { hold in
            VoiceTypedHandoff.Press(
                text: hold.text,
                held: VoiceHeldPress(
                    clientMessageID: hold.clientMessageID,
                    scope: LivePressScope(epoch: typedOwnerEpoch, sessionID: hold.conversationID),
                    launchOrigin: hold.launchOrigin))
        }
        guard let handoff = VoiceTypedHandoff(
            draft: draftIsAPress ? "" : draft, presses: presses, notice: notice) else { return nil }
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

/// The peer connection of a call Dan hung up, kept for the host to hear the hangup. Its capture, playback and audio are
/// released at once; the peer itself is closed when the broker settles the hangup, once, whichever way that comes.
@MainActor
private final class HeldPeer {
    private var peer: (any LiveMedia)?
    private var then: (@MainActor () -> Void)?

    init(_ peer: (any LiveMedia)?, then: (@MainActor () -> Void)?) {
        self.peer = peer
        self.then = then
    }

    func quiet() {
        peer?.setMicrophoneEnabled(false)
        peer?.setRemotePlaybackEnabled(false)
        peer?.detachVideo()
        peer?.releaseAudio()
    }

    func release() {
        peer?.close()
        peer = nil
        let done = then
        then = nil
        done?()
    }
}
