import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import JarvisCore
import XCTest
@testable import LivePeerPrototype

// THE REAL HOST OVER A REAL SOCKET, offline. Skipped unless LIVE_LOOPBACK_DIR names a directory a host driver is serving.
//
// What is real: the phone side is the prototype's own `LiveEntryCall` over the prototype's real URLSession adapter
// (`LiveURLSessionTransport`), a real WebSocket to 127.0.0.1, the real Voice subprotocols and a real owner-session token
// check, and JarvisCore at ce0d755fa (the shared matcher and exact lookup, `VoicePressCheck`). What the driver serves is the
// backend's own `/voice/live` at f60472857 (the authenticated Live entry that
// includes the local Live broker d7609e19f, 7ad4ddd9c and b02dbd236): the real Fastify app, the real Voice
// authentication, the real Live broker and entry, with a fake Foundry on loopback (it answers the offer and closes a
// session when asked) and a fake conversation store. The tokens are the host test harness's own fixed fakes: one login,
// and a later login of another owner. That host predates the typed `failed` outcome and the `ambiguous` notice (the broker
// contract 7ff62c2f3), so those are proven by simulated frames only, never here.
//
// What is simulated: the media (`FakeMedia`: no WebRTC, no audio, no network path), the provider (the fake Foundry), the
// store, and the clock. So a ready here proves the entry protocol and its authorization, and nothing about sound, ICE or
// a model. Each test starts a fresh host with `reset`.
//
// The driver is a throwaway outside this repository. It takes numbered command files (`NNNNN.cmd`, one JSON object with an
// `op`) and answers each with `NNNNN.ack`.

private struct HostError: Error, CustomStringConvertible { let description: String }

private struct HostReset: Decodable { let url: String; let token: String; let laterToken: String }

private struct HostSnapshot: Decodable {
    struct Message: Decodable {
        let id: String
        let sessionId: String
        let role: String
        let text: String
        let sourceItemId: String?
        let submissionId: String?
        let kind: String?
        /// The host's own record that the words were stored and never handed to the model (the History field is
        /// `submissionDispatch: "undispatched"`).
        let undispatched: Bool?
    }

    struct Grant: Decodable { let jarvisSessionId: String; let grantId: String }

    let conversationsCreated: Int
    let conversationsEnded: Int
    let messages: [Message]
    let foundryCreates: Int
    let foundryOfferSdps: [String]
    let foundrySessions: [String]
    let foundryCloses: [Int]
    let grants: [Grant]
    let workTurnsStarted: Int
    let tokenInLogs: Bool
}

private enum LoopbackHost {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var counter = 0

    static var directory: URL? {
        ProcessInfo.processInfo.environment["LIVE_LOOPBACK_DIR"].flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0, isDirectory: true) }
    }

    private static func nextName() -> String { lock.withLock { counter += 1; return String(format: "%05d", counter) } }

    @discardableResult
    static func send(_ op: String, timeout: Double = 150) async throws -> Data {
        guard let directory else { throw HostError(description: "LIVE_LOOPBACK_DIR is not set") }
        let name = nextName()
        let tmp = directory.appendingPathComponent("\(name).cmd.tmp")
        try Data(#"{"op":"\#(op)"}"#.utf8).write(to: tmp)
        try FileManager.default.moveItem(at: tmp, to: directory.appendingPathComponent("\(name).cmd"))
        let ack = directory.appendingPathComponent("\(name).ack")
        let deadline = ContinuousClock.now + .seconds(timeout)
        while ContinuousClock.now < deadline {
            if let data = try? Data(contentsOf: ack) {
                if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let message = object["error"] {
                    throw HostError(description: "\(op): \(message)")
                }
                return data
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        throw HostError(description: "the host driver did not answer \(op) within \(Int(timeout)) s")
    }

    static func snapshot() async throws -> HostSnapshot {
        try JSONDecoder().decode(HostSnapshot.self, from: try await send("snapshot"))
    }

    /// Tells the driver to stop. Synchronous, so it can run from the class tear-down.
    static func quit() {
        guard let directory else { return }
        let name = nextName()
        let tmp = directory.appendingPathComponent("\(name).cmd.tmp")
        try? Data(#"{"op":"quit"}"#.utf8).write(to: tmp)
        try? FileManager.default.moveItem(at: tmp, to: directory.appendingPathComponent("\(name).cmd"))
    }
}

/// The real adapter on a session of its own, so a test can kill the connection the way a network does: no close frame and
/// no End.
private final class LoopbackTransport: WebSocketTransport, @unchecked Sendable {
    private let urlSession = URLSession(configuration: .ephemeral)
    private let real: LiveURLSessionTransport

    init() { real = LiveURLSessionTransport(session: urlSession) }

    func connect(url: URL, subprotocols: [String]) async throws { try await real.connect(url: url, subprotocols: subprotocols) }
    func send(text: String) async throws { try await real.send(text: text) }
    func receive() async -> AsyncThrowingStream<String, any Error> { await real.receive() }
    func close(code: UInt16) async { await real.close(code: code) }

    func dropWithoutEnd() { urlSession.invalidateAndCancel() }
}

@MainActor
private final class LoopbackRig {
    private(set) var transports: [LoopbackTransport] = []
    private(set) var medias: [FakeMedia] = []
    var events: [LivePeerEvent] = []
    private(set) var call: LiveEntryCall!

    var session: LivePeerSession { call.session }
    var media: FakeMedia { medias[medias.count - 1] }
    var ends: [LiveEnd] { events.compactMap { if case let .ended(end, _) = $0 { end } else { nil } } }

    init(baseURL: URL, token: String, owner: String = "owner-1", epoch: Int = 7) {
        call = LiveEntryCall(
            baseURL: baseURL,
            token: { token },
            transport: { [unowned self] in
                let made = LoopbackTransport()
                transports.append(made)
                return made
            },
            makeMedia: { [unowned self] in
                let made = FakeMedia()
                medias.append(made)
                return made
            },
            typedOwner: owner,
            typedOwnerEpoch: epoch,
            onEvent: { [unowned self] in events.append($0) })
    }

    @discardableResult
    func start() -> Task<Void, Never> { call.start() }

    /// A real socket has real latency, so this waits on the clock, not on yields.
    func within(_ what: String, seconds: Double = 30, line: UInt = #line, _ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(seconds)
        while ContinuousClock.now < deadline {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("timed out waiting for \(what)", line: line)
    }

    /// Polls the host until the condition holds on what it reports.
    func untilHost(_ what: String, seconds: Double = 30, line: UInt = #line, _ condition: (HostSnapshot) -> Bool) async throws -> HostSnapshot {
        let deadline = ContinuousClock.now + .seconds(seconds)
        var last = try await LoopbackHost.snapshot()
        while !condition(last), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
            last = try await LoopbackHost.snapshot()
        }
        if !condition(last) { XCTFail("timed out waiting for the host: \(what)", line: line) }
        return last
    }

    func dropAll() { for transport in transports { transport.dropWithoutEnd() } }
}

@MainActor
final class LiveEntryLoopbackTests: XCTestCase {
    private var url = URL(string: "http://127.0.0.1:1")!
    private var token = ""
    private var laterToken = ""

    override func setUp() async throws {
        try XCTSkipUnless(LoopbackHost.directory != nil, "No host driver: set LIVE_LOOPBACK_DIR to run against the real host over a real socket")
        let reset = try JSONDecoder().decode(HostReset.self, from: try await LoopbackHost.send("reset"))
        url = try XCTUnwrap(URL(string: reset.url))
        token = reset.token
        laterToken = reset.laterToken
    }

    nonisolated override class func tearDown() { LoopbackHost.quit() }

    private func rig() -> LoopbackRig { LoopbackRig(baseURL: url, token: token) }

    /// A call that is live on a real socket and has been told typing is available.
    private func live(_ rig: LoopbackRig) async throws -> HostSnapshot.Grant {
        let task = rig.start()
        await rig.within("the host to answer the offer") { rig.session.phase == .live }
        await task.value
        guard rig.session.phase == .live else { throw HostError(description: "the call never went live: \(rig.events)") }
        await rig.within("typing to be announced") { rig.session.typed.isAvailable }
        return try await rig.untilHost("one grant") { $0.grants.count == 1 }.grants[0]
    }

    // MARK: Tests

    func testEntryOfferReadyTypedControlAndEndAgainstTheRealHost() async throws {
        let rig = rig()
        let grant = try await live(rig)

        XCTAssertEqual(rig.session.binding?.sessionId, grant.jarvisSessionId, "the phone binds to the conversation the host made")
        XCTAssertEqual(rig.transports.count, 1)
        XCTAssertEqual(rig.media.appliedAnswers.count, 1, "the host's answer reached the media")
        var host = try await LoopbackHost.snapshot()
        XCTAssertEqual(host.conversationsCreated, 1)
        XCTAssertEqual(host.foundryCreates, 1)
        XCTAssertEqual(host.foundryOfferSdps, rig.media.offers, "the phone's own offer is what the provider was asked to answer")

        // Typed input: stored once, under the press id, in the call's own conversation.
        rig.session.setDraft("no flights before 9")
        let id = try XCTUnwrap(rig.session.sendTyped())
        await rig.within("the host's receipt") { rig.session.typedHolds.isEmpty }
        host = try await LoopbackHost.snapshot()
        let stored = try XCTUnwrap(host.messages.first { $0.submissionId == id })
        XCTAssertEqual(host.messages.count, 1)
        XCTAssertEqual(stored.sessionId, grant.jarvisSessionId)
        XCTAssertEqual(stored.role, "dan")
        XCTAssertEqual(stored.text, "no flights before 9")
        // The host at f60472857 sets no `sourceItemId` on the press row (an earlier host wrote `live-typed-<id>`); the
        // press's identity is its `submissionId` and kind below.
        XCTAssertEqual(rig.events.filter { if case .typedSaved = $0 { true } else { false } }.count, 1)
        XCTAssertFalse(rig.events.contains { if case .typedReachedLive = $0 { true } else { false } }, "a receipt is storage, never Live hearing it")
        XCTAssertEqual(rig.session.draft, "")

        // The row the host actually stored, read by the shared matcher. The host persists a typed Live press through
        // `saveVoicePress`, as kind 'voice', which is the kind the matcher reads (c74e7717c stored 'turn' and left the press
        // unmatched).
        let page = try historyPage(from: stored, kind: stored.kind)
        let press = VoiceHeldPress(clientMessageID: id, scope: VoiceHeldPress.Scope(epoch: 1, sessionID: grant.jarvisSessionId))
        XCTAssertEqual(stored.kind, "voice")
        XCTAssertEqual(press.receipt(in: page, epoch: 1)?.messageID, stored.id)
        XCTAssertNil(press.receipt(in: try historyPage(from: stored, kind: "turn"), epoch: 1), "the matcher stays strict about the kind")

        // A control reaches the real broker with the grant, session and epoch the host gave, and is answered.
        rig.session.cutSpeech()
        await rig.within("the broker's answer to the stop") {
            rig.events.contains { if case .stopResult = $0 { true } else { false } }
        }
        let result = rig.events.compactMap { event -> LiveControlResult? in if case let .stopResult(_, result) = event { result } else { nil } }
        XCTAssertFalse(result.contains(.rejected(.staleGrant)), "\(result)")

        let mediasBefore = rig.medias.count
        rig.call.hangUp()
        await rig.within("the call to end") { rig.session.phase == .ended }
        host = try await rig.untilHost("the host to close the session and the conversation") { $0.foundryCloses == [1] && $0.conversationsEnded == 1 }
        XCTAssertEqual(rig.ends.map(\.reason), [.hangup])
        XCTAssertEqual(rig.transports.count, 1, "End opens nothing")
        XCTAssertEqual(rig.medias.count, mediasBefore)
        XCTAssertEqual(host.workTurnsStarted, 1, "the one typed press ran one work turn")

        // No secret anywhere: not in the host's logs, not in what the phone reports.
        XCTAssertFalse(host.tokenInLogs, "the host never logged the token")
        XCTAssertFalse(String(describing: rig.events).contains(token))
        XCTAssertFalse(url.absoluteString.contains(token))
    }

    func testEndBeforeReadyWhileTheConversationIsBeingCreatedStopsItAndSendsNothingToTheProvider() async throws {
        let rig = rig()
        try await LoopbackHost.send("hold-conversation")
        let task = rig.start()
        _ = try await rig.untilHost("the conversation request") { $0.conversationsCreated == 1 }

        rig.call.hangUp()
        await rig.within("the call to end") { rig.session.phase == .ended }
        await task.value
        try await LoopbackHost.send("release-conversation")
        let host = try await rig.untilHost("the conversation to end") { $0.conversationsEnded == 1 }

        XCTAssertEqual(host.foundryCreates, 0, "nothing reached the provider")
        XCTAssertTrue(host.grants.isEmpty)
        XCTAssertTrue(rig.media.appliedAnswers.isEmpty, "no ready, so no answer was applied")
        XCTAssertFalse(rig.media.microphoneCalls.contains(true), "capture was never enabled")
        XCTAssertEqual(rig.ends.map(\.reason), [.hangup])
        XCTAssertEqual(rig.transports.count, 1)
    }

    func testEndBeforeReadyWhileTheProviderSessionIsBeingCreatedClosesTheLateSessionOnce() async throws {
        let rig = rig()
        try await LoopbackHost.send("hold-create")
        let task = rig.start()
        _ = try await rig.untilHost("the grant to be minted") { $0.grants.count == 1 }

        rig.call.hangUp()
        await rig.within("the call to end") { rig.session.phase == .ended }
        await task.value
        try await LoopbackHost.send("release-create")
        let host = try await rig.untilHost("the late session to be closed once") { $0.foundrySessions.count == 1 && $0.foundryCloses == [1] && $0.conversationsEnded == 1 }

        XCTAssertTrue(rig.media.appliedAnswers.isEmpty, "the phone never got ready")
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))
        XCTAssertEqual(host.foundryCreates, 1)
        XCTAssertEqual(rig.transports.count, 1)
    }

    func testADroppedSocketIsKeptByTheHostAndOnlyDansOwnStartReturnsToThatConversation() async throws {
        let rig = rig()
        let first = try await live(rig)
        let firstMedia = rig.media
        rig.session.setDraft("Book a table for two.")
        let firstPress = try XCTUnwrap(rig.session.sendTyped())
        _ = try await rig.untilHost("the first press to be stored") { $0.messages.count == 1 }
        await rig.within("its receipt") { rig.session.typedHolds.isEmpty }
        rig.session.setMuted(true)

        rig.dropAll()
        await rig.within("the call to be lost") { rig.session.phase == .ended }
        _ = try await rig.untilHost("the host to close the call that lost its socket") { $0.foundryCloses == [1] }
        try await Task.sleep(for: .milliseconds(300))
        let host = try await LoopbackHost.snapshot()
        XCTAssertEqual(host.grants.count, 1)
        XCTAssertEqual(host.conversationsEnded, 0, "the conversation outlives the call: the host keeps it for Dan to return to")
        XCTAssertEqual(rig.ends.map(\.reason), [.transportLost])
        XCTAssertEqual(rig.ends.last?.reconnectable, true)
        XCTAssertEqual(rig.session.resumableConversationID, first.jarvisSessionId)

        let microphone = firstMedia.microphoneCalls
        XCTAssertEqual(rig.transports.count, 1, "nothing reopened on its own")
        XCTAssertEqual(rig.medias.count, 1, "no peer was made without Dan's own start")
        XCTAssertEqual(firstMedia.microphoneCalls, microphone, "and nothing captured")

        let task = rig.start()
        await rig.within("the deliberate retry to be live") { rig.session.phase == .live && rig.transports.count == 2 }
        await task.value
        let second = try await rig.untilHost("a second grant") { $0.grants.count == 2 }
        XCTAssertEqual(second.grants[1].jarvisSessionId, first.jarvisSessionId, "the same conversation")
        XCTAssertNotEqual(second.grants[1].grantId, first.grantId, "with a grant of its own")
        XCTAssertEqual(second.conversationsCreated, 1)
        XCTAssertEqual(second.conversationsEnded, 0)
        XCTAssertEqual(rig.medias.count, 2)
        XCTAssertTrue(rig.session.isMuted)
        XCTAssertFalse(rig.media.microphoneCalls.contains(true))

        await rig.within("typing to be announced again") { rig.session.typed.isAvailable }
        rig.session.setDraft("Make it three.")
        let secondPress = try XCTUnwrap(rig.session.sendTyped())
        XCTAssertNotEqual(secondPress, firstPress)
        // Dan's own rows are counted: the host may add a note that the cut-off first press is unconfirmed, and that is no request.
        let dans: (HostSnapshot) -> [HostSnapshot.Message] = { $0.messages.filter { $0.role == "dan" } }
        func assertHistory(_ host: HostSnapshot, line: UInt = #line) {
            let presses = dans(host)
            XCTAssertEqual(presses.map(\.sessionId), [first.jarvisSessionId, first.jarvisSessionId], line: line)
            XCTAssertEqual(presses.map(\.text), ["Book a table for two.", "Make it three."], "nothing sent twice", line: line)
            XCTAssertEqual(presses.map(\.submissionId), [firstPress, secondPress], "each under its own press id, in order", line: line)
            XCTAssertEqual(presses.map(\.kind), ["voice", "voice"], line: line)
            XCTAssertEqual(Set(host.messages.map(\.id)).count, host.messages.count, line: line)
            XCTAssertEqual(Set(host.messages.map(\.sessionId)), [first.jarvisSessionId], "one conversation", line: line)
            let notes = host.messages.filter { $0.role != "dan" }
            XCTAssertLessThanOrEqual(notes.count, 1, "\(notes)", line: line)
            for note in notes {
                XCTAssertEqual(note.role, "jarvis", line: line)
                XCTAssertNil(note.submissionId, "not another request", line: line)
                XCTAssertNil(note.kind, line: line)
                XCTAssertEqual(note.sourceItemId, "typed-answer:\(presses.first?.id ?? "-")", "the unfinished first press's reply", line: line)
                XCTAssertEqual(
                    note.text,
                    "The connection dropped before I could confirm how this ended. If it was something to change or send, check it before asking again.",
                    "it claims no result", line: line)
            }
        }
        let followed = try await rig.untilHost("the follow-up to be stored") { dans($0).count == 2 }
        assertHistory(followed)

        // End it, so the host is not left holding a live call when it is reset for the next test.
        rig.call.hangUp()
        await rig.within("the retry to end") { rig.session.phase == .ended }
        let ended = try await rig.untilHost("the conversation to be ended") { $0.conversationsEnded == 1 }
        assertHistory(ended)
        XCTAssertEqual(ended.grants.map(\.jarvisSessionId), [first.jarvisSessionId, first.jarvisSessionId], "two grants, one session")
        XCTAssertEqual(ended.conversationsCreated, 1)
        XCTAssertEqual(ended.foundryCreates, 2)
        XCTAssertEqual(ended.workTurnsStarted, 2, "each press ran once")
    }

    func testAReturnToAConversationTheHostNoLongerHoldsStartsNothingAndOffersTheWordsToItsChat() async throws {
        let rig = rig()
        let first = try await live(rig)
        rig.session.setDraft("keep these words")
        rig.dropAll()
        await rig.within("the call to be lost") { rig.session.phase == .ended }
        _ = try await rig.untilHost("the host to close the call") { $0.foundryCloses == [1] }
        // Another device of the same owner starts a call, which ends the conversation the host was keeping.
        _ = try await LoopbackHost.send("replace")
        _ = try await rig.untilHost("the kept conversation to end") { $0.conversationsEnded == 1 }

        let task = rig.start()
        await rig.within("the return to be refused") { rig.ends.count == 2 }
        await task.value
        XCTAssertEqual(rig.ends.last?.reason, .conversationUnavailable)
        XCTAssertEqual(rig.ends.last?.reconnectable, false)
        XCTAssertNil(rig.session.resumableConversationID)
        let offered = rig.events.compactMap { event -> LiveTypedHandoffOffer? in
            if case let .ended(_, offer) = event { offer } else { nil }
        }
        XCTAssertEqual(offered.map(\.conversationID), [first.jarvisSessionId])
        XCTAssertEqual(offered.first?.handoff.text, "keep these words")
        let host = try await LoopbackHost.snapshot()
        XCTAssertEqual(host.conversationsCreated, 2, "only the other device's call")
        XCTAssertEqual(host.foundryCreates, 2, "nothing was created for the refused return")
    }

    func testAnotherDevicesEntryRevokesThisCallAndNothingRestartsIt() async throws {
        let rig = rig()
        let first = try await live(rig)

        let replacement = try JSONDecoder().decode(HostSnapshot.Grant.self, from: try await LoopbackHost.send("replace"))
        XCTAssertNotEqual(replacement.grantId, first.grantId)
        await rig.within("this call to be told it was replaced") { rig.session.phase == .ended }
        let host = try await rig.untilHost("the first session to be closed once") { $0.foundryCloses.first == 1 && $0.conversationsEnded == 1 }

        // The host sends `ended replaced` and closes at once. swift-corelibs-foundation (the Windows URLSession) drops a
        // text frame that arrives together with the close, so here the phone sees either the host's reason or a lost
        // socket; measured 17 of 20 frames dropped in a bare loopback probe. Darwin's URLSession is expected to deliver the
        // frame first (not proven here). That the frame reads as the host's own end (not resumable) is proven by the
        // injected-socket suite.
        let end = try XCTUnwrap(rig.ends.last, "\(rig.events)")
        XCTAssertEqual(rig.ends.count, 1)
        XCTAssertTrue(end.reason == "replaced" || end.reason == .transportLost, "\(end)")
        if end.reason == "replaced" { XCTAssertFalse(end.reconnectable, "a replaced call is not resumable") }
        XCTAssertEqual(host.foundryCreates, 2)
        XCTAssertEqual(host.foundryCloses.dropFirst().reduce(0, +), 0, "the second device's session is untouched")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(rig.transports.count, 1, "nothing reopened on its own")
        XCTAssertEqual(rig.medias.count, 1)
        XCTAssertFalse(host.tokenInLogs)
    }

    func testAPressInFlightWhenTheSocketIsLostIsStoredOnceInItsOwnConversationAndNeitherAnotherLoginNorAnotherCallClaimsOrRepeatsIt() async throws {
        let rig = rig()
        let origin = try XCTUnwrap(VoiceHeldPress.LaunchOrigin(epoch: 7, chatSessionID: "5"))
        rig.session.stageLaunchOrigin(origin)
        let first = try await live(rig)

        // The press reaches the host's store and waits there, so the socket is lost with the press in flight.
        try await LoopbackHost.send("gate-press")
        rig.session.setDraft("Move my three o clock.")
        let id = try XCTUnwrap(rig.session.sendTyped())
        try await LoopbackHost.send("wait-press")
        rig.dropAll()
        await rig.within("the call to be lost") { rig.session.phase == .ended }
        var host = try await rig.untilHost("the host to close the call") { $0.foundryCloses == [1] }
        XCTAssertEqual(host.conversationsEnded, 0, "the conversation outlives the call")
        XCTAssertTrue(host.messages.isEmpty, "the store has not committed the press yet")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "no receipt came: the press is unresolved")
        XCTAssertFalse(rig.events.contains { if case .typedHandoff = $0 { true } else { false } }, "a resumable end hands nothing over")

        // Dan leaves Voice. The actual end offers the press once, to the conversation it was made in, under its own id,
        // in the session the shell signed in with.
        rig.call.abandonResumption()
        let offers = rig.events.compactMap { event -> LiveTypedHandoffOffer? in
            if case let .typedHandoff(offer) = event { offer } else { nil }
        }
        let offer = try XCTUnwrap(offers.first, "\(rig.events)")
        XCTAssertEqual(offers.count, 1)
        XCTAssertEqual(offer.conversationID, first.jarvisSessionId)
        XCTAssertEqual(offer.holds.map(\.clientMessageID), [id])
        XCTAssertEqual(offer.handoff.presses.count, 1)
        let press = try XCTUnwrap(offer.handoff.presses.first)
        XCTAssertEqual(press.held?.clientMessageID, id)
        XCTAssertEqual(press.held?.scope, VoiceHeldPress.Scope(epoch: 7, sessionID: first.jarvisSessionId))
        XCTAssertEqual(press.held?.launchOrigin, origin, "the Chat the call started from rides with the press")
        rig.call.abandonResumption()
        XCTAssertEqual(rig.events.filter { if case .typedHandoff = $0 { true } else { false } }.count, 1, "offered once")

        // The store commits after the call has gone. One row, in the first conversation, under the press id.
        try await LoopbackHost.send("release-press")
        host = try await rig.untilHost("the press to be stored") { $0.messages.count == 1 }
        host = try await rig.untilHost("the host's record of the press", seconds: 10) { $0.messages.first?.undispatched == true }
        try await Task.sleep(for: .milliseconds(300))
        host = try await LoopbackHost.snapshot()
        let stored = try XCTUnwrap(host.messages.first)
        XCTAssertEqual(host.messages.count, 1, "stored once")
        XCTAssertEqual(stored.submissionId, id)
        XCTAssertEqual(stored.sessionId, first.jarvisSessionId, "in the conversation it was pressed in")
        XCTAssertEqual(stored.kind, "voice")
        XCTAssertEqual(stored.text, "Move my three o clock.")
        XCTAssertEqual(stored.undispatched, true, "stored after the call ended, so the host never handed it to the model")
        XCTAssertEqual(host.workTurnsStarted, 0, "nothing ran, and nothing was sent again")
        XCTAssertEqual(host.conversationsEnded, 0)
        XCTAssertEqual(rig.transports.count, 1, "the phone opened nothing and resent nothing")

        // Reading History proves the press is stored and never that it ran: the host's own record keeps it uncertain, and
        // a changed account or session settles nothing either.
        let page = try historyPage(from: stored, kind: stored.kind, dispatch: "undispatched")
        let plain = try historyPage(from: stored, kind: stored.kind)
        XCTAssertEqual(rig.session.reconcileTyped(history: page, owner: "owner-1", epoch: 7), 0)
        XCTAssertEqual(rig.session.reconcileTyped(history: plain, owner: "owner-1", epoch: 8), 0, "another signed-in session")
        XCTAssertEqual(rig.session.reconcileTyped(history: plain, owner: "owner-2", epoch: 7), 0, "another owner")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id])

        // The exact lookup, by press id, in the conversation the host made. The host serves no `/conversation/submissions`, so
        // the answer is built from the row it really stored; the conversation id, the press id and the matcher are real.
        let record = StoredSubmission(
            submissionID: try XCTUnwrap(ChatSubmissionID(id)), kind: .voice, channel: .voice, sessionID: stored.sessionId,
            messageID: stored.id, sourceTurnID: stored.id, answerMessageID: nil, dispatch: .undispatched)
        let outcomes = await rig.session.reconcileTyped(
            checking: { $0.submissionID.rawValue == id ? .stored(record) : .unknown(.notFound) },
            readPage: { _, _ in nil }, readMessage: { _, _ in nil })
        XCTAssertEqual(outcomes[id], .neverHandedToModel(record.voiceReceipt), "stored, and the host says it never reached the model")
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "so it stays held for the owner's Retry, and nothing resends")
        XCTAssertEqual(rig.transports.count, 1)

        // Another login's own new call on the same host: its own conversation, none of this press, no handoff, and it ends
        // the conversation the host was keeping.
        let later = LoopbackRig(baseURL: url, token: laterToken, owner: "owner-2", epoch: 8)
        let task = later.start()
        await later.within("the other login's call to be live") { later.session.phase == .live }
        await task.value
        await later.within("typing to be announced") { later.session.typed.isAvailable }
        host = try await later.untilHost("the new call, and the kept conversation ended") { $0.grants.count == 2 && $0.conversationsEnded == 1 }
        XCTAssertNotEqual(host.grants[1].jarvisSessionId, first.jarvisSessionId)
        XCTAssertEqual(later.session.binding?.sessionId, host.grants[1].jarvisSessionId)
        XCTAssertTrue(later.session.typedHolds.isEmpty, "the first login's press never leaks into the other's call")
        XCTAssertEqual(later.session.reconcileTyped(history: plain, owner: "owner-2", epoch: 8), 0)
        XCTAssertFalse(later.events.contains { if case .typedHandoff = $0 { true } else { false } })
        XCTAssertEqual(rig.session.typedHolds.map(\.clientMessageID), [id], "and the other call took nothing from it")

        // Chat of the original conversation takes the offer, and the press leaves the session with it.
        rig.session.confirmTypedHandoff(offer.id)
        XCTAssertTrue(rig.session.typedHolds.isEmpty)

        later.call.hangUp()
        await later.within("the other call to end") { later.session.phase == .ended }
        host = try await later.untilHost("both conversations to be ended") { $0.conversationsEnded == 2 }
        XCTAssertEqual(host.messages.count, 1, "still exactly one press")
        XCTAssertEqual(host.workTurnsStarted, 0)
        XCTAssertFalse(host.tokenInLogs)
        XCTAssertFalse(String(describing: rig.events).contains(token))
        XCTAssertFalse(String(describing: later.events).contains(laterToken))
    }

    // MARK: History

    private func historyPage(from message: HostSnapshot.Message, kind: String?, dispatch: String? = nil) throws -> ChatHistoryPage {
        var row: [String: Any] = [
            "id": message.id, "sessionId": message.sessionId, "channel": "voice", "language": "en", "role": message.role,
            "text": message.text, "at": "2026-11-22T12:00:00Z", "interrupted": false, "toolCalls": [], "attachments": [],
            "sourceTurnId": message.id,
        ]
        if let submissionId = message.submissionId { row["submissionId"] = submissionId }
        if let kind { row["submissionKind"] = kind }
        if let dispatch { row["submissionDispatch"] = dispatch }
        return try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: ["messages": [row]]))
    }
}
