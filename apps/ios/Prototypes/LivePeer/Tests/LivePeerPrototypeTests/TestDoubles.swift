import Foundation
import JarvisCore
@testable import LivePeerPrototype

// Synthetic peer: a scripted media stack and broker. No microphone, camera, network or WebRTC library.

// A test's reading is asked for and answered at once, so it always belongs to the current reset.
extension LiveSendReadiness {
    mutating func read(_ records: [LiveStatsRecord]) { read(records, generation: generation) }
}

@MainActor
final class FakeMedia: LiveMedia {
    enum Failure: Error { case rejected }

    var offerSDP: String?
    var applyError: Error?
    var onSendReadiness: (@MainActor (LiveSendReadiness) -> Void)?
    private var readiness = LiveSendReadiness()

    /// Moves send readiness the way the native adapter does and tells the session.
    func report(_ change: (inout LiveSendReadiness) -> Void) {
        change(&readiness)
        onSendReadiness?(readiness)
    }

    /// The system's interruption source this media follows; a rig gives all its medias the same one.
    var system = LiveAudioInterruption()
    /// What the session asked to be told, kept so a test can call it late.
    private(set) var interruptionFollower: (@MainActor (Bool) -> Void)?
    private var unfollow: (@MainActor () -> Void)?
    func followAudioInterruption(_ follower: @escaping @MainActor (Bool) -> Void) {
        interruptionFollower = follower
        unfollow = system.follow(follower)
    }
    func awaitFreshAudio() { report { $0.awaitAudio() } }

    static func sentAudio(_ packets: Double) -> [LiveStatsRecord] {
        [LiveStatsRecord(type: "outbound-rtp", kind: "audio", numbers: ["packetsSent": packets])]
    }
    private(set) var offers: [String] = []
    private(set) var appliedAnswers: [String] = []
    /// Every call to `setMicrophoneEnabled`, in order. A new libwebrtc audio track starts enabled.
    private(set) var microphoneCalls: [Bool] = []
    private(set) var isPlaybackEnabled = true
    private(set) var attached: LiveShareSource?
    /// Every `attachVideo` this peer was given, in order; detaching never removes one.
    private(set) var attaches: [LiveShareSource] = []
    /// Runs inside `attachVideo`, where the native adapter reports a capture that cannot start.
    var onAttach: ((LiveShareSource) -> Void)?
    private(set) var isClosed = false
    private(set) var isAudioReleased = false
    /// While set, `makeOffer` waits for `releaseOffer()`: the window in which Dan can end a call that has no offer yet.
    var holdsOffer = false
    private var offerWaiting: CheckedContinuation<Void, Never>?
    /// While set, `apply(answer:)` waits for `releaseApply()`: the window between the host's `ready` and a live call.
    var holdsApply = false
    private var applyWaiting: CheckedContinuation<Void, Never>?

    var isMicrophoneEnabled: Bool { microphoneCalls.last ?? true }
    var isOfferPending: Bool { offerWaiting != nil }

    func makeOffer(withVideo: Bool) async throws -> String {
        if holdsOffer { await withCheckedContinuation { offerWaiting = $0 } }
        let sdp = offerSDP ?? "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
            + (withVideo ? "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n" : "")
            + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
        offers.append(sdp)
        return sdp
    }

    func releaseOffer() {
        offerWaiting?.resume()
        offerWaiting = nil
    }

    func apply(answer: String) async throws {
        if holdsApply { await withCheckedContinuation { applyWaiting = $0 } }
        if let applyError { throw applyError }
        appliedAnswers.append(answer)
    }

    func releaseApply() {
        applyWaiting?.resume()
        applyWaiting = nil
    }

    var isApplyPending: Bool { applyWaiting != nil }

    func setMicrophoneEnabled(_ enabled: Bool) { microphoneCalls.append(enabled) }
    func setRemotePlaybackEnabled(_ enabled: Bool) { isPlaybackEnabled = enabled }
    func attachVideo(_ source: LiveShareSource) {
        attached = source
        attaches.append(source)
        onAttach?(source)
    }
    func detachVideo() { attached = nil }
    /// Answers `videoFlowSample()` one reading at a time; once they run out it says nothing, as a library that cannot read.
    var flowSamples: [LiveVideoFlowSample?] = []
    private(set) var flowReads = 0
    func videoFlowSample() async -> LiveVideoFlowSample? {
        flowReads += 1
        return flowSamples.isEmpty ? nil : flowSamples.removeFirst()
    }
    func releaseAudio() {
        isAudioReleased = true
        unfollow?()
    }
    func close() {
        isClosed = true
        attached = nil
        unfollow?()
    }
}

@MainActor
final class FakeBroker: LiveBroker {
    var replies: [LiveConnectOutcome] = []
    var holdsReplies = false
    private(set) var offers: [String] = []
    /// The conversation each offer asked to return to, in the order the offers were made; nil is a new call.
    private(set) var resumes: [String?] = []
    private(set) var drops = 0
    /// The `share` each offer declared, in the order the offers were made; nil is an audio-only offer.
    private(set) var shares: [LiveShareSource?] = []
    /// Whether each offer asked for a video reservation, in the order the offers were made.
    private(set) var reserves: [Bool] = []
    /// The Home message each offer carried, in the order the offers were made; nil is an offer without one.
    private(set) var briefings: [JarvisHomeBriefingRef?] = []
    private(set) var sent: [LiveControlFrame] = []
    private var waiting: [CheckedContinuation<LiveConnectOutcome, Never>] = []

    var waitingCount: Int { waiting.count }

    func connect(
        offerSDP: String, share: LiveShareSource?, reserveVideo: Bool, homeBriefing: JarvisHomeBriefingRef?, resume: String?,
        onlyIfIdle: Bool
    ) async -> LiveConnectOutcome {
        offers.append(offerSDP)
        resumes.append(resume)
        shares.append(share)
        reserves.append(reserveVideo)
        briefings.append(homeBriefing)
        if holdsReplies { return await withCheckedContinuation { waiting.append($0) } }
        return replies.isEmpty ? .fallback("create_failed") : replies.removeFirst()
    }

    func drop() { drops += 1 }

    func send(_ frame: LiveControlFrame) { sent.append(frame) }

    /// While set, a hangup is written but not settled until `settleHangups()`: the window in which the host has not yet
    /// answered it and the peer must stay up.
    var holdsHangups = false
    private var unsettled: [@MainActor () -> Void] = []

    func sendHangup(_ frame: LiveControlFrame, settled: @escaping @MainActor () -> Void) {
        sent.append(frame)
        if holdsHangups { unsettled.append(settled) } else { settled() }
    }

    func settleHangups() {
        let all = unsettled
        unsettled = []
        all.forEach { $0() }
    }

    /// Answers the oldest connect still waiting, which is how a delayed reply reaches the device.
    func reply(_ outcome: LiveConnectOutcome) { waiting.removeFirst().resume(returning: outcome) }
}

/// SIMULATED. Stands in for the `/voice` relay's typed-input handling and for the Live model. It mirrors
/// `receiveTypedInput` in the relay on main (d7e40f6dc), read from source and never captured from a running server:
/// per-connection ids, a repeat of the same text answered with the same receipt, the same id with other text refused as
/// `conflict`, and a record that is lost when the connection drops. Whether a message saved this way ever reaches the
/// real Live model is not modelled and not proven: `liveAnswer` simply reads what was saved.
@MainActor
final class SimulatedConversation {
    struct Frame: Equatable {
        let clientMessageID: String
        let text: String
    }

    private(set) var saved: [(messageID: String, text: String)] = []
    private(set) var received: [Frame] = []
    private var known: [String: (text: String, messageID: String)] = [:]
    /// The reason the relay refuses the next frame with. A refusal saves nothing.
    var refuseNext: String?

    static func accepted(_ id: String, _ messageID: String = "m1") -> String {
        #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"\#(id)","status":"accepted","messageId":"\#(messageID)"}"#
    }

    static func rejected(_ id: String, _ reason: String) -> String {
        #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"\#(id)","status":"rejected","reason":"\#(reason)"}"#
    }

    /// The relay's notice that a saved message will get no spoken reply (the provider could not answer it).
    static func replyUnavailable(_ messageID: String, _ reason: String = "timeout") -> String {
        #"{"type":"jarvis.voice.reply.unavailable","messageId":"\#(messageID)","reason":"\#(reason)"}"#
    }

    /// The receipt JSON the relay would answer with.
    func receive(_ frame: Frame) -> String {
        received.append(frame)
        let id = frame.clientMessageID
        let text = frame.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let reason = refuseNext {
            refuseNext = nil
            return Self.rejected(id, reason)
        }
        if let earlier = known[id] {
            return earlier.text == text ? Self.accepted(id, earlier.messageID) : Self.rejected(id, "conflict")
        }
        let messageID = "m\(saved.count + 1)"
        saved.append((messageID, text))
        known[id] = (text, messageID)
        return Self.accepted(id, messageID)
    }

    /// The voice connection closed: the relay forgets every id it knew on it. Saved messages stay saved.
    func connectionDropped() { known = [:] }

    /// What a follow-up spoken afterwards can draw on. SIMULATED: it only reads the saved messages.
    func liveAnswer(to spoken: String) -> String {
        "Re \(spoken). Known: " + saved.map(\.text).joined(separator: "; ")
    }
}

/// SIMULATED voice socket in front of a `SimulatedConversation`. Receipts are queued, never pushed, so a test decides
/// when (or whether) each one arrives. A refusal throws what JarvisCore's `VoiceSessionClient.sendInputText` throws.
@MainActor
final class SimulatedVoicePath: LiveTypedChannel {
    enum Behaviour {
        /// The relay gets the frame and its receipt is queued.
        case delivers
        /// Nothing was written: this connection has not announced typing.
        case refuses
        /// The relay gets and saves the frame, its receipt is queued, and the write still reports a failure.
        case writesThenFails
        /// The write fails and the relay never sees the frame.
        case lostBeforeTheRelay
    }

    enum Failure: Error { case socketClosed }

    let relay = SimulatedConversation()
    var behaviour = Behaviour.delivers
    /// What this connection's `ready` said about `acceptsMicrophoneSuspended`. The test that announces typing sets it.
    var advertisesMicrophoneSuspended = false
    /// Every call to `sendInputText`, including refused and lost ones.
    private(set) var attempts: [SimulatedConversation.Frame] = []
    /// The capture-held reading the session passed with each attempt.
    private(set) var captureReadings: [Bool] = []
    /// What JarvisCore's real encoder writes for each attempt: the exact bytes that would leave on the Voice socket.
    /// With a JarvisCore that has the microphone claim, the claim is what `VoiceSessionClient` would add: the reading,
    /// and only when this connection advertised it. A core without it can never carry the key.
    private(set) var wire: [String] = []
    private var queuedReceipts: [String] = []

    func sendInputText(clientMessageID: String, text: String, captureSuspended: Bool) async throws {
        let frame = SimulatedConversation.Frame(clientMessageID: clientMessageID, text: text)
        attempts.append(frame)
        captureReadings.append(captureSuspended)
        #if JARVISCORE_MICROPHONE_CLAIM
        wire.append(try VoiceClientMessage.inputText(
            clientMessageID: clientMessageID, text: text,
            microphoneSuspended: captureSuspended && advertisesMicrophoneSuspended).jsonString())
        #else
        wire.append(try VoiceClientMessage.inputText(clientMessageID: clientMessageID, text: text).jsonString())
        #endif
        switch behaviour {
        case .delivers:
            queuedReceipts.append(relay.receive(frame))
        case .refuses:
            throw VoiceProtocolError.invalidState
        case .writesThenFails:
            queuedReceipts.append(relay.receive(frame))
            throw Failure.socketClosed
        case .lostBeforeTheRelay:
            throw Failure.socketClosed
        }
    }

    func takeReceipts() -> [String] {
        defer { queuedReceipts = [] }
        return queuedReceipts
    }

    /// The connection dies: queued receipts never arrive, the relay forgets its ids, and the next `ready` must say
    /// again what it advertises.
    func drop() {
        queuedReceipts = []
        advertisesMicrophoneSuspended = false
        relay.connectionDropped()
    }
}

/// A wait the test ends by hand, in place of a real one. A cancelled waiter simply goes.
@MainActor
final class ManualDeadline {
    private var waiting: [AsyncStream<Void>.Continuation] = []

    func wait() async {
        let (stream, continuation) = AsyncStream<Void>.makeStream()
        waiting.append(continuation)
        for await _ in stream {}
    }

    func expire() async {
        for _ in 0..<20 { await Task.yield() }
        let due = waiting
        waiting = []
        due.forEach { $0.finish() }
        for _ in 0..<20 { await Task.yield() }
    }
}

@MainActor
final class Rig {
    let broker = FakeBroker()
    let typedPath = SimulatedVoicePath()
    private(set) var medias: [FakeMedia] = []
    var events: [LivePeerEvent] = []
    /// Runs inside the session's event callback, where the app may act on the session before the callback returns.
    var react: ((LivePeerEvent) -> Void)?
    /// Every media made from now on holds its offer until `releaseOffer()`.
    var holdsOffers = false
    /// The one interruption source every media of this rig follows.
    let system = LiveAudioInterruption()
    private(set) var session: LivePeerSession!
    private var requestCount = 0

    var media: FakeMedia { medias[medias.count - 1] }
    /// Stands for the wait for Dan's audio to go out.
    let audioDeadline = ManualDeadline()

    init(
        requestIDs: [String]? = nil, typed channel: (any LiveTypedChannel)? = nil, typedOwner: String? = nil,
        typedOwnerEpoch: Int? = nil
    ) {
        var scripted = requestIDs ?? []
        session = LivePeerSession(
            makeMedia: { [unowned self] in
                let media = FakeMedia()
                media.holdsOffer = holdsOffers
                media.system = system
                medias.append(media)
                return media
            },
            broker: broker,
            typed: channel ?? typedPath,
            requestIDs: { [unowned self] in
                requestCount += 1
                return scripted.isEmpty ? "r\(requestCount)" : scripted.removeFirst()
            },
            typedOwner: typedOwner,
            typedOwnerEpoch: typedOwnerEpoch,
            audioDeadline: { [audioDeadline] in await audioDeadline.wait() },
            onEvent: { [unowned self] in
                events.append($0)
                react?($0)
            })
    }

    /// The answer carries a video section when `video` is true, the way the host's does, unless a test passes its own.
    /// `reserved` is the host saying it kept the offer's video section for a source Dan starts later.
    static func ready(
        epoch: Int = 1, video: Bool = false, session: String = "js-1", grantId: String? = "grant-1", answer: String? = nil,
        reserved: Bool = false
    ) -> LiveConnectOutcome {
        let audio = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"
        let sdp = answer ?? (video ? audio + "m=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n" : audio)
        return .ready(LiveReady(
            jarvisSessionId: session, grantId: grantId, epoch: epoch, sdpAnswer: sdp, video: video, reserved: reserved))
    }

    /// A call that is already live.
    static func live(
        epoch: Int = 1, video: Bool = false, offerVideo: Bool = false, declaring share: LiveShareSource? = nil,
        reserving: Bool = false, grantId: String? = "grant-1", typedOwner: String? = nil, typedOwnerEpoch: Int? = nil,
        answer: String? = nil, homeBriefing: JarvisHomeBriefingRef? = nil
    ) async -> Rig {
        let rig = Rig(typedOwner: typedOwner, typedOwnerEpoch: typedOwnerEpoch)
        rig.broker.replies = [ready(epoch: epoch, video: video, grantId: grantId, answer: answer, reserved: reserving)]
        await rig.session.start(offerVideo: offerVideo, declaring: share, reserving: reserving, homeBriefing: homeBriefing)
        return rig
    }

    static func frame(
        _ type: String, _ fields: String = "", epoch: Int = 1, session id: String = "js-1", grant: String = "grant-1"
    ) -> LiveServerFrame {
        let json = #"{"type":"jarvis.live.\#(type)","jarvisSessionId":"\#(id)","grantId":"\#(grant)","epoch":\#(epoch)\#(fields.isEmpty ? "" : "," + fields)}"#
        return try! JSONDecoder().decode(LiveServerFrame.self, from: Data(json.utf8))
    }

    /// Delivers a frame exactly as the broker's `toClient` stamps it.
    func receive(_ type: String, _ fields: String = "", epoch: Int = 1, session id: String = "js-1", grant: String = "grant-1") {
        session.receive(Self.frame(type, fields, epoch: epoch, session: id, grant: grant))
    }

    func workStarted(_ delegationId: String = "d_watch", callId: String = "c_watch", epoch: Int = 1) {
        receive("work.started", #""delegationId":"\#(delegationId)","callId":"\#(callId)","tool":"ask_jarvis""#, epoch: epoch)
    }

    func workFinished(_ outcome: String, delegationId: String = "d_watch", callId: String = "c_watch", epoch: Int = 1) {
        receive("work.finished", #""delegationId":"\#(delegationId)","callId":"\#(callId)","outcome":"\#(outcome)""#, epoch: epoch)
    }

    /// A host lookup for a typed message (broker 7ad4ddd9c): `typed_<messageId>`, never a delegationId.
    func lookupStarted(_ messageID: String = "m-7", epoch: Int = 1) {
        receive("work.started", #""callId":"typed_\#(messageID)","tool":"ask_jarvis""#, epoch: epoch)
    }

    func lookupFinished(_ outcome: String, messageID: String = "m-7", epoch: Int = 1) {
        receive("work.finished", #""callId":"typed_\#(messageID)","outcome":"\#(outcome)""#, epoch: epoch)
    }

    /// The broker's answer to the last control the device sent, or to the one sent at `index` (answers may arrive in any
    /// order). `for` names the frame type the control was, as the broker's result does.
    func answerLastControl(_ result: String, epoch: Int = 1, controlAt index: Int? = nil, operation: String? = nil) {
        let sent = broker.sent[index ?? broker.sent.count - 1]
        receive(
            "control.result",
            #""for":"\#(operation ?? sent.control.operation)","requestId":"\#(sent.requestId!)","result":\#(result)"#, epoch: epoch)
    }

    func settle(until condition: () -> Bool) async {
        var turns = 0
        while !condition(), turns < 1_000 {
            await Task.yield()
            turns += 1
        }
    }

    // MARK: Typed text

    /// The binding the host stamps on voice-socket messages of the current call.
    var binding: LiveBinding { session.binding! }

    /// The voice socket announces typing on this call's connection. `acceptsMicrophoneSuspended` is the optional
    /// capability field: nil leaves it out, as a relay that does not offer it does.
    func typedReady(
        maxChars: Int = 4_000, interruptResponse: Bool = true, acceptsMicrophoneSuspended: Bool? = nil,
        binding: LiveBinding? = nil
    ) {
        let capability = acceptsMicrophoneSuspended.map { #","acceptsMicrophoneSuspended":\#($0)"# } ?? ""
        typedPath.advertisesMicrophoneSuspended = acceptsMicrophoneSuspended == true
        deliverTyped(
            #"{"type":"jarvis.voice.input_text.ready","maxChars":\#(maxChars),"interruptResponse":\#(interruptResponse)\#(capability)}"#,
            binding: binding)
    }

    func deliverTyped(_ json: String, binding: LiveBinding? = nil) {
        session.receiveTyped(VoiceServerMessage.decode(json), binding: binding ?? self.binding)
    }

    /// Delivers every receipt the simulated relay has answered with so far.
    func flushReceipts(binding: LiveBinding? = nil) {
        typedPath.takeReceipts().forEach { deliverTyped($0, binding: binding) }
    }

    /// Presses Send and lets the write run. Returns the id when a frame was attempted.
    @discardableResult
    func sendTyped() async -> String? {
        let before = typedPath.attempts.count
        guard let id = session.sendTyped() else { return nil }
        await settle(until: { typedPath.attempts.count > before })
        await Task.yield()
        return id
    }

    /// Like `sendTyped`, for a test that expects a frame to be attempted.
    @discardableResult
    func send() async throws -> String {
        guard let id = await sendTyped() else { throw SendNotAttempted() }
        return id
    }

    struct SendNotAttempted: Error {}

    /// The voice socket drops while the Live call carries on.
    func voicePathDrops() {
        typedPath.drop()
        session.typedPathLost(binding: binding)
    }

    var typedSavedEvents: [LivePeerEvent] {
        events.filter { if case .typedSaved = $0 { true } else { false } }
    }

    var reachedLiveEvents: [LivePeerEvent] {
        events.filter { if case .typedReachedLive = $0 { true } else { false } }
    }

    /// The host's evidence that Live received a saved message. The broker owner has yet to define the real signal, so
    /// a test supplies it on purpose and never from a receipt.
    func reachedLive(_ messageID: String = "m1", binding: LiveBinding? = nil) {
        session.typedReachedLive(messageID: messageID, binding: binding ?? self.binding)
    }

    /// Every handoff offer the session made, in order, whether it rode on the end or came from a later actual end.
    var handoffOffers: [LiveTypedHandoffOffer] {
        events.compactMap { event in
            switch event {
            case let .ended(_, offer): offer
            case let .typedHandoff(offer): offer
            default: nil
            }
        }
    }

    var lastOffer: LiveTypedHandoffOffer? { handoffOffers.last }

    var lastHandoff: VoiceTypedHandoff? { lastOffer?.handoff }

    /// The host confirms the last offer, as Chat does once the words are in the conversation's composer.
    func confirmLastHandoff() {
        if let offer = lastOffer { session.confirmTypedHandoff(offer.id) }
    }
}
