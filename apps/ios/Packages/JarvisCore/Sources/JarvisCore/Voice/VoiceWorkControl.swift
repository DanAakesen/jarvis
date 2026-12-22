import Foundation

/// One lookup the relay reports as running in this call, by the exact pair of ids it was announced with.
public struct VoiceWorkRef: Hashable, Sendable {
    public let callID: String
    public let responseID: String

    /// Nil unless both ids have the relay's own shape. They are never trimmed, lowercased or otherwise normalised.
    public init?(callID: String, responseID: String) {
        guard Self.isWorkID(callID), Self.isWorkID(responseID) else { return nil }
        self.callID = callID
        self.responseID = responseID
    }

    /// Letters, digits, `_` and `-`, 1 to 128 bytes, checked byte by byte so a trailing newline or a lookalike
    /// character never passes.
    static func isWorkID(_ id: String) -> Bool {
        let bytes = id.utf8
        guard (1...128).contains(bytes.count) else { return false }
        return bytes.allSatisfy { byte in
            (0x30...0x39).contains(byte) || (0x41...0x5A).contains(byte) || (0x61...0x7A).contains(byte)
                || byte == 0x2D || byte == 0x5F
        }
    }
}

/// The relay's answer to one `jarvis.voice.work.stop`. `stopped` and `not_running` and `not_ready` echo the ids that were
/// named; an `invalid` answer echoes none, because nothing in the frame it answers can be trusted.
public enum VoiceWorkStopResult: Equatable, Sendable {
    /// The lookup was ended, or its finished answer still waiting to be spoken was dropped. The verified result stays in
    /// the conversation.
    case stopped(callID: String, responseID: String?)
    /// Finished, already stopped, or an id that does not match. Nothing was ended.
    case notRunning(callID: String, responseID: String?)
    /// The relay was not ready to stop work on this connection. Nothing was ended.
    case notReady(callID: String, responseID: String?)
    case invalid
}

/// What one voice connection can stop, kept per connection and never inferred: the capability the relay advertised, the
/// lookups it reports as running, and one attempt to stop each. Stopping ends one lookup and nothing else: it neither
/// cuts the audio that is playing (that is the audio interruption), nor stops a scroll, nor corrects a message, and
/// nothing here is ever sent again by itself. A result settles an attempt only when it names that attempt's exact pair
/// on the connection that sent it; an absent, stale, repeated or invalid result establishes nothing.
public struct VoiceWorkControl: Equatable, Sendable {
    public enum StopOutcome: Equatable, Sendable {
        /// The frame went out and no answer has arrived.
        case waiting
        case stopped
        case notRunning
        case notReady
        /// The frame could not be sent, no answer came in time, or the connection ended first. Whether the lookup ended
        /// is not known.
        case unconfirmed
    }

    /// One row for the screen: a lookup the relay lists, or an attempt whose lookup has since left the list.
    public struct Row: Equatable, Identifiable, Sendable {
        public let ref: VoiceWorkRef
        /// A stable ordinal for this call, in the order the lookups first appeared.
        public let number: Int
        /// True while the relay still lists the lookup on this connection.
        public let isRunning: Bool
        public let outcome: StopOutcome?
        public var id: VoiceWorkRef { ref }

        /// A lookup that is listed and whose stop is neither under way nor settled. A refusal or an unknown outcome may be
        /// tried again by the owner; a stop the relay confirmed, or one that found nothing running, may not.
        public var canStop: Bool {
            isRunning && (outcome == nil || outcome == .unconfirmed || outcome == .notReady)
        }
    }

    /// A stop frame ready to send, with what the sender needs to settle it if the frame cannot be sent or is never
    /// answered.
    public struct PendingStop: Equatable, Sendable {
        public let message: VoiceClientMessage
        public let ref: VoiceWorkRef
        public let connection: Int
        public let serial: Int
    }

    struct Lookup: Equatable, Sendable {
        let ref: VoiceWorkRef
        let number: Int
    }

    struct Attempt: Equatable, Sendable {
        let ref: VoiceWorkRef
        let number: Int
        var outcome: StopOutcome
        let connection: Int
        let serial: Int
    }

    /// Counts this call's connections; a result or a timer from an earlier one never matches.
    public private(set) var connection = 0
    public private(set) var isAdvertised = false
    private(set) var lookups: [Lookup] = []
    private(set) var attempts: [Attempt] = []
    private var numbers: [VoiceWorkRef: Int] = [:]
    private var nextNumber = 1
    private var nextSerial = 0
    private let attemptLimit = 8

    public init() {}

    public var isEmpty: Bool { !isAdvertised && lookups.isEmpty && attempts.isEmpty }

    public var rows: [Row] {
        var rows = lookups.map { lookup in
            Row(
                ref: lookup.ref,
                number: lookup.number,
                isRunning: true,
                outcome: attempts.first { $0.ref == lookup.ref && $0.connection == connection }?.outcome
            )
        }
        for attempt in attempts where !rows.contains(where: { $0.ref == attempt.ref }) {
            rows.append(Row(ref: attempt.ref, number: attempt.number, isRunning: false, outcome: attempt.outcome))
        }
        return rows.sorted { $0.number < $1.number }
    }

    /// Reads what this connection's relay said. Only the three work-stop frames change anything.
    public mutating func receive(_ message: VoiceServerMessage) {
        switch message {
        case .workStopReady:
            isAdvertised = true
        case .workActive(let refs):
            // Without the capability on this connection nothing is listed, so nothing can be offered.
            guard isAdvertised else { return }
            replaceLookups(refs)
        case .workStopResult(let result):
            apply(result)
        default:
            break
        }
    }

    /// The frame to send for `ref`, or nil when it must not be sent: the relay did not advertise stopping on this
    /// connection, `ref` is not in the set it listed, or its stop is already under way (a second tap sends nothing) or
    /// settled.
    public mutating func beginStop(_ ref: VoiceWorkRef) -> PendingStop? {
        guard isAdvertised, let lookup = lookups.first(where: { $0.ref == ref }) else { return nil }
        if let existing = attempts.first(where: { $0.ref == ref && $0.connection == connection }) {
            guard existing.outcome == .unconfirmed || existing.outcome == .notReady else { return nil }
        }
        nextSerial += 1
        attempts.removeAll { $0.ref == ref }
        attempts.append(
            Attempt(ref: ref, number: lookup.number, outcome: .waiting, connection: connection, serial: nextSerial)
        )
        trimAttempts()
        return PendingStop(
            message: .workStop(callID: ref.callID, responseID: ref.responseID),
            ref: ref,
            connection: connection,
            serial: nextSerial
        )
    }

    /// The frame could not be sent, or no answer came: the lookup may or may not have ended. Only the attempt that was
    /// started on that connection, and has not been answered since, is touched.
    public mutating func unconfirm(_ pending: PendingStop) {
        guard let index = attempts.firstIndex(where: {
            $0.ref == pending.ref && $0.serial == pending.serial && $0.connection == pending.connection
        }), attempts[index].outcome == .waiting else { return }
        attempts[index].outcome = .unconfirmed
    }

    /// The connection ended: nothing is advertised or listed any more, and an attempt still waiting is not known to have
    /// worked. Nothing is carried to the next connection.
    public mutating func connectionLost() {
        connection += 1
        isAdvertised = false
        lookups = []
        for index in attempts.indices where attempts[index].outcome == .waiting {
            attempts[index].outcome = .unconfirmed
        }
    }

    /// The call ended or was replaced.
    public mutating func reset() {
        connection += 1
        isAdvertised = false
        lookups = []
        attempts = []
        numbers = [:]
        nextNumber = 1
    }

    /// Clears a settled attempt from the screen. An attempt still waiting stays.
    public mutating func dismiss(_ ref: VoiceWorkRef) {
        attempts.removeAll { $0.ref == ref && $0.outcome != .waiting }
    }

    private mutating func replaceLookups(_ refs: [VoiceWorkRef]) {
        var seen = Set<VoiceWorkRef>()
        var next: [Lookup] = []
        for ref in refs where seen.insert(ref).inserted {
            if numbers[ref] == nil {
                numbers[ref] = nextNumber
                nextNumber += 1
            }
            next.append(Lookup(ref: ref, number: numbers[ref] ?? 0))
        }
        lookups = next
    }

    private mutating func apply(_ result: VoiceWorkStopResult) {
        let callID: String
        let responseID: String?
        let outcome: StopOutcome
        switch result {
        case .stopped(let call, let response):
            (callID, responseID, outcome) = (call, response, .stopped)
        case .notRunning(let call, let response):
            (callID, responseID, outcome) = (call, response, .notRunning)
        case .notReady(let call, let response):
            (callID, responseID, outcome) = (call, response, .notReady)
        case .invalid:
            // It names nothing, so it settles nothing.
            return
        }
        // Both ids must come back: the pair that was sent is the only thing that identifies the attempt.
        guard let responseID, let ref = VoiceWorkRef(callID: callID, responseID: responseID),
              let index = attempts.firstIndex(where: {
                  $0.ref == ref && $0.connection == connection && ($0.outcome == .waiting || $0.outcome == .unconfirmed)
              }) else { return }
        attempts[index].outcome = outcome
    }

    private mutating func trimAttempts() {
        while attempts.count > attemptLimit, let index = attempts.firstIndex(where: { $0.outcome != .waiting }) {
            attempts.remove(at: index)
        }
    }
}

/// Strict reading of the three work-stop frames. A frame with a key the contract does not define, a missing or malformed
/// id, or a wrong shape is not a work-stop frame at all and is handled like any unknown event.
enum VoiceWorkWire {
    private struct ControlReadyPayload: Decodable {
        let workStop: Bool
        let joins: Bool?
    }

    /// `joins` is never advertised by the relay and is never used: the frame is read for `workStop` alone.
    static func ready(_ object: [String: Any], data: Data) -> VoiceServerMessage? {
        guard Set(object.keys).isSubset(of: ["type", "workStop", "joins"]),
              let payload = try? JSONDecoder().decode(ControlReadyPayload.self, from: data),
              payload.workStop, payload.joins != false else { return nil }
        return .workStopReady
    }

    static func active(_ object: [String: Any]) -> VoiceServerMessage? {
        guard Set(object.keys) == ["type", "work"], let items = object["work"] as? [[String: Any]] else { return nil }
        var refs: [VoiceWorkRef] = []
        for item in items {
            guard Set(item.keys) == ["callId", "responseId"],
                  let callID = item["callId"] as? String, let responseID = item["responseId"] as? String,
                  let ref = VoiceWorkRef(callID: callID, responseID: responseID) else { return nil }
            refs.append(ref)
        }
        return .workActive(refs)
    }

    static func stopResult(_ object: [String: Any]) -> VoiceServerMessage? {
        guard let status = object["status"] as? String else { return nil }
        let keys = Set(object.keys)
        switch status {
        case "stopped", "not_running":
            guard keys.isSubset(of: ["type", "status", "callId", "responseId"]),
                  let ids = ids(object) else { return nil }
            return .workStopResult(
                status == "stopped"
                    ? .stopped(callID: ids.callID, responseID: ids.responseID)
                    : .notRunning(callID: ids.callID, responseID: ids.responseID)
            )
        case "rejected":
            switch object["reason"] as? String {
            case "not_ready":
                guard keys.isSubset(of: ["type", "status", "reason", "callId", "responseId"]),
                      let ids = ids(object) else { return nil }
                return .workStopResult(.notReady(callID: ids.callID, responseID: ids.responseID))
            case "invalid":
                guard keys == ["type", "status", "reason"] else { return nil }
                return .workStopResult(.invalid)
            default:
                return nil
            }
        default:
            return nil
        }
    }

    private static func ids(_ object: [String: Any]) -> (callID: String, responseID: String?)? {
        guard let callID = object["callId"] as? String, VoiceWorkRef.isWorkID(callID) else { return nil }
        guard let raw = object["responseId"] else { return (callID, nil) }
        guard let responseID = raw as? String, VoiceWorkRef.isWorkID(responseID) else { return nil }
        return (callID, responseID)
    }
}
