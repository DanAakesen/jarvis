import Foundation
import JarvisCore

// The authenticated client of `/voice/live`: one socket, one call. It is the `LiveBroker` (the offer, the answer and the
// closed controls) and the `LiveTypedChannel` (Dan's typed text) of one `LivePeerSession`, over the same socket, the way
// the host serves it (live-entry.ts and live-entry-client.testkit.ts at b02dbd236).
//
// What it is not. It never decides anything about a call: a frame is decoded, checked against the grant the last `ready`
// named, and handed on; the session, its holds and the shared matcher decide. It never retries: a lost socket, a
// refusal and a late reply are each reported once, and only Dan's own `start()` opens another. It never opens a socket
// or reads the token before an offer is asked for, so nothing captures or dials on a reconnect Dan did not start. It
// never logs, and the token only exists as a local between the provider and the opening request's subprotocol.
//
// One socket is one conversation at the host. A first offer mints the conversation and its grant; a later offer on the
// SAME open socket is a reconnect (same grant, new epoch); a socket that closed is gone for good, because the host ends
// the call when its socket closes (no reconnect grace, L2), so the next call opens a new socket and gets a NEW
// conversation. The session already offers the old conversation's unsent words and uncertain presses to its own Chat
// when a different conversation answers.

/// What the client tells its owner, after a call was answered. Everything before that is the answer to `connect`.
public enum LiveEntryEvent: Equatable, Sendable {
    /// A broker frame of the current grant. The session still checks its session, grant and epoch.
    case broker(LiveServerFrame)
    /// A typed frame, stamped with the call the last `ready` named: the wire carries no binding.
    case typed(VoiceServerMessage, LiveEntryStamp)
    /// The host stopped the call (`jarvis.live.ended`) and is closing the socket.
    case ended(LiveCode, LiveEntryStamp)
    /// The socket went away with no word from the host. The host ends the call when its socket closes.
    case closed(LiveEntryStamp)
}

/// The photo named to the host got no answer to read. `notSent`: nothing left the phone. `unanswered`: it may have been
/// stored. Either way the same ids can be sent again and are never stored twice.
public enum LiveAttachmentSendError: Error, Equatable, Sendable { case notSent, unanswered }

/// The call a `ready` named. Typed frames and the host's own end are made for it and nothing else.
public struct LiveEntryStamp: Equatable, Sendable {
    public let jarvisSessionId: String
    public let grantId: String
    public let epoch: Int
}

@MainActor
public final class LiveEntryClient: LiveBroker, LiveTypedChannel {
    /// Every socket is a new transport; a transport is never reused across calls.
    public typealias TransportFactory = @MainActor @Sendable () -> any WebSocketTransport
    /// The signed-in owner's session token, read once per socket. Not retained, not logged, never in the URL.
    public typealias TokenProvider = @Sendable () async throws -> String

    private enum Phase { case awaitingEntry, idle, offering, live, ending, closed }

    private struct Outbound: Sendable {
        let text: String
        let closesAfter: Bool
        let done: (@MainActor @Sendable (Error?) -> Void)?
    }

    @MainActor
    private final class Link {
        let transport: any WebSocketTransport
        var phase: Phase = .awaitingEntry
        var maxSdpChars = LiveEntryWire.maxOfferCharacters
        var shares: Set<LiveShareSource> = []
        /// The entry advertised `reserveVideo`: the host knows the key, so writing it cannot end the entry.
        var reservesVideo = false
        /// The entry advertised `homeBriefingVersion: 1`: the host takes `homeBriefingRef`. An older one ends the entry as
        /// invalid on the unknown key, so the ref is never written there.
        var acceptsHomeBriefing = false
        /// The entry advertised `photoVersion: 1`: the host knows the photo frame.
        var acceptsAttachments = false
        /// Photo frames waiting for their receipt, by client message id, with the photo each one named.
        var receiptWaiters: [String: CheckedContinuation<LiveAttachmentReceipt.Outcome, any Error>] = [:]
        var receiptPhotos: [String: String] = [:]
        var receiptTimers: [String: Task<Void, Never>] = [:]
        /// The offer in flight (or the one this call was answered for) carried `reserveVideo`.
        var sentReserve = false
        var stamp: LiveEntryStamp?
        var acceptsMicrophoneClaim = false
        var broken = false
        var transportClosed = false
        var outbound: AsyncStream<Outbound>.Continuation?
        var reader: Task<Void, Never>?
        var writer: Task<Void, Never>?
        // Set from the moment a hangup was written here until the host answered it (or could not): what the session holds
        // until then is released by `settleHangup`. The timer bounds the wait.
        var hangupSettled: (@MainActor () -> Void)?
        var hangupTimer: Task<Void, Never>?
        var hangupWaiters: [CheckedContinuation<Void, Never>] = []

        init(transport: any WebSocketTransport) { self.transport = transport }

        /// Idempotent. Runs what waited for the hangup first, then lets the socket go.
        func settleHangup() {
            guard let settled = hangupSettled else { return }
            hangupSettled = nil
            hangupTimer?.cancel()
            hangupTimer = nil
            let waiting = hangupWaiters
            hangupWaiters = []
            settled()
            waiting.forEach { $0.resume() }
        }

        /// Idempotent: the first of receipt, timeout, failed write and socket loss answers.
        func settleReceipt(_ id: String, _ result: Result<LiveAttachmentReceipt.Outcome, any Error>) {
            guard let waiter = receiptWaiters.removeValue(forKey: id) else { return }
            receiptPhotos[id] = nil
            receiptTimers.removeValue(forKey: id)?.cancel()
            waiter.resume(with: result)
        }

        /// An acceptance answers a send only when it names exactly its photo. Anything else leaves the send waiting, so
        /// it ends unanswered and History decides.
        func take(_ receipt: LiveAttachmentReceipt) {
            if case .accepted = receipt.outcome,
               receiptPhotos[receipt.clientMessageID] != receipt.attachmentID?.lowercased() {
                return
            }
            settleReceipt(receipt.clientMessageID, .success(receipt.outcome))
        }

        func failReceipts() {
            for id in Array(receiptWaiters.keys) { settleReceipt(id, .failure(LiveAttachmentSendError.unanswered)) }
        }

        /// Returns at once when no hangup waits on this link.
        func untilHangupSettled() async {
            guard hangupSettled != nil else { return }
            await withCheckedContinuation { hangupWaiters.append($0) }
        }
    }

    /// How long a hangup waits for the host to answer it before the peer is let go anyway.
    public typealias HangupWait = @MainActor @Sendable () async -> Void
    public static let defaultHangupWait: HangupWait = { try? await Task.sleep(for: .seconds(2)) }
    /// How long a photo frame waits for its receipt.
    public static let defaultReceiptWait: HangupWait = { try? await Task.sleep(for: .seconds(20)) }

    public var onEvent: (@MainActor (LiveEntryEvent) -> Void)?
    /// Frames of another grant, dropped. For tests and diagnostics; never the frames themselves.
    public private(set) var staleFrames = 0

    private let baseURL: URL
    private let makeTransport: TransportFactory
    private let token: TokenProvider
    private let hangupWait: HangupWait
    private let receiptWait: HangupWait
    private var link: Link?
    private var awaiter: CheckedContinuation<LiveConnectOutcome, Never>?
    private var pendingOffer: String?
    private var pendingShare: LiveShareSource?
    private var pendingReserve = false
    private var pendingHomeBriefing: JarvisHomeBriefingRef?
    private var opening: Int?
    private var connectSerial = 0

    public init(
        baseURL: URL, token: @escaping TokenProvider, transport: @escaping TransportFactory,
        hangupWait: @escaping HangupWait = LiveEntryClient.defaultHangupWait,
        receiptWait: @escaping HangupWait = LiveEntryClient.defaultReceiptWait
    ) {
        self.baseURL = baseURL
        self.token = token
        self.makeTransport = transport
        self.hangupWait = hangupWait
        self.receiptWait = receiptWait
    }

    /// Whether a socket is open. A call exists on it only after `ready`.
    public var isOpen: Bool {
        guard let link else { return false }
        return link.phase != .closed && link.phase != .ending
    }

    /// The live call's host takes a photo. Only then is the frame written: an older host ends the entry on the unknown type.
    public var acceptsAttachments: Bool {
        guard let link, link.phase == .live, awaiter == nil else { return false }
        return link.acceptsAttachments
    }

    /// Names one uploaded photo to the live call and returns the host's receipt. Nothing is sent for a conversation
    /// other than the call's.
    public func sendAttachment(
        clientMessageID: String, attachmentID: String, jarvisSessionID: String
    ) async throws -> LiveAttachmentReceipt.Outcome {
        guard acceptsAttachments, let link, link.stamp?.jarvisSessionId == jarvisSessionID,
              link.receiptWaiters[clientMessageID] == nil else {
            throw LiveAttachmentSendError.notSent
        }
        let text = try LiveEntryWire.photo(
            clientMessageID: clientMessageID, attachmentID: attachmentID, jarvisSessionID: jarvisSessionID)
        let wait = receiptWait
        return try await withCheckedThrowingContinuation { continuation in
            link.receiptWaiters[clientMessageID] = continuation
            link.receiptPhotos[clientMessageID] = attachmentID.lowercased()
            let item = Outbound(text: text, closesAfter: false, done: { [weak link] error in
                if error != nil { link?.settleReceipt(clientMessageID, .failure(LiveAttachmentSendError.notSent)) }
            })
            if case .terminated = link.outbound?.yield(item) ?? .terminated {
                link.settleReceipt(clientMessageID, .failure(LiveAttachmentSendError.notSent))
                return
            }
            link.receiptTimers[clientMessageID] = Task { @MainActor [weak link] in
                await wait()
                guard !Task.isCancelled else { return }
                link?.settleReceipt(clientMessageID, .failure(LiveAttachmentSendError.unanswered))
            }
        }
    }

    // MARK: LiveBroker

    public func connect(
        offerSDP: String, share: LiveShareSource?, reserveVideo: Bool, homeBriefing: JarvisHomeBriefingRef?
    ) async -> LiveConnectOutcome {
        // The next offer only after the previous one was answered or refused (L3). A socket that Dan ended while it was still
        // opening is not an offer in flight: it closes itself when it comes up, and a Start made since is not held for it.
        guard awaiter == nil, opening != connectSerial else { return .denied(.invalidOffer) }
        connectSerial += 1
        let serial = connectSerial
        if link == nil || link?.phase == .closed {
            link = nil
            opening = serial
            defer { if opening == serial { opening = nil } }
            let opened: Link
            do { opened = try await open() } catch {
                return .fallback(error as? LiveEntryError == .localFailure ? .localFailure : .transportLost)
            }
            guard serial == connectSerial else {
                // End was pressed while the socket opened. Nothing is minted before an offer, but End is explicit.
                end(opened)
                return .fallback(.hangup)
            }
            link = opened
        }
        guard let link, link.phase != .closed, link.phase != .ending else { return .fallback(.transportLost) }
        return await withCheckedContinuation { continuation in
            awaiter = continuation
            pendingOffer = offerSDP
            pendingShare = share
            pendingReserve = reserveVideo
            pendingHomeBriefing = homeBriefing
            deliverOffer(on: link)
        }
    }

    public func send(_ frame: LiveControlFrame) {
        // A control for a call this socket does not carry cannot reach the host; the session learns of the loss itself.
        guard let link, link.phase == .live, let text = try? LiveEntryWire.control(frame) else { return }
        _ = link.outbound?.yield(Outbound(text: text, closesAfter: false, done: nil))
    }

    /// The hangup is written like any control, and the socket outlives it: End and the close wait until the host has
    /// answered the hangup (`jarvis.live.ended`) or the wait ran out, and `settled` is the session's cue to let the peer go.
    public func sendHangup(_ frame: LiveControlFrame, settled: @escaping @MainActor () -> Void) {
        guard let link, link.phase == .live, link.hangupSettled == nil, let text = try? LiveEntryWire.control(frame) else {
            settled()
            return
        }
        let item = Outbound(text: text, closesAfter: false, done: { [weak link] error in
            if error != nil { link?.settleHangup() }
        })
        if case .terminated = link.outbound?.yield(item) ?? .terminated {
            settled()
            return
        }
        link.hangupSettled = settled
        let wait = hangupWait
        link.hangupTimer = Task { @MainActor [weak link] in
            await wait()
            link?.settleHangup()
        }
    }

    /// Dan ended a call that was still connecting. Only an offer that was never answered is ended here, with End: a call
    /// this socket already answered (a reconnect) keeps waiting for its reply, and the session hangs that reply up when
    /// it arrives, so work the host kept is left as it was.
    public func cancelConnect() {
        connectSerial += 1
        guard let link, awaiter != nil, link.stamp == nil, link.phase == .awaitingEntry || link.phase == .idle || link.phase == .offering else { return }
        end(link)
        resolve(.fallback(.hangup))
    }

    /// The session is finished with this socket (a final end, a fall back, or Dan abandoning a resumable end): End the
    /// call the socket carries and close it. Not while an offer is unanswered (`cancelConnect` and the late-reply hangup
    /// own that), and nothing is sent on a socket that is already going away.
    public func release() {
        guard let link, awaiter == nil, link.phase == .idle || link.phase == .live else { return }
        end(link)
    }

    // MARK: LiveTypedChannel

    public func sendInputText(clientMessageID: String, text: String, captureSuspended: Bool) async throws {
        guard let link, link.phase == .live, awaiter == nil else { throw VoiceProtocolError.invalidState }
        #if JARVISCORE_MICROPHONE_CLAIM
        let message = VoiceClientMessage.inputText(
            clientMessageID: clientMessageID, text: text, microphoneSuspended: captureSuspended && link.acceptsMicrophoneClaim)
        #else
        let message = VoiceClientMessage.inputText(clientMessageID: clientMessageID, text: text)
        #endif
        try await write(try message.jsonString(), on: link)
    }

    // MARK: Opening

    private func open() async throws -> Link {
        // Everything up to the transport is local: a token problem never reaches the network and never names the token.
        let protocols: [String]
        let url: URL
        do {
            let secret = try await token()
            protocols = try LiveEntryEndpoint.subprotocols(token: secret)
            url = try LiveEntryEndpoint.url(baseURL: baseURL)
        } catch { throw LiveEntryError.localFailure }
        let transport = makeTransport()
        try await transport.connect(url: url, subprotocols: protocols)
        let opened = Link(transport: transport)
        let (stream, continuation) = AsyncStream.makeStream(of: Outbound.self)
        opened.outbound = continuation
        // The writer owns its link until the stream is finished: End is the last item queued, and the client lets go of the
        // link the moment it queues it, so a weak reference would drop End. The stream is finished by every way a link ends.
        opened.writer = Task { @MainActor [weak self] in
            for await item in stream {
                if opened.broken {
                    item.done?(VoiceProtocolError.invalidState)
                    continue
                }
                do {
                    try await transport.send(text: item.text)
                    item.done?(nil)
                } catch {
                    item.done?(error)
                    self?.lost(opened)
                    continue
                }
                if item.closesAfter {
                    // A hangup written just before End waits for the host's answer first: the call's peer goes before the
                    // socket does, never the other way round.
                    await opened.untilHangupSettled()
                    if !opened.transportClosed {
                        opened.transportClosed = true
                        await transport.close(code: 1000)
                    }
                    opened.broken = true
                }
            }
        }
        opened.reader = Task { @MainActor [weak self, weak opened] in
            let frames = await transport.receive()
            do {
                for try await raw in frames {
                    guard let self, let opened else { return }
                    if !self.handle(raw, on: opened) { return }
                }
            } catch {}
            if let self, let opened { self.lost(opened) }
        }
        return opened
    }

    // MARK: Sending

    private func write(_ text: String, on link: Link) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let item = Outbound(text: text, closesAfter: false, done: { error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            })
            // A finished stream wrote nothing: say so, so the caller knows nothing left the phone.
            if case .terminated = link.outbound?.yield(item) ?? .terminated {
                continuation.resume(throwing: VoiceProtocolError.invalidState)
            }
        }
    }

    private func deliverOffer(on link: Link) {
        // Before the entry frame the offer waits: it is sent when that frame arrives.
        guard let sdp = pendingOffer, link.phase == .idle || link.phase == .live else { return }
        pendingOffer = nil
        let share = pendingShare
        pendingShare = nil
        let wantsReserve = pendingReserve
        pendingReserve = false
        let briefing = pendingHomeBriefing
        pendingHomeBriefing = nil
        // The Home message is Dan's explicit choice for this call, so it is never dropped and never sent where the host
        // would end the entry: only to a host that advertised it, in the host's token grammar, and only on the first offer
        // of a socket. An offer on a socket that already carries a call is a reconnect of that call, and the host ends the
        // entry when a reconnect adds or changes the message. Anything else is refused here, visibly, and nothing is sent.
        if let briefing, !(link.acceptsHomeBriefing && link.stamp == nil && LiveEntryWire.isValid(briefing)) {
            resolve(.denied(.briefingUnavailable))
            return
        }
        // A host that does not advertise the source would end the entry on the unknown key, and without it refuses the
        // video: either way the offer is never sent. The entry stays open for the audio-only offer that follows.
        if let share, !link.shares.contains(share) {
            resolve(.denied(.videoNotPermitted))
            return
        }
        // `reserveVideo` goes only to a host that advertised it (an older one ends the entry on the unknown key). With a
        // declared share the offer still goes without it; with nothing to declare, a video section nobody may use would be
        // denied by the host, so it is not sent and the session offers audio only.
        let reserve = wantsReserve && link.reservesVideo
        if wantsReserve, !reserve, share == nil {
            resolve(.denied(.videoNotPermitted))
            return
        }
        guard sdp.utf16.count <= link.maxSdpChars,
              let text = try? LiveEntryWire.offer(sdp, share: share, reserveVideo: reserve, homeBriefing: briefing)
        else {
            resolve(.denied(.invalidOffer))
            return
        }
        link.sentReserve = reserve
        link.phase = .offering
        _ = link.outbound?.yield(Outbound(text: text, closesAfter: false, done: nil))
    }

    /// End, then close once it is flushed. Everything the socket still delivers is ignored from here on.
    private func end(_ link: Link) {
        guard link.phase != .ending, link.phase != .closed else { return }
        link.phase = .ending
        link.failReceipts()
        _ = link.outbound?.yield(Outbound(text: LiveEntryWire.end(), closesAfter: true, done: nil))
        link.outbound?.finish()
        if self.link === link { self.link = nil }
    }

    // MARK: Receiving

    /// Returns false when the socket must stop being read.
    private func handle(_ raw: String, on link: Link) -> Bool {
        guard link.phase != .closed else { return false }
        if link.phase == .ending {
            // The call is over for this phone and everything the host still says is ignored, except its answer to a hangup
            // that is still being waited for: that releases the peer, and only the call's own grant counts.
            if link.hangupSettled != nil, case let .ended(_, _, grantId)? = try? LiveEntryWire.decode(raw),
               let stamp = link.stamp, grantId == stamp.grantId {
                link.settleHangup()
            }
            return link.hangupSettled != nil
        }
        let frame: LiveEntryFrame
        do { frame = try LiveEntryWire.decode(raw) } catch {
            // A frame the host would never send, or one past its own cap: the socket is not trusted any more.
            lost(link)
            return false
        }
        switch frame {
        case let .entry(_, max, shares, reservesVideo, homeBriefing, attachments):
            guard link.phase == .awaitingEntry else { return true }
            link.maxSdpChars = max
            link.shares = shares
            link.reservesVideo = reservesVideo
            link.acceptsHomeBriefing = homeBriefing
            link.acceptsAttachments = attachments
            link.phase = .idle
            deliverOffer(on: link)
        case let .attachmentReceipt(receipt):
            link.take(receipt)
        case let .ready(answered):
            guard link.phase == .offering, awaiter != nil, let grant = answered.grantId else { return true }
            let ready = LiveReady(
                jarvisSessionId: answered.jarvisSessionId, grantId: grant, epoch: answered.epoch,
                sdpAnswer: answered.sdpAnswer, video: answered.video, reserved: link.sentReserve)
            link.stamp = LiveEntryStamp(jarvisSessionId: ready.jarvisSessionId, grantId: grant, epoch: ready.epoch)
            link.acceptsMicrophoneClaim = false
            link.phase = .live
            resolve(.ready(ready))
        case let .refused(status, reason):
            guard link.phase == .offering else { return true }
            switch status {
            case .denied:
                if reason == .revoked || reason == "replaced" {
                    // The host finishes the entry with these two: the socket is going away, not waiting for a new offer.
                    link.phase = .closed
                    finish(link)
                    resolve(.denied(reason))
                    return false
                }
                // The entry stays open for a corrected offer; a call that was already answered here stays too.
                link.phase = .idle
                resolve(.denied(reason))
            case .fallback:
                // Nothing of Live exists for this device: the host closes the socket, so this one is finished here.
                link.phase = .closed
                finish(link)
                resolve(.fallback(reason))
                return false
            }
        case let .ended(reason, _, grantId):
            if let stamp = link.stamp, grantId != stamp.grantId { return true }
            link.phase = .closed
            finish(link)
            if awaiter != nil {
                resolve(Self.outcome(forEnd: reason))
            } else if let stamp = link.stamp {
                onEvent?(.ended(reason, stamp))
            }
            return false
        case let .broker(frame):
            if let stamp = link.stamp, frame.grantId != stamp.grantId {
                staleFrames += 1
                return true
            }
            onEvent?(.broker(frame))
        case let .typed(message):
            // Only the call this socket last answered. While an offer is in flight (a same-socket re-offer) the stamp is
            // still the earlier call's: a receipt read then is not applied to the call being answered, and the press it
            // names stays unresolved until the owner's History proves it (see LiveEntryCall).
            guard link.phase == .live, let stamp = link.stamp else { return true }
            #if JARVISCORE_MICROPHONE_CLAIM
            if case let .inputTextReady(_, _, accepts) = message { link.acceptsMicrophoneClaim = accepts }
            #endif
            onEvent?(.typed(message, stamp))
        case .ignored:
            break
        }
        return true
    }

    private static func outcome(forEnd reason: LiveCode) -> LiveConnectOutcome {
        switch reason {
        case .revoked, "replaced": .denied(reason)
        default: .fallback(reason)
        }
    }

    /// The socket is gone. Idempotent; the host's own end (`ended`) already closed the link and is not repeated here.
    private func lost(_ link: Link) {
        guard link.phase != .closed else { return }
        let wasEnding = link.phase == .ending
        link.phase = .closed
        finish(link)
        guard !wasEnding else { return }
        if awaiter != nil {
            resolve(.fallback(.transportLost))
        } else if let stamp = link.stamp {
            onEvent?(.closed(stamp))
        }
    }

    private func finish(_ link: Link) {
        link.broken = true
        link.failReceipts()
        link.outbound?.finish()
        link.reader?.cancel()
        if !link.transportClosed {
            link.transportClosed = true
            let transport = link.transport
            Task { await transport.close(code: 1000) }
        }
        if self.link === link { self.link = nil }
        // The socket is gone: nothing more will answer a hangup, so what waited for it is let go.
        link.settleHangup()
    }

    private func resolve(_ outcome: LiveConnectOutcome) {
        guard let continuation = awaiter else { return }
        awaiter = nil
        pendingOffer = nil
        pendingShare = nil
        pendingHomeBriefing = nil
        continuation.resume(returning: outcome)
    }
}
