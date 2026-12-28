import Foundation

public enum VoiceEndpoint {
    public static let subprotocol = "jarvis.voice.v2"

    /// Normal voice always connects to the PI route; isolated runtime tests use their separate endpoints. The phone
    /// names its own scope with `?scope=iphone`, so the relay never has to guess it from the phone's name or user
    /// agent; the only other key is `callSettings` on a reconnect of the same call, and a base URL that already
    /// carries a query is refused.
    public static func url(baseURL: URL, callSettings: VoiceCallSettings? = nil) throws -> URL {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              ["http", "https"].contains(components.scheme?.lowercased() ?? ""),
              components.host != nil,
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil else {
            throw JarvisClientError.invalidBaseURL
        }

        components.scheme = components.scheme?.lowercased() == "https" ? "wss" : "ws"
        let basePath = components.path.replacingOccurrences(
            of: "/+$",
            with: "",
            options: .regularExpression
        )
        components.path = "\(basePath)/voice"
        components.queryItems = [URLQueryItem(name: "scope", value: "iphone")]
        if let callSettings {
            components.queryItems?.append(URLQueryItem(name: "callSettings", value: callSettings.json))
        }
        guard let url = components.url else { throw JarvisClientError.invalidBaseURL }
        return url
    }
}

/// The preferences a Realtime call's `ready` reported, sent back only when that same call reconnects. Kept in memory
/// only and never logged.
public struct VoiceCallSettings: Equatable, Sendable {
    let json: String
    public let screenShareState: Bool

    /// Nil unless the `ready` says `callSettingsReconnect: true`: a backend without it refuses the parameter.
    init?(ready: Data) {
        struct Ready: Decodable {
            let callSettingsReconnect: Bool
            let screenShareState: Bool?
            let voiceSettings: [String: JSONValue]
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        guard let ready = try? JSONDecoder().decode(Ready.self, from: ready),
              ready.callSettingsReconnect,
              let encoded = try? encoder.encode(ready.voiceSettings) else { return nil }
        json = String(decoding: encoded, as: UTF8.self)
        screenShareState = ready.screenShareState == true
    }
}

/// The screen broadcast a Realtime call has watched, kept across its reconnects and Retries. A call that fails stops that
/// broadcast only while it is still the one running, never one it did not watch: a newer one or another party's.
public struct VoiceCallScreenShare: Equatable, Sendable {
    private var watched: String?

    public init() {}

    /// A nil id (a reconnect, or nothing running) keeps the broadcast already watched.
    public mutating func watch(_ shareID: String?) {
        if let shareID { watched = shareID }
    }

    /// The broadcast to stop as the call gives up its media, once; nil when the running one is not this call's.
    public mutating func takeBroadcastToStop(running: String?) -> String? {
        defer { watched = nil }
        return running == watched ? watched : nil
    }
}

/// One verified broadcast on one connection. Invalidation survives a lingering heartbeat after Stop.
@MainActor
public final class VoiceScreenBroadcast {
    public let shareID: String
    private var active = true

    public init(shareID: String) { self.shareID = shareID }
    public func invalidate() { active = false }

    /// An older relay cannot withdraw a caption or identify the broadcast from the start of speech.
    public func matches(transcriptShareID: String?, settings: VoiceCallSettings?) -> Bool {
        active && settings?.screenShareState == true && transcriptShareID == shareID
    }

    public func reply(
        itemID: String,
        frame: (jpeg: Data, shareID: String)?,
        marker: () -> String?,
        inspect: (Data, String) async throws -> VoiceScreenInspection
    ) async -> VoiceClientMessage? {
        guard active, !Task.isCancelled, marker() == shareID else { return nil }
        guard let frame else {
            return .screenContextUnavailable(itemID: itemID, reason: .captureFailed, shareID: shareID)
        }
        guard frame.shareID == shareID else { return nil }
        do {
            let result = try await inspect(frame.jpeg, itemID)
            guard active, !Task.isCancelled, marker() == shareID else { return nil }
            return .screenContext(try VoiceScreenContext(
                source: .screen, capturedAt: result.capturedAt, description: result.description, itemId: itemID
            ), shareID: shareID)
        } catch {
            guard active, !Task.isCancelled, marker() == shareID else { return nil }
            return .screenContextUnavailable(itemID: itemID, reason: .visionFailed, shareID: shareID)
        }
    }
}

public enum VoiceActivityState: String, Decodable, Equatable, Sendable {
    case listening
    case thinking
    case speaking
    case reconnecting
    case failed
    case ended
}

public enum VoiceClientMessage: Equatable, Sendable {
    case appendAudio(String, carPlay: Bool = false)
    case microphoneActive
    case microphoneMuted
    case sessionEnd
    case cameraState(on: Bool)
    case screenState(shareID: String?)
    case playbackCompleted(responseID: String, audible: Bool)
    case screenContext(VoiceScreenContext, shareID: String? = nil)
    case screenContextUnavailable(itemID: String?, reason: VoiceScreenUnavailableReason?, shareID: String? = nil)
    /// One typed message in the live call. The id and text are sent, plus `microphoneSuspended: true` only when the
    /// relay announced it accepts it on this connection and capture is temporarily suspended at Send time; the server
    /// owns every other field.
    case inputText(clientMessageID: String, text: String, microphoneSuspended: Bool = false)
    /// Stops one lookup the relay listed in `jarvis.voice.work.active`, by the exact pair it was listed with. Sent only on a
    /// connection whose relay sent `jarvis.voice.control.ready`; the frame carries no owner, conversation, audio or scroll
    /// field and no `joins`.
    case workStop(callID: String, responseID: String)

    public func jsonString() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(self)
        guard let result = String(data: data, encoding: .utf8) else {
            throw VoiceProtocolError.invalidJSON
        }
        return result
    }
}

extension VoiceClientMessage: Encodable {
    private enum CodingKeys: String, CodingKey {
        case type
        case audio
        case surface
        case on
        case responseId
        case audible
        case source
        case capturedAt
        case description
        case question
        case frameId
        case itemId
        case shareId
        case sharedWindowTitle
        case reason
        case clientMessageId
        case text
        case microphoneSuspended
        case callId
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .appendAudio(let audio, let carPlay):
            if carPlay { try container.encode("carplay", forKey: .surface) }
            try container.encode("jarvis.voice.input_audio.append", forKey: .type)
            try container.encode(audio, forKey: .audio)
        case .microphoneActive:
            try container.encode("jarvis.microphone.active", forKey: .type)
        case .microphoneMuted:
            try container.encode("jarvis.microphone.muted", forKey: .type)
        case .sessionEnd:
            try container.encode("jarvis.session.end", forKey: .type)
        case .cameraState(let on):
            try container.encode("jarvis.camera.state", forKey: .type)
            try container.encode(on, forKey: .on)
        case .screenState(let shareID):
            try container.encode("jarvis.screen.state", forKey: .type)
            try container.encodeIfPresent(shareID, forKey: .shareId)
        case .playbackCompleted(let responseID, let audible):
            try container.encode("jarvis.voice.playback.completed", forKey: .type)
            try container.encode(responseID, forKey: .responseId)
            try container.encode(audible, forKey: .audible)
        case .screenContext(let context, let shareID):
            try container.encode("jarvis.screen.context", forKey: .type)
            try container.encodeIfPresent(shareID, forKey: .shareId)
            try container.encode(context.source, forKey: .source)
            try container.encode(context.capturedAt, forKey: .capturedAt)
            try container.encodeIfPresent(context.description, forKey: .description)
            try container.encodeIfPresent(context.question, forKey: .question)
            try container.encodeIfPresent(context.frameId, forKey: .frameId)
            try container.encodeIfPresent(context.itemId, forKey: .itemId)
            try container.encodeIfPresent(context.sharedWindowTitle, forKey: .sharedWindowTitle)
        case .screenContextUnavailable(let itemID, let reason, let shareID):
            try container.encode("jarvis.screen.context.unavailable", forKey: .type)
            try container.encodeIfPresent(shareID, forKey: .shareId)
            try container.encodeIfPresent(itemID, forKey: .itemId)
            try container.encodeIfPresent(reason, forKey: .reason)
        case .inputText(let clientMessageID, let text, let microphoneSuspended):
            try container.encode("jarvis.voice.input_text", forKey: .type)
            try container.encode(clientMessageID, forKey: .clientMessageId)
            try container.encode(text, forKey: .text)
            if microphoneSuspended { try container.encode(true, forKey: .microphoneSuspended) }
        case .workStop(let callID, let responseID):
            try container.encode("jarvis.voice.work.stop", forKey: .type)
            try container.encode(callID, forKey: .callId)
            try container.encode(responseID, forKey: .responseId)
        }
    }
}

/// Why the server refused a typed message. A refusal changes nothing on the server.
public enum VoiceTypedInputRejection: String, Equatable, Sendable {
    case invalid
    case notReady = "not_ready"
    case busy
    case unavailable
    case conflict
}

public enum VoiceTypedInputReceiptStatus: Equatable, Sendable {
    case accepted(messageID: String)
    case rejected(VoiceTypedInputRejection)
}

/// Why an accepted typed message will get no spoken reply. It is saved either way.
public enum VoiceReplyUnavailableReason: String, Equatable, Sendable {
    case timeout
    case ambiguous
}

/// What became of the Home message a Live call was opened with, said with Dan's first ask. `bound` is the ask handed over
/// with the message. `stale` and `unavailable` mean the message was not used for that ask and the model said nothing, so
/// the phone tells him: said alone, the ask was withheld before it was sent; said after `bound`, it was sent and got no
/// answer.
public enum VoiceHomeBriefingStatus: String, Equatable, Sendable {
    case bound
    case stale
    case unavailable
}

public enum VoiceServerMessage: Equatable, Sendable {
    case sessionReady(sessionID: UInt64, callSettings: VoiceCallSettings? = nil)
    case sessionEnded
    case sessionFailed(retryable: Bool, closeCode: Int)
    case activity(VoiceActivityState)
    case transcriptionCompleted(transcript: String, itemID: String, shareID: String? = nil)
    case responseCreated(responseID: String, delegationID: String?)
    case audioDelta(type: String, delta: String, responseID: String, eventID: String?)
    case transcriptionDelta(delta: String, itemID: String, eventID: String?)
    case assistantTranscriptDelta(delta: String, responseID: String, eventID: String?)
    case responseDone(responseID: String)
    case responseCancelled(responseID: String)
    case visualContext(itemID: String?, path: String, reason: String?)
    case screenContextUnavailable(itemID: String?, reason: String?)
    /// A tool started or finished on a delegated turn (#2323): an opaque id and how many tools still run after it.
    case toolStarted(toolCallID: String, running: Int)
    case toolFinished(toolCallID: String, running: Int)
    /// The call can take typed messages (#2498). Old servers never send it, so typing stays off for them.
    /// `acceptsMicrophoneSuspended` is true only when the relay sent exactly `true`; absent or anything else is false.
    case inputTextReady(maxChars: Int, interruptResponse: Bool, acceptsMicrophoneSuspended: Bool = false)
    case inputTextReceipt(clientMessageID: String, status: VoiceTypedInputReceiptStatus)
    case replyUnavailable(messageID: String, reason: VoiceReplyUnavailableReason)
    /// This connection's relay can stop one lookup on request (`jarvis.voice.control.ready`, sent after
    /// `input_text.ready`). It is separate from typed input and from Live, and old servers never send it.
    case workStopReady
    /// The lookups running now, replacing the earlier set; an empty list clears it.
    case workActive([VoiceWorkRef])
    case workStopResult(VoiceWorkStopResult)
    /// The Home message bound to a Live call, sent with the first ask only. Other calls never send it.
    case homeBriefing(VoiceHomeBriefingStatus)
    case unknown(type: String?, raw: String)

    public static func decode(_ raw: String) -> Self {
        let data = Data(raw.utf8)
        guard let object = (try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]))
                as? [String: Any],
              let type = object["type"] as? String else {
            return .unknown(type: nil, raw: raw)
        }

        switch type {
        case "jarvis.session.ready":
            guard let payload = try? JSONDecoder().decode(SessionReadyPayload.self, from: data),
                  payload.sessionID.value > 0 else {
                return .unknown(type: type, raw: raw)
            }
            return .sessionReady(sessionID: payload.sessionID.value, callSettings: VoiceCallSettings(ready: data))
        case "jarvis.session.ended":
            return .sessionEnded
        case "jarvis.session.failed":
            guard let payload = try? JSONDecoder().decode(SessionFailedPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .sessionFailed(retryable: payload.retryable, closeCode: payload.closeCode)
        case "jarvis.voice.activity":
            guard let payload = try? JSONDecoder().decode(ActivityPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .activity(payload.state)
        case "jarvis.voice.input_transcript.completed":
            guard let payload = try? JSONDecoder().decode(TranscriptionPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .transcriptionCompleted(transcript: payload.transcript, itemID: payload.itemID, shareID: payload.shareID)
        case "jarvis.voice.input_transcript.delta":
            guard let payload = try? JSONDecoder().decode(TranscriptionDeltaPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .transcriptionDelta(delta: payload.delta, itemID: payload.itemID, eventID: payload.eventID)
        case "jarvis.voice.response.started":
            guard let payload = try? JSONDecoder().decode(ResponseCreatedPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .responseCreated(responseID: payload.responseID, delegationID: payload.delegationID)
        case "jarvis.voice.audio.delta":
            guard let payload = try? JSONDecoder().decode(AudioDeltaPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .audioDelta(
                type: type,
                delta: payload.delta,
                responseID: payload.responseID,
                eventID: payload.eventID
            )
        case "jarvis.voice.output_transcript.delta":
            guard let payload = try? JSONDecoder().decode(TextDeltaPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .assistantTranscriptDelta(
                delta: payload.delta,
                responseID: payload.responseID,
                eventID: payload.eventID
            )
        case "jarvis.voice.response.completed":
            guard let payload = try? JSONDecoder().decode(ResponseCompletionPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .responseDone(responseID: payload.responseID)
        case "jarvis.voice.response.cancelled":
            guard let payload = try? JSONDecoder().decode(ResponseCompletionPayload.self, from: data) else {
                return .unknown(type: type, raw: raw)
            }
            return .responseCancelled(responseID: payload.responseID)
        case "jarvis.visual_context":
            guard let payload = try? JSONDecoder().decode(VisualContextPayload.self, from: data),
                  payload.visualPath == "image" || payload.visualPath == "caption" else {
                return .unknown(type: type, raw: raw)
            }
            return .visualContext(itemID: payload.itemID, path: payload.visualPath, reason: payload.visualReason)
        case "jarvis.screen.context.unavailable":
            let payload = try? JSONDecoder().decode(ScreenContextUnavailablePayload.self, from: data)
            return .screenContextUnavailable(itemID: payload?.itemID, reason: payload?.reason)
        case "jarvis.voice.tool.started", "jarvis.voice.tool.finished":
            // A tool event without its id or count is ignored like any unknown event, never guessed.
            guard let payload = try? JSONDecoder().decode(ToolActivityPayload.self, from: data),
                  !payload.toolCallId.isEmpty, payload.running >= 0 else {
                return .unknown(type: type, raw: raw)
            }
            return type == "jarvis.voice.tool.started"
                ? .toolStarted(toolCallID: payload.toolCallId, running: payload.running)
                : .toolFinished(toolCallID: payload.toolCallId, running: payload.running)
        case "jarvis.voice.input_text.ready":
            guard let payload = try? JSONDecoder().decode(InputTextReadyPayload.self, from: data),
                  payload.maxChars > 0 else {
                return .unknown(type: type, raw: raw)
            }
            return .inputTextReady(
                maxChars: payload.maxChars,
                interruptResponse: payload.interruptResponse == true,
                acceptsMicrophoneSuspended: payload.acceptsMicrophoneSuspended
            )
        case "jarvis.voice.input_text.receipt":
            guard let payload = try? JSONDecoder().decode(InputTextReceiptPayload.self, from: data),
                  !payload.clientMessageId.isEmpty else {
                return .unknown(type: type, raw: raw)
            }
            if payload.status == "accepted", let messageID = payload.messageId, !messageID.isEmpty {
                return .inputTextReceipt(clientMessageID: payload.clientMessageId, status: .accepted(messageID: messageID))
            }
            if payload.status == "rejected", let reason = payload.reason.flatMap(VoiceTypedInputRejection.init(rawValue:)) {
                return .inputTextReceipt(clientMessageID: payload.clientMessageId, status: .rejected(reason))
            }
            return .unknown(type: type, raw: raw)
        case "jarvis.voice.reply.unavailable":
            guard let payload = try? JSONDecoder().decode(ReplyUnavailablePayload.self, from: data),
                  !payload.messageId.isEmpty,
                  let reason = VoiceReplyUnavailableReason(rawValue: payload.reason) else {
                return .unknown(type: type, raw: raw)
            }
            return .replyUnavailable(messageID: payload.messageId, reason: reason)
        case "jarvis.voice.control.ready":
            return VoiceWorkWire.ready(object, data: data) ?? .unknown(type: type, raw: raw)
        case "jarvis.voice.work.active":
            return VoiceWorkWire.active(object) ?? .unknown(type: type, raw: raw)
        case "jarvis.voice.work.stop.result":
            return VoiceWorkWire.stopResult(object) ?? .unknown(type: type, raw: raw)
        case "jarvis.voice.home_briefing":
            guard let status = (object["status"] as? String).flatMap(VoiceHomeBriefingStatus.init(rawValue:)) else {
                return .unknown(type: type, raw: raw)
            }
            return .homeBriefing(status)
        default:
            return .unknown(type: type, raw: raw)
        }
    }

    public var eventID: String? {
        switch self {
        case .audioDelta(_, _, _, let eventID),
             .transcriptionDelta(_, _, let eventID),
             .assistantTranscriptDelta(_, _, let eventID):
            return eventID
        default:
            return nil
        }
    }
}

public enum VoiceProtocolError: Error, Equatable, Sendable {
    case invalidJSON
    case invalidToken
    case invalidState
    case invalidScreenContext
    case endFailed
    case endTimedOut
}

private struct SessionReadyPayload: Decodable {
    let sessionID: SessionID

    enum CodingKeys: String, CodingKey {
        case sessionID = "sessionId"
    }

}

private struct SessionFailedPayload: Decodable {
    let retryable: Bool
    let closeCode: Int
}

private struct ActivityPayload: Decodable {
    let state: VoiceActivityState
}

private struct SessionID: Decodable {
    let value: UInt64

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let number = try? container.decode(UInt64.self) {
            value = number
        } else {
            let string = try container.decode(String.self)
            guard let number = UInt64(string) else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "Invalid session id")
            }
            value = number
        }
    }
}

private struct TranscriptionPayload: Decodable {
    let transcript: String
    let itemID: String
    let shareID: String?

    enum CodingKeys: String, CodingKey {
        case transcript
        case itemID = "itemId"
        case shareID = "shareId"
    }
}

private struct TranscriptionDeltaPayload: Decodable {
    let delta: String
    let itemID: String
    let eventID: String?

    enum CodingKeys: String, CodingKey {
        case delta
        case itemID = "itemId"
        case eventID = "eventId"
    }
}

private struct ResponseCreatedPayload: Decodable {
    let responseID: String
    let delegationID: String?

    enum CodingKeys: String, CodingKey {
        case responseID = "responseId"
        case delegationID = "delegationId"
    }
}

private struct AudioDeltaPayload: Decodable {
    let delta: String
    let responseID: String
    let eventID: String?

    enum CodingKeys: String, CodingKey {
        case delta
        case responseID = "responseId"
        case eventID = "eventId"
    }
}

private struct TextDeltaPayload: Decodable {
    let delta: String
    let responseID: String
    let eventID: String?

    enum CodingKeys: String, CodingKey {
        case delta
        case responseID = "responseId"
        case eventID = "eventId"
    }
}

private struct ResponseCompletionPayload: Decodable {
    let responseID: String

    enum CodingKeys: String, CodingKey {
        case responseID = "responseId"
    }
}

private struct VisualContextPayload: Decodable {
    let itemID: String?
    let visualPath: String
    let visualReason: String?

    enum CodingKeys: String, CodingKey {
        case itemID = "itemId"
        case visualPath
        case visualReason
    }
}

private struct ScreenContextUnavailablePayload: Decodable {
    let itemID: String?
    let reason: String?

    enum CodingKeys: String, CodingKey {
        case itemID = "itemId"
        case reason
    }
}

private struct ToolActivityPayload: Decodable {
    let toolCallId: String
    let running: Int
}

private struct InputTextReadyPayload: Decodable {
    let maxChars: Int
    let interruptResponse: Bool?
    let acceptsMicrophoneSuspended: Bool

    private enum CodingKeys: String, CodingKey {
        case maxChars, interruptResponse, acceptsMicrophoneSuspended
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        maxChars = try container.decode(Int.self, forKey: .maxChars)
        interruptResponse = try container.decodeIfPresent(Bool.self, forKey: .interruptResponse)
        // A malformed capability is ignored and never turns typing off.
        acceptsMicrophoneSuspended = ((try? container.decodeIfPresent(Bool.self, forKey: .acceptsMicrophoneSuspended)) ?? nil) == true
    }
}

private struct InputTextReceiptPayload: Decodable {
    let clientMessageId: String
    let status: String
    let messageId: String?
    let reason: String?
}

private struct ReplyUnavailablePayload: Decodable {
    let messageId: String
    let reason: String
}
