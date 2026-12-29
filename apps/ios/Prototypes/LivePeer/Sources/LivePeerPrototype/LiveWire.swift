import Foundation

// The wire shapes of the experimental broker contract (apps/backend/src/voice/live-webrtc.ts at fc93067a5, and the
// shared fixture live-handshake.fixture.json beside it, SHA-256 BE00D743...D696). The fixture's `hostInputs` names the
// channel: `LiveControlFrame` and `LiveServerFrame` travel on the existing authenticated Jarvis host channel, never on the
// peer's data channel and never on the Foundry sideband. The host is the one that provides it (`LiveBroker`).

/// What the shared fixture's `hostInputs` settles for whoever builds the peer. The native adapter takes the label as
/// configuration (`LiveNativeConfiguration.dataChannelLabel`), so the host passes this; a test pins it to the fixture.
/// The broker does not enforce any of it (provider assumptions P1 to P3), so a wrong value is not caught server-side.
public enum LiveHostInputs {
    /// The one data channel, carrying Foundry-to-device events only. The device sends nothing on it.
    public static let eventChannelLabel = "oai-events"
}

/// A string the contract names: end, denial, fallback and rejection reasons, work outcomes and link states.
/// Unknown values decode and survive, so a newer broker cannot make a frame disappear.
public struct LiveCode: RawRepresentable, Hashable, Sendable, ExpressibleByStringLiteral, Codable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(stringLiteral value: String) { rawValue = value }
    public init(from decoder: Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public static let hangup: LiveCode = "hangup"
    public static let revoked: LiveCode = "revoked"
    public static let degraded: LiveCode = "degraded"
    public static let sessionEnded: LiveCode = "session_ended"
    public static let videoNotPermitted: LiveCode = "video_not_permitted"
    public static let videoNotNegotiated: LiveCode = "video_not_negotiated"
    public static let notLive: LiveCode = "not_live"
    public static let staleEpoch: LiveCode = "stale_epoch"
    public static let sessionMismatch: LiveCode = "session_mismatch"
    public static let invalidOffer: LiveCode = "invalid_offer"
    /// A frame made under another grant of the same session. The grant is Dan's authority for this call.
    public static let staleGrant: LiveCode = "stale_grant"
    public static let playback: LiveCode = "playback"
    public static let work: LiveCode = "work"
    // Raised on the device only; the broker never sends these.
    public static let localFailure: LiveCode = "local_failure"
    public static let transportLost: LiveCode = "transport_lost"
    public static let desynchronised: LiveCode = "desynchronised"
    // The only effects the broker relays from the host in a `work.effect` frame. `never_started` and `unconfirmed` appear
    // inside a stop result and never in a frame, so a frame that says either is not evidence of anything.
    public static let deviceStopped: LiveCode = "device_stopped"
    public static let deviceNotStopped: LiveCode = "device_not_stopped"
    // What a stop result says of a call it stopped, never of anything a frame says: a call that never reached the host
    // (`never_started`) and one that did, whose motion the broker cannot confirm (`unconfirmed`).
    public static let neverStarted: LiveCode = "never_started"
    public static let unconfirmed: LiveCode = "unconfirmed"
    /// A work outcome: the call ended without its result. It says nothing about any effect the call may have had.
    public static let failed: LiveCode = "failed"
    /// Raised on the device only: a stop named a call that two of its calls answer to, so nothing was sent.
    public static let ambiguousWork: LiveCode = "ambiguous_work"
    /// The host's refusal of an offer that named a Home message it no longer holds, or could not look up. Nothing was
    /// created, and the offer is never repeated without the message or with a newer one.
    public static let staleBriefing: LiveCode = "stale_briefing"
    public static let briefingUnavailable: LiveCode = "briefing_unavailable"
    /// The host's refusal of a return: it no longer holds that conversation for this sign-in. Nothing was created or ended.
    public static let conversationUnavailable: LiveCode = "conversation_unavailable"
    /// The host's refusals of a new call in the same conversation: another call runs (or a dead one is not yet confirmed
    /// gone), or the host cannot tell. Nothing was created or ended.
    public static let callActive: LiveCode = "call_active"
    public static let callStateUnknown: LiveCode = "call_state_unknown"
    /// Raised on the device only: the host cannot check for another call, so the offer asking it to was not sent.
    public static let idleCheckUnsupported: LiveCode = "idle_check_unsupported"
}

/// The ids the broker names calls with. Provider work has a `delegationId`. A lookup the host ran for a typed message
/// (broker 7ad4ddd9c and d7609e19f) has none and is named `typed_<messageId>`. The wire shape, the delegation id being
/// present or absent, says which it is: a call id alone never does, and no delegation id is ever made up for a lookup.
public enum LiveCallID {
    public static let hostLookupPrefix = "typed_"

    /// The broker's own id pattern, `^[A-Za-z0-9_-]{1,128}$`.
    public static func isValid(_ id: String) -> Bool {
        (1...128).contains(id.utf8.count) && id.utf8.allSatisfy {
            ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) || ($0 >= 0x61 && $0 <= 0x7A) || $0 == 0x5F || $0 == 0x2D
        }
    }

    /// Whether this call id has the shape a host lookup's has: the prefix, then at least one character of a message id.
    public static func isHostLookup(_ id: String) -> Bool {
        isValid(id) && id.hasPrefix(hostLookupPrefix) && id.utf8.count > hostLookupPrefix.utf8.count
    }

    /// The typed message a host lookup answers, or nil for any other shape.
    public static func messageID(ofHostLookup id: String) -> String? {
        isHostLookup(id) ? String(id.dropFirst(hostLookupPrefix.count)) : nil
    }
}

/// `delegationId` is present for provider work and absent for a host lookup. A present key must hold a non-empty string
/// (null or another type is malformed, and never read as a lookup). An absent one is accepted only on a call id of the
/// lookup's own shape, so a frame that lost its delegation id by mistake is malformed too.
private func liveDelegationId<Key: CodingKey>(
    in container: KeyedDecodingContainer<Key>, forKey key: Key, callId: String
) throws -> String? {
    guard container.contains(key) else {
        guard LiveCallID.isHostLookup(callId) else {
            throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "no delegationId on a call that is not a host lookup")
        }
        return nil
    }
    let id = try container.decode(String.self, forKey: key)
    guard !id.isEmpty else { throw DecodingError.dataCorruptedError(forKey: key, in: container, debugDescription: "empty delegationId") }
    return id
}

/// An element that may fail to decode without failing the list it is in.
private struct LiveLenient<Value: Decodable>: Decodable {
    let value: Value?
    init(from decoder: Decoder) throws { value = try? Value(from: decoder) }
}

public enum LiveShareSource: String, Codable, Sendable, CaseIterable { case camera, screen }

public enum LiveStopTarget: Equatable, Sendable {
    /// Silences the device's own playback. The broker sends nothing to Foundry and touches no work (W5).
    case speech
    case work(delegationId: String)
    case allWork
    /// Work kept past a lost media session, named by its own epoch and call. Only `session.resumed` and `session.ended`
    /// say which calls these are.
    case retainedWork(epoch: Int, callId: String)
}

/// The closed set of device controls. Anything else is `not_allowed`.
public enum LiveControl: Equatable, Sendable {
    case stop(LiveStopTarget)
    case share(LiveShareSource, started: Bool)
    case hangup

    /// The frame type the broker names in `control.result.for`.
    public var operation: String {
        switch self {
        case .hangup: "jarvis.live.hangup"
        case .share: "jarvis.live.share"
        case .stop: "jarvis.live.stop"
        }
    }
}

/// A device control as the broker's `fromClient` reads it. Every control carries the session, grant and epoch it is for;
/// a frame under another grant is refused `stale_grant` whatever else it says.
public struct LiveControlFrame: Equatable, Sendable, Encodable {
    public let jarvisSessionId: String
    public let grantId: String
    public let epoch: Int
    /// Absent on a hangup: it is final, nothing waits for its answer, and the shared fixture's hangup frame has none.
    public let requestId: String?
    public let control: LiveControl

    private enum Key: String, CodingKey { case type, jarvisSessionId, grantId, epoch, requestId, target, kind, delegationId, callId, source, state }

    public func encode(to encoder: Encoder) throws {
        var frame = encoder.container(keyedBy: Key.self)
        try frame.encode(jarvisSessionId, forKey: .jarvisSessionId)
        try frame.encode(grantId, forKey: .grantId)
        try frame.encode(epoch, forKey: .epoch)
        try frame.encodeIfPresent(requestId, forKey: .requestId)
        try frame.encode(control.operation, forKey: .type)
        switch control {
        case .hangup:
            break
        case let .share(source, started):
            try frame.encode(source, forKey: .source)
            try frame.encode(started ? "started" : "stopped", forKey: .state)
        case let .stop(target):
            var inner = frame.nestedContainer(keyedBy: Key.self, forKey: .target)
            switch target {
            case .speech:
                try inner.encode("speech", forKey: .kind)
            case let .work(delegationId):
                try inner.encode("work", forKey: .kind)
                try inner.encode(delegationId, forKey: .delegationId)
            case .allWork:
                try inner.encode("all_work", forKey: .kind)
            case let .retainedWork(epoch, callId):
                try inner.encode("retained_work", forKey: .kind)
                try inner.encode(epoch, forKey: .epoch)
                try inner.encode(callId, forKey: .callId)
            }
        }
    }
}

/// What the broker says a stop did. A playback receipt never touches work. A work receipt names each call with the
/// effect the broker can claim, which for dispatched work is `unconfirmed`: only a device receipt reported by the host
/// and delivered as `work.effect` says the motion stopped.
public struct LiveStopReceipt: Equatable, Sendable {
    public struct Call: Equatable, Sendable {
        public let epoch: Int
        public let callId: String
        /// Present for provider work only. A provider call and a host lookup can share an epoch and a call id: the broker
        /// lists the id once in `stoppedCallIds` and keeps both here, told apart by this alone.
        public let delegationId: String?
        public let tool: String
        public let effect: LiveCode

        var key: LiveCallKey { LiveCallKey(epoch: epoch, callId: callId, delegationId: delegationId) }
    }

    public let scope: LiveCode
    public let workTouched: Bool
    public let calls: [Call]

    /// The receipt's own line for one call, by its whole identity. Never found by call id alone.
    public func line(for work: LiveWork) -> Call? { calls.first { $0.key == work.key } }
}

extension LiveStopReceipt.Call: Decodable {
    private enum Key: String, CodingKey { case epoch, callId, delegationId, tool, effect }

    public init(from decoder: Decoder) throws {
        let line = try decoder.container(keyedBy: Key.self)
        epoch = try line.decode(Int.self, forKey: .epoch)
        callId = try line.decode(String.self, forKey: .callId)
        delegationId = try liveDelegationId(in: line, forKey: .delegationId, callId: callId)
        tool = try line.decode(String.self, forKey: .tool)
        effect = try line.decode(LiveCode.self, forKey: .effect)
    }
}

extension LiveStopReceipt: Decodable {
    private enum Key: String, CodingKey { case scope, workTouched, calls }

    /// A receipt with a line that is malformed, or a call named twice, is not read at all: which call a line is about
    /// would be a guess.
    public init(from decoder: Decoder) throws {
        let receipt = try decoder.container(keyedBy: Key.self)
        scope = try receipt.decode(LiveCode.self, forKey: .scope)
        workTouched = try receipt.decode(Bool.self, forKey: .workTouched)
        calls = try receipt.decode([Call].self, forKey: .calls)
        guard Set(calls.map(\.key)).count == calls.count else {
            throw DecodingError.dataCorruptedError(forKey: .calls, in: receipt, debugDescription: "a call named twice")
        }
    }
}

/// The answer to one control. A repeated request id is answered again with `duplicate: true`; the device settles by
/// request id, so it never needs that flag and a second answer for a settled request changes nothing.
public enum LiveControlResult: Equatable, Sendable, Decodable {
    case applied(stoppedCallIds: [String], receipt: LiveStopReceipt? = nil)
    case nothingRunning
    case rejected(LiveCode)

    private enum Key: String, CodingKey { case status, stoppedCallIds, receipt, reason }

    public init(from decoder: Decoder) throws {
        let result = try decoder.container(keyedBy: Key.self)
        switch try result.decode(String.self, forKey: .status) {
        case "applied":
            self = .applied(
                stoppedCallIds: try result.decodeIfPresent([String].self, forKey: .stoppedCallIds) ?? [],
                // A receipt shape the device does not know must not make the answer disappear.
                receipt: try? result.decodeIfPresent(LiveStopReceipt.self, forKey: .receipt))
        case "nothing_running": self = .nothingRunning
        case "rejected": self = .rejected(try result.decode(LiveCode.self, forKey: .reason))
        default: throw DecodingError.dataCorruptedError(forKey: .status, in: result, debugDescription: "unknown control result")
        }
    }
}

/// One call the broker kept running past a lost media session, with the epoch it started in. A host lookup has no
/// `delegationId` (see `LiveCallID`).
public struct LiveRetainedCall: Equatable, Sendable {
    public let epoch: Int
    public let callId: String
    public let delegationId: String?
    public let tool: String
    public let state: LiveCode

    var key: LiveCallKey { LiveCallKey(epoch: epoch, callId: callId, delegationId: delegationId) }
}

extension LiveRetainedCall: Decodable {
    private enum Key: String, CodingKey { case epoch, callId, delegationId, tool, state }

    public init(from decoder: Decoder) throws {
        let call = try decoder.container(keyedBy: Key.self)
        epoch = try call.decode(Int.self, forKey: .epoch)
        callId = try call.decode(String.self, forKey: .callId)
        delegationId = try liveDelegationId(in: call, forKey: .delegationId, callId: callId)
        tool = try call.decode(String.self, forKey: .tool)
        state = try call.decode(LiveCode.self, forKey: .state)
    }
}

public enum LiveServerEvent: Equatable, Sendable {
    case state(LiveCode)
    /// `delegationId` is nil for a lookup the host ran for a typed message, never made up for one.
    case workStarted(delegationId: String?, callId: String, tool: String)
    case workFinished(delegationId: String?, callId: String, outcome: LiveCode)
    /// The broker's account of a stopped call's effect, from a device receipt the host reported. Never inferred. Provider
    /// work only: the broker answers `unknown_work` to an effect for a lookup, so a frame without a delegation id is malformed.
    case workEffect(delegationId: String, callId: String, effect: LiveCode, receiptId: String?)
    case shareRevoke(LiveShareSource, reason: LiveCode)
    /// `retainedCallIds` are the calls that keep running without this session.
    case sessionEnded(reason: LiveCode, reconnectable: Bool, retainedCallIds: [String])
    /// Sent when a new session is up and earlier work still runs. Each call keeps its own epoch.
    case sessionResumed(retained: [LiveRetainedCall])
    case controlResult(for: String, requestId: String?, result: LiveControlResult)
    case unrecognised(type: String)
}

/// A broker frame for the device. A frame without a session id, grant and epoch does not decode and is never trusted.
public struct LiveServerFrame: Equatable, Sendable, Decodable {
    public let jarvisSessionId: String
    public let grantId: String
    public let epoch: Int
    public let event: LiveServerEvent

    public init(jarvisSessionId: String, grantId: String, epoch: Int, event: LiveServerEvent) {
        self.jarvisSessionId = jarvisSessionId
        self.grantId = grantId
        self.epoch = epoch
        self.event = event
    }

    private enum Key: String, CodingKey {
        case type, jarvisSessionId, grantId, epoch, state, delegationId, callId, tool, outcome, effect, receiptId, source, reason
        case reconnectable, retainedCallIds, retained
        case `for`, requestId, result
    }

    public init(from decoder: Decoder) throws {
        let frame = try decoder.container(keyedBy: Key.self)
        jarvisSessionId = try frame.decode(String.self, forKey: .jarvisSessionId)
        grantId = try frame.decode(String.self, forKey: .grantId)
        epoch = try frame.decode(Int.self, forKey: .epoch)
        let type = try frame.decode(String.self, forKey: .type)
        switch type {
        case "jarvis.live.state":
            event = .state(try frame.decode(LiveCode.self, forKey: .state))
        case "jarvis.live.work.started":
            let callId = try frame.decode(String.self, forKey: .callId)
            event = .workStarted(
                delegationId: try liveDelegationId(in: frame, forKey: .delegationId, callId: callId),
                callId: callId,
                tool: try frame.decode(String.self, forKey: .tool))
        case "jarvis.live.work.finished":
            let callId = try frame.decode(String.self, forKey: .callId)
            event = .workFinished(
                delegationId: try liveDelegationId(in: frame, forKey: .delegationId, callId: callId),
                callId: callId,
                outcome: try frame.decode(LiveCode.self, forKey: .outcome))
        case "jarvis.live.work.effect":
            event = .workEffect(
                delegationId: try frame.decode(String.self, forKey: .delegationId),
                callId: try frame.decode(String.self, forKey: .callId),
                effect: try frame.decode(LiveCode.self, forKey: .effect),
                receiptId: try frame.decodeIfPresent(String.self, forKey: .receiptId))
        case "jarvis.live.share.revoke":
            event = .shareRevoke(try frame.decode(LiveShareSource.self, forKey: .source), reason: try frame.decode(LiveCode.self, forKey: .reason))
        case "jarvis.live.session.ended":
            event = .sessionEnded(
                reason: try frame.decode(LiveCode.self, forKey: .reason),
                reconnectable: try frame.decode(Bool.self, forKey: .reconnectable),
                retainedCallIds: try frame.decodeIfPresent([String].self, forKey: .retainedCallIds) ?? [])
        case "jarvis.live.session.resumed":
            // An entry that cannot be read, or one named twice, is left out: that work is then unconfirmed, never guessed.
            let entries = try frame.decode([LiveLenient<LiveRetainedCall>].self, forKey: .retained).compactMap(\.value)
            let counts = Dictionary(grouping: entries, by: \.key).mapValues(\.count)
            event = .sessionResumed(retained: entries.filter { counts[$0.key] == 1 })
        case "jarvis.live.control.result":
            event = .controlResult(
                for: try frame.decode(String.self, forKey: .for),
                requestId: try frame.decodeIfPresent(String.self, forKey: .requestId),
                result: try frame.decode(LiveControlResult.self, forKey: .result))
        default:
            event = .unrecognised(type: type)
        }
    }
}

public struct LiveReady: Equatable, Sendable {
    public let jarvisSessionId: String
    /// The grant of this call. The broker's `ready` result carries it on connect and on resume (fixture at fc93067a5), so
    /// a control can be addressed from the result alone. It stays optional so a result without one is still decoded and
    /// handled as before (finding H1: the device learns it from the first frame the broker stamps, and no control can
    /// be sent until then); the shared fixture never produces that case.
    public let grantId: String?
    public let epoch: Int
    public let sdpAnswer: String
    /// True only when the offer asked for video and the answer accepted it. Decided at the offer, not mid-call (W4).
    public let video: Bool
    /// True when the offer this answer belongs to carried `reserveVideo` (the device wrote it; the host does not echo it).
    /// With `video`, it means the one video section is open with nothing shared, so either source can start later. It is
    /// never decoded from the wire.
    public let reserved: Bool

    public init(jarvisSessionId: String, grantId: String?, epoch: Int, sdpAnswer: String, video: Bool, reserved: Bool = false) {
        self.jarvisSessionId = jarvisSessionId
        self.grantId = grantId
        self.epoch = epoch
        self.sdpAnswer = sdpAnswer
        self.video = video
        self.reserved = reserved
    }
}

/// What `connect` returns: ready, denied (do not retry as is) or fallback (use the existing Realtime path).
public enum LiveConnectOutcome: Equatable, Sendable, Decodable {
    case ready(LiveReady)
    case denied(LiveCode)
    case fallback(LiveCode)

    private enum Key: String, CodingKey { case status, reason, jarvisSessionId, grantId, epoch, sdpAnswer, video }

    public init(from decoder: Decoder) throws {
        let result = try decoder.container(keyedBy: Key.self)
        switch try result.decode(String.self, forKey: .status) {
        case "ready":
            self = .ready(LiveReady(
                jarvisSessionId: try result.decode(String.self, forKey: .jarvisSessionId),
                grantId: try result.decodeIfPresent(String.self, forKey: .grantId),
                epoch: try result.decode(Int.self, forKey: .epoch),
                sdpAnswer: try result.decode(String.self, forKey: .sdpAnswer),
                video: try result.decode(Bool.self, forKey: .video)))
        case "denied": self = .denied(try result.decode(LiveCode.self, forKey: .reason))
        case "fallback": self = .fallback(try result.decode(LiveCode.self, forKey: .reason))
        default: throw DecodingError.dataCorruptedError(forKey: .status, in: result, debugDescription: "unknown connect status")
        }
    }
}

/// The broker's offer rules, checked on the device before the offer leaves it: one active audio section, at most one
/// video and one data channel, nothing else, at most 65,536 characters. A real libwebrtc offer can break these (extra
/// transceivers, a second data channel), and the broker answers that with `invalid_offer`.
public enum LiveOfferShape {
    public static let maxCharacters = 65_536

    public static func check(_ sdp: String) -> LiveCode? {
        guard !sdp.isEmpty, sdp.count <= maxCharacters, sdp.hasPrefix("v=0") else { return .invalidOffer }
        let sections: [(kind: String, active: Bool)] = sdp.split(whereSeparator: \.isNewline).compactMap { line in
            guard line.hasPrefix("m=") else { return nil }
            let parts = line.dropFirst(2).split(separator: " ", omittingEmptySubsequences: false)
            guard parts.count >= 3, let port = Int(parts[1]) else { return nil }
            return (String(parts[0]), port != 0)
        }
        func count(_ kind: String) -> Int { sections.filter { $0.kind == kind }.count }
        guard sections.allSatisfy({ ["audio", "video", "application"].contains($0.kind) }),
              count("audio") == 1, count("video") <= 1, count("application") <= 1,
              sections.contains(where: { $0.kind == "audio" && $0.active })
        else { return .invalidOffer }
        return nil
    }
}
