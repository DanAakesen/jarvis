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
}

public enum LiveShareSource: String, Codable, Sendable { case camera, screen }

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
        switch control {
        case .hangup:
            try frame.encode("jarvis.live.hangup", forKey: .type)
        case let .share(source, started):
            try frame.encode("jarvis.live.share", forKey: .type)
            try frame.encode(source, forKey: .source)
            try frame.encode(started ? "started" : "stopped", forKey: .state)
        case let .stop(target):
            try frame.encode("jarvis.live.stop", forKey: .type)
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
public struct LiveStopReceipt: Equatable, Sendable, Decodable {
    public struct Call: Equatable, Sendable, Decodable {
        public let epoch: Int
        public let callId: String
        public let delegationId: String
        public let tool: String
        public let effect: LiveCode
    }

    public let scope: LiveCode
    public let workTouched: Bool
    public let calls: [Call]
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

/// One call the broker kept running past a lost media session, with the epoch it started in.
public struct LiveRetainedCall: Equatable, Sendable, Decodable {
    public let epoch: Int
    public let callId: String
    public let delegationId: String
    public let tool: String
    public let state: LiveCode
}

public enum LiveServerEvent: Equatable, Sendable {
    case state(LiveCode)
    case workStarted(delegationId: String, callId: String, tool: String)
    case workFinished(delegationId: String, callId: String, outcome: LiveCode)
    /// The broker's account of a stopped call's effect, from a device receipt the host reported. Never inferred.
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
            event = .workStarted(
                delegationId: try frame.decode(String.self, forKey: .delegationId),
                callId: try frame.decode(String.self, forKey: .callId),
                tool: try frame.decode(String.self, forKey: .tool))
        case "jarvis.live.work.finished":
            event = .workFinished(
                delegationId: try frame.decode(String.self, forKey: .delegationId),
                callId: try frame.decode(String.self, forKey: .callId),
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
            event = .sessionResumed(retained: try frame.decode([LiveRetainedCall].self, forKey: .retained))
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
