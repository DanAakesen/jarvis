import Foundation
import JarvisCore

// The `/voice/live` entry as the host serves it (apps/backend/src/voice/live-entry.ts and live-entry-client.testkit.ts at
// b02dbd236; its entry, typed and end frames are unchanged since c74e7717c, which stored a typed press as kind `turn`,
// where b02dbd236 stores it as `voice` through `saveVoicePress`). The entry's `shares` and the offer's `share` follow
// 07fb91b4b (backend #2691, under review); the entry's `reserveVideo` and the offer's `reserveVideo` follow 5a0e48aaa.
// One authenticated socket carries the whole call: the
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
    /// First frame of every socket. Nothing is minted until the offer. `shares` are the sources the host will take as Dan's
    /// declaration on an offer; a host that does not send it is an older one, and its offer never carries a `share`.
    /// `reservesVideo` says the host takes `reserveVideo` on an offer (a video section kept with nothing shared); a host
    /// that does not send it would end the entry on that key, so the phone never writes it there.
    /// `homeBriefing` is the same for `homeBriefingRef` (`homeBriefingVersion: 1`): a host that can look up a Home message.
    /// `onlyIfIdle` says the host can start a call only when no other one runs, when an offer asks it to; a host that does
    /// not send it would end the entry on that key.
    case entry(
        scope: String, maxSdpChars: Int, shares: Set<LiveShareSource>, reservesVideo: Bool, homeBriefing: Bool = false,
        onlyIfIdle: Bool = false)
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
            // Only the two sources this build knows count; anything else the host lists is not something this phone can declare.
            let shares = (object["shares"] as? [String] ?? []).compactMap(LiveShareSource.init(rawValue:))
            return .entry(
                scope: scope, maxSdpChars: max, shares: Set(shares), reservesVideo: object["reserveVideo"] as? Bool == true,
                homeBriefing: object["homeBriefingVersion"] as? Int == 1, onlyIfIdle: object["onlyIfIdle"] as? Bool == true)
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

    /// `share` is the one source Dan is sharing on this offer, and the only place the host reads that consent from. It is
    /// left out for an audio-only offer and for a host that did not advertise it. `reserveVideo` keeps a send-only video
    /// section with nothing shared and no consent; it is a JSON boolean (the host refuses any other type) and is written
    /// only when true and only to a host whose entry advertised it. `homeBriefing` names the one Home message to discuss
    /// by id and revision (never its text); it is written only to a host that advertised `homeBriefingVersion: 1`, and
    /// only on the first offer of an entry socket (the client decides that), because the host ends the entry when a
    /// later offer changes or adds it. `onlyIfIdle` goes only with `resume` and only to a host that advertised it.
    static func offer(
        _ sdp: String, share: LiveShareSource? = nil, reserveVideo: Bool = false, homeBriefing: JarvisHomeBriefingRef? = nil,
        resume: String? = nil, onlyIfIdle: Bool = false
    ) throws -> String {
        var fields: [String: Any] = ["type": "jarvis.live.offer", "sdp": sdp]
        if let resume { fields["jarvisSessionId"] = resume }
        if onlyIfIdle { fields["onlyIfIdle"] = true }
        if let share { fields["share"] = share.rawValue }
        if reserveVideo { fields["reserveVideo"] = true }
        if let homeBriefing { fields["homeBriefingRef"] = ["id": homeBriefing.id, "revision": homeBriefing.revision] }
        return try json(fields)
    }

    /// The host's token grammar for a Home message id or revision: 1 to 128 UTF-16 units, nothing to trim at either end,
    /// and no control or line and paragraph separator characters. A reference outside it is never sent.
    static func isValid(_ ref: JarvisHomeBriefingRef) -> Bool {
        isToken(ref.id) && isToken(ref.revision)
    }

    private static func isToken(_ value: String) -> Bool {
        guard (1...128).contains(value.utf16.count),
              let first = value.unicodeScalars.first, let last = value.unicodeScalars.last,
              !isEdgeSpace(first), !isEdgeSpace(last) else { return false }
        return value.unicodeScalars.allSatisfy {
            switch $0.properties.generalCategory {
            case .control, .lineSeparator, .paragraphSeparator: return false
            default: return true
            }
        }
    }

    private static func isEdgeSpace(_ scalar: Unicode.Scalar) -> Bool {
        scalar == "\u{FEFF}" || CharacterSet.whitespacesAndNewlines.contains(scalar)
    }

    /// End at any moment, including before `ready`. The only key is `type`.
    static func end() -> String { #"{"type":"jarvis.live.end"}"# }

    static func control(_ frame: LiveControlFrame) throws -> String {
        let data = try JSONEncoder().encode(frame)
        guard let text = String(data: data, encoding: .utf8) else { throw LiveEntryError.malformedFrame }
        return text
    }

    private static func json(_ value: [String: Any]) throws -> String {
        let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        guard let text = String(data: data, encoding: .utf8) else { throw LiveEntryError.malformedFrame }
        return text
    }
}
