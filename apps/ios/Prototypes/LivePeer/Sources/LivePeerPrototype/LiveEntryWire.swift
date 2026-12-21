import Foundation
import JarvisCore

// The `/voice/live` entry as the host serves it (apps/backend/src/voice/live-entry.ts and live-entry-client.testkit.ts at
// b02dbd236; its entry, typed and end frames are unchanged since c74e7717c, which stored a typed press as kind `turn`,
// where b02dbd236 stores it as `voice` through `saveVoicePress`). One authenticated socket carries the whole call: the
// entry frame, the offer, `ready`, the closed controls,
// the broker's frames, Dan's typed text and End. Nothing here reads a secret; the token only ever travels in the
// `jarvis.auth.<token>` subprotocol of the opening request, like `/voice`.

public enum LiveEntryError: Error, Equatable, Sendable {
    case invalidBaseURL
    /// A token the subprotocol cannot carry. The message never repeats it.
    case invalidToken
    /// A token the subprotocol cannot carry, a token provider that failed, or a base URL Voice would refuse. Never carries
    /// the cause: it may name the token.
    case localFailure
    /// A frame the entry does not speak, or one over the inbound cap. Never carries the frame.
    case malformedFrame
    case frameTooLarge
}

/// The URL and the opening subprotocols for `/voice/live`. The base URL rules and the scope are `/voice`'s own
/// (`VoiceEndpoint`), so Live cannot be reached by a route Voice would refuse; Live only appends `/live`.
public enum LiveEntryEndpoint {
    public static let tokenSubprotocolPrefix = "jarvis.auth."

    public static func url(baseURL: URL) throws -> URL {
        let voice = try VoiceEndpoint.url(baseURL: baseURL)
        guard var components = URLComponents(url: voice, resolvingAgainstBaseURL: false), components.path.hasSuffix("/voice") else {
            throw LiveEntryError.invalidBaseURL
        }
        components.path += "/live"
        guard let url = components.url else { throw LiveEntryError.invalidBaseURL }
        return url
    }

    /// The same two subprotocols as `/voice`. The token is checked against the subprotocol token grammar here, so a
    /// character that would break the header (or smuggle another protocol) never leaves the phone.
    public static func subprotocols(token: String) throws -> [String] {
        guard token.range(of: #"^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,2048}$"#, options: .regularExpression) != nil else {
            throw LiveEntryError.invalidToken
        }
        return [VoiceEndpoint.subprotocol, tokenSubprotocolPrefix + token]
    }
}

public enum LiveEntryRefusal: String, Equatable, Sendable { case denied, fallback }

/// What a frame on the entry socket is. A broker frame and a typed frame are the same shapes the session already reads.
public enum LiveEntryFrame: Equatable, Sendable {
    /// First frame of every socket. Nothing is minted until the offer.
    case entry(scope: String, maxSdpChars: Int)
    case ready(LiveReady)
    /// `denied` leaves the entry open for a corrected offer; `fallback` means no Live exists for this call.
    case refused(LiveEntryRefusal, reason: LiveCode)
    /// The host stopped the call and is closing the socket. The ids are absent when nothing had been minted yet.
    case ended(reason: LiveCode, jarvisSessionId: String?, grantId: String?)
    case broker(LiveServerFrame)
    case typed(VoiceServerMessage)
    /// A type this build does not read. Skipped, never an error: a newer host may send more.
    case ignored(type: String)
}

enum LiveEntryWire {
    /// The host's own cap (`1009` above it). A larger inbound frame is refused before it is parsed.
    static let maxInboundBytes = 262_144
    static let maxOfferCharacters = LiveOfferShape.maxCharacters

    static func decode(_ raw: String) throws -> LiveEntryFrame {
        guard raw.utf8.count <= maxInboundBytes else { throw LiveEntryError.frameTooLarge }
        guard let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = object["type"] as? String
        else { throw LiveEntryError.malformedFrame }

        switch type {
        case "jarvis.live.entry":
            guard object["experimental"] as? Bool == true,
                  let scope = object["scope"] as? String,
                  let max = object["maxSdpChars"] as? Int, (1...maxOfferCharacters).contains(max)
            else { throw LiveEntryError.malformedFrame }
            return .entry(scope: scope, maxSdpChars: max)
        case "jarvis.live.ready":
            guard let session = object["jarvisSessionId"] as? String, !session.isEmpty,
                  let grant = object["grantId"] as? String, !grant.isEmpty,
                  let epoch = object["epoch"] as? Int, epoch >= 1,
                  let answer = object["sdpAnswer"] as? String, !answer.isEmpty,
                  let video = object["video"] as? Bool
            else { throw LiveEntryError.malformedFrame }
            return .ready(LiveReady(jarvisSessionId: session, grantId: grant, epoch: epoch, sdpAnswer: answer, video: video))
        case "jarvis.live.refused":
            guard let status = (object["status"] as? String).flatMap(LiveEntryRefusal.init(rawValue:)),
                  let reason = object["reason"] as? String
            else { throw LiveEntryError.malformedFrame }
            return .refused(status, reason: LiveCode(rawValue: reason))
        case "jarvis.live.ended":
            guard let reason = object["reason"] as? String else { throw LiveEntryError.malformedFrame }
            return .ended(
                reason: LiveCode(rawValue: reason),
                jarvisSessionId: object["jarvisSessionId"] as? String,
                grantId: object["grantId"] as? String)
        case _ where type.hasPrefix("jarvis.voice."):
            let message = VoiceServerMessage.decode(raw)
            if case .unknown = message { return .ignored(type: type) }
            return .typed(message)
        case _ where type.hasPrefix("jarvis.live."):
            // A broker frame names its session, grant and epoch; one that does not is never trusted (it stays ignored).
            guard let frame = try? JSONDecoder().decode(LiveServerFrame.self, from: data) else { return .ignored(type: type) }
            if case .unrecognised = frame.event { return .ignored(type: type) }
            return .broker(frame)
        default:
            return .ignored(type: type)
        }
    }

    static func offer(_ sdp: String) throws -> String {
        try json(["type": "jarvis.live.offer", "sdp": sdp])
    }

    /// End at any moment, including before `ready`. The only key is `type`.
    static func end() -> String { #"{"type":"jarvis.live.end"}"# }

    static func control(_ frame: LiveControlFrame) throws -> String {
        let data = try JSONEncoder().encode(frame)
        guard let text = String(data: data, encoding: .utf8) else { throw LiveEntryError.malformedFrame }
        return text
    }

    private static func json(_ value: [String: String]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        guard let text = String(data: data, encoding: .utf8) else { throw LiveEntryError.malformedFrame }
        return text
    }
}
