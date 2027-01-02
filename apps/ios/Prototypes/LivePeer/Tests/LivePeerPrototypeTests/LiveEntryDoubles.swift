import Foundation
import JarvisCore
import XCTest
@testable import LivePeerPrototype

// SIMULATED host for the /voice/live entry. Every frame below is built to the shapes live-entry.ts and
// live-entry-client.testkit.ts produce at b02dbd236, read from source; none is captured from a running server. The real
// host, over a real socket, is exercised by LiveEntryLoopbackTests when it is given one.

/// An injected socket. The test is the host: it pushes the frames the host would send and reads what the phone wrote.
final class FakeLiveSocket: WebSocketTransport, @unchecked Sendable {
    struct Dropped: Error {}

    private let lock = NSLock()
    private var url: URL?
    private var protocols: [String] = []
    private var frames: [String] = []
    private var codes: [UInt16] = []
    private var open = false
    private var failsSends = false
    private var holdsConnect = false
    private var connectWaiting: CheckedContinuation<Void, Never>?
    private var connectError: (any Error)?
    private let stream: AsyncThrowingStream<String, any Error>
    private let continuation: AsyncThrowingStream<String, any Error>.Continuation
    private let greeting: String?

    init(greeting: String? = HostFrames.entry(), holdsConnect: Bool = false, connectError: (any Error)? = nil) {
        let made = AsyncThrowingStream.makeStream(of: String.self)
        stream = made.stream
        continuation = made.continuation
        self.greeting = greeting
        self.holdsConnect = holdsConnect
        self.connectError = connectError
    }

    var connectedURL: URL? { lock.withLock { url } }
    var subprotocols: [String] { lock.withLock { protocols } }
    var sent: [String] { lock.withLock { frames } }
    var closeCodes: [UInt16] { lock.withLock { codes } }
    var isOpen: Bool { lock.withLock { open } }

    /// The `type` of every frame the phone wrote, in order.
    var sentTypes: [String] { sent.map { Self.object($0)["type"] as? String ?? "?" } }

    func sentObject(_ index: Int) -> [String: Any] { Self.object(sent[index]) }

    func connect(url: URL, subprotocols: [String]) async throws {
        let (error, waits) = lock.withLock { () -> ((any Error)?, Bool) in
            self.url = url
            protocols = subprotocols
            return (connectError, holdsConnect)
        }
        if waits { await withCheckedContinuation { cont in lock.withLock { connectWaiting = cont } } }
        if let error { throw error }
        lock.withLock { open = true }
        if let greeting { continuation.yield(greeting) }
    }

    func releaseConnect() {
        let cont = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            defer { connectWaiting = nil }
            return connectWaiting
        }
        cont?.resume()
    }

    var isConnecting: Bool { lock.withLock { connectWaiting != nil } }

    func send(text: String) async throws {
        try lock.withLock {
            guard open, !failsSends else { throw Dropped() }
            frames.append(text)
        }
    }

    func receive() async -> AsyncThrowingStream<String, any Error> { stream }

    func close(code: UInt16) async {
        lock.withLock {
            codes.append(code)
            open = false
        }
        continuation.finish()
    }

    // MARK: The host's side

    func push(_ frame: String) { continuation.yield(frame) }

    /// The connection dies with no close frame: the reader fails, and later writes fail.
    func drop() {
        lock.withLock { open = false }
        continuation.finish(throwing: Dropped())
    }

    /// The host closes with its service-restart reason, and nothing it sent just before arrived.
    func hostStops() {
        lock.withLock { open = false }
        continuation.finish(throwing: LiveHostStopping())
    }

    /// Writes fail while the reader stays quiet: the host got nothing, or got it and the answer is lost.
    func failWrites() { lock.withLock { failsSends = true } }

    private static func object(_ raw: String) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any] ?? [:]
    }
}

/// Yields, with an occasional real millisecond, until the condition holds. Bounded, and a miss fails the test by name.
@MainActor
func eventually(_ what: String, line: UInt = #line, _ condition: () -> Bool) async {
    for turn in 0..<4_000 {
        if condition() { return }
        if turn % 40 == 39 { try? await Task.sleep(for: .milliseconds(1)) } else { await Task.yield() }
    }
    XCTFail("timed out waiting for \(what)", line: line)
}

enum HostFrames {
    static let answer = #"v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"#
    /// What `answer` is once the JSON is decoded.
    static let answerSDP = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"

    /// `shares` is what the host advertises it will take on an offer; nil is a host from before that frame existed.
    /// `reserveVideo` is whether it also takes an offer that reserves video with nothing shared; nil leaves the key out.
    /// `homeBriefing` is the advertised `homeBriefingVersion`; nil leaves the key out, a host from before the handoff.
    /// `onlyIfIdle` says the host can start a call only if no other one runs; nil leaves the key out, an older host.
    static func entry(
        max: Int = 65_536, shares: [String]? = nil, reserveVideo: Bool? = nil, homeBriefing: Int? = nil,
        onlyIfIdle: Bool? = nil
    ) -> String {
        let advertised = shares.map { #","shares":[\#($0.map { "\"\($0)\"" }.joined(separator: ","))]"# } ?? ""
        let reserve = reserveVideo.map { #","reserveVideo":\#($0)"# } ?? ""
        let briefing = homeBriefing.map { #","homeBriefingVersion":\#($0)"# } ?? ""
        let idle = onlyIfIdle.map { #","onlyIfIdle":\#($0)"# } ?? ""
        return #"{"type":"jarvis.live.entry","experimental":true,"scope":"iphone","maxSdpChars":\#(max)\#(advertised)\#(reserve)\#(briefing)\#(idle)}"#
    }

    static func ready(session: String = "js-1", grant: String = "grant-1", epoch: Int = 1, video: Bool = false) -> String {
        #"{"type":"jarvis.live.ready","jarvisSessionId":"\#(session)","grantId":"\#(grant)","epoch":\#(epoch),"sdpAnswer":"\#(answer)","video":\#(video)}"#
    }

    static func refused(_ status: String, _ reason: String) -> String {
        #"{"type":"jarvis.live.refused","status":"\#(status)","reason":"\#(reason)"}"#
    }

    static func ended(_ reason: String, session: String? = "js-1", grant: String? = "grant-1") -> String {
        let ids = (session.map { #","jarvisSessionId":"\#($0)""# } ?? "") + (grant.map { #","grantId":"\#($0)""# } ?? "")
        return #"{"type":"jarvis.live.ended","reason":"\#(reason)"\#(ids)}"#
    }

    static func broker(_ type: String, _ fields: String = "", session: String = "js-1", grant: String = "grant-1", epoch: Int = 1) -> String {
        #"{"type":"jarvis.live.\#(type)","jarvisSessionId":"\#(session)","grantId":"\#(grant)","epoch":\#(epoch)\#(fields.isEmpty ? "" : "," + fields)}"#
    }

    static func typedReady(maxChars: Int = 4_000, interruptResponse: Bool = false, acceptsMicrophoneSuspended: Bool? = nil) -> String {
        let capability = acceptsMicrophoneSuspended.map { #","acceptsMicrophoneSuspended":\#($0)"# } ?? ""
        return #"{"type":"jarvis.voice.input_text.ready","maxChars":\#(maxChars),"interruptResponse":\#(interruptResponse)\#(capability)}"#
    }

    static func receipt(_ clientMessageID: String, _ messageID: String = "m1") -> String {
        #"{"type":"jarvis.voice.input_text.receipt","clientMessageId":"\#(clientMessageID)","status":"accepted","messageId":"\#(messageID)"}"#
    }
}

/// A Live call composed over injected sockets: a fake host per socket, a fake media per call, a fake token.
@MainActor
final class EntryRig {
    /// Not a credential: a fixed string the tests look for, so a leak is findable.
    nonisolated static let token = "fake-owner-token.Zk3-9Q"
    static let base = URL(string: "https://jarvis.example.test")!

    private(set) var sockets: [FakeLiveSocket] = []
    private(set) var medias: [FakeMedia] = []
    private(set) var tokenReads = 0
    var events: [LivePeerEvent] = []
    var token: @Sendable () async throws -> String = { EntryRig.token }
    /// The next sockets come up in this state (greeting, connect hold, connect error), then the default again.
    var nextSockets: [() -> FakeLiveSocket] = []
    var holdsOffers = false
    var holdsApply = false
    var failsApply = false
    /// Whether the host's entry says it can check that no other call runs. False is an older host.
    var checksIdle = false
    /// While set, the entry's wait for the host to answer a hangup does not end by itself: the window in which the host
    /// has not answered yet, until `releaseHangupWait()` stands in for the wait running out.
    var holdsHangupWait = false
    private var hangupWaiting: [CheckedContinuation<Void, Never>] = []
    let answerDeadline = ManualDeadline()
    let audioDeadline = ManualDeadline()
    private(set) var call: LiveEntryCall!

    var session: LivePeerSession { call.session }
    var media: FakeMedia { medias[medias.count - 1] }

    private func waitForHangup() async {
        guard holdsHangupWait else { return }
        await withCheckedContinuation { hangupWaiting.append($0) }
    }

    func releaseHangupWait() {
        let waiting = hangupWaiting
        hangupWaiting = []
        waiting.forEach { $0.resume() }
    }

    /// `recovery` stands for what the app keeps on the phone: a second rig on the same one is the app opened again.
    init(owner: String = "owner-1", epoch: Int = 7, recovery: VoiceLiveRecovery? = nil) {
        call = LiveEntryCall(
            baseURL: Self.base,
            token: { [unowned self] in
                let provide = await MainActor.run { () -> @Sendable () async throws -> String in
                    tokenReads += 1
                    return token
                }
                return try await provide()
            },
            transport: { [unowned self] in
                let made = nextSockets.isEmpty
                    ? FakeLiveSocket(greeting: HostFrames.entry(onlyIfIdle: checksIdle ? true : nil))
                    : nextSockets.removeFirst()()
                sockets.append(made)
                return made
            },
            makeMedia: { [unowned self] in
                let made = FakeMedia()
                made.holdsOffer = holdsOffers
                made.holdsApply = holdsApply
                if failsApply { made.applyError = FakeMedia.Failure.rejected }
                medias.append(made)
                return made
            },
            typedOwner: owner,
            typedOwnerEpoch: epoch,
            recovery: recovery,
            hangupWait: { [unowned self] in await self.waitForHangup() },
            answerDeadline: { [answerDeadline] in await answerDeadline.wait() },
            audioDeadline: { [audioDeadline] in await audioDeadline.wait() },
            onEvent: { [unowned self] in events.append($0) })
    }

    @discardableResult
    func start(
        offerVideo: Bool = false, declaring share: LiveShareSource? = nil, reserving: Bool = false,
        homeBriefing: JarvisHomeBriefingRef? = nil
    ) -> Task<Void, Never> {
        call.start(offerVideo: offerVideo, declaring: share, reserving: reserving, homeBriefing: homeBriefing)
    }

    /// Waits until the call has opened its `n`th socket. The token is read off the main actor, so the socket is not there
    /// the moment `start` returns.
    @discardableResult
    func untilSocket(_ n: Int = 1, line: UInt = #line) async -> FakeLiveSocket {
        await until("socket \(n) to be opened", line: line) { self.sockets.count >= n }
        return sockets[n - 1]
    }

    /// Waits for the phone to have written `count` frames on that socket.
    func untilSent(_ count: Int, on socket: FakeLiveSocket, line: UInt = #line) async {
        await until("\(count) frames written", line: line) { socket.sent.count >= count }
    }

    func until(_ what: String, line: UInt = #line, _ condition: () -> Bool) async {
        await eventually(what, line: line, condition)
    }

    /// A call that is live on its first socket.
    static func live(video: Bool = false) async -> EntryRig {
        let rig = EntryRig()
        let task = rig.start(offerVideo: video)
        let socket = await rig.untilSocket(1)
        await rig.untilSent(1, on: socket)
        socket.push(HostFrames.ready(video: video))
        await task.value
        return rig
    }

    var phases: [LivePhase] { events.compactMap { if case let .phase(phase) = $0 { phase } else { nil } } }

    var ends: [(end: LiveEnd, offer: LiveTypedHandoffOffer?)] {
        events.compactMap { if case let .ended(end, offer) = $0 { (end, offer) } else { nil } }
    }

    var fellBackReasons: [LiveCode] { events.compactMap { if case let .fellBack(reason) = $0 { reason } else { nil } } }

    var typedSaved: [LivePeerEvent] { events.filter { if case .typedSaved = $0 { true } else { false } } }

    /// Dan types and presses Send on a call whose socket announced typing. Returns the message id the frame carries.
    func press(_ words: String, on socket: FakeLiveSocket) async throws -> String {
        let before = socket.sent.count
        if !session.typed.isAvailable {
            socket.push(HostFrames.typedReady())
            await until("typing announced") { self.session.typed.isAvailable }
        }
        session.setDraft(words)
        let id = try XCTUnwrap(session.sendTyped())
        await untilSent(before + 1, on: socket)
        return id
    }
}
