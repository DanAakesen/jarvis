import Foundation
import JarvisCore

/// The kind of output the call plays to. A port type only, never a device's name.
public enum LiveAudioRoute: Equatable, Sendable {
    case earpiece, speaker, headphones, bluetoothCall, bluetoothMedia, car, usb, other
}

/// The call's audio totals at one moment, from the library's statistics. Counts and output kinds only: never audio, a
/// name or anything said. A total the report did not carry is nil, which is not zero.
public struct LiveAudioSample: Equatable, Sendable {
    public var routes: [LiveAudioRoute]
    public var unitRunning: Bool
    /// The report had an incoming audio stream. Before one exists its totals are zero.
    public var hasIncoming: Bool
    /// Audio packets that arrived (`inbound-rtp`, `packetsReceived`): receipt, not sound.
    public var packets: Int?
    /// Seconds of audio the receive side handed to playout (`inbound-rtp`, `totalSamplesDuration`).
    public var decodedSeconds: Double?
    /// The accumulated loudness of that audio (`inbound-rtp`, `totalAudioEnergy`). It stays near zero through silence.
    public var energy: Double?
    /// Seconds of audio the iOS audio unit asked for (`media-playout`, `totalSamplesDuration`).
    public var unitSeconds: Double?

    public init(records: [LiveStatsRecord], routes: [LiveAudioRoute], unitRunning: Bool) {
        let incoming = records.filter { $0.type == "inbound-rtp" && $0.kind == "audio" }
        func total(_ records: [LiveStatsRecord], _ key: String) -> Double? {
            let values = records.compactMap { $0.numbers[key] }.filter { $0.isFinite && $0 >= 0 }
            return values.isEmpty ? nil : values.reduce(0, +)
        }
        self.routes = routes
        self.unitRunning = unitRunning
        hasIncoming = !incoming.isEmpty
        packets = total(incoming, "packetsReceived").map { Int($0) }
        decodedSeconds = total(incoming, "totalSamplesDuration")
        energy = total(incoming, "totalAudioEnergy")
        unitSeconds = total(records.filter { $0.type == "media-playout" }, "totalSamplesDuration")
    }
}

/// One window of the check: from what prompted a reply of Jarvis's to what prompted the next, or to the moment Dan asked
/// to see it. The first window counts from the call's start.
public struct LiveAudioReply: Equatable, Sendable {
    public enum Start: Equatable, Sendable { case call, typed, spoken, pause }

    public let number: Int
    public let start: Start
    /// The reply's words arrived. They travel apart from the audio, so this says nothing about sound.
    public fileprivate(set) var hasText = false
    fileprivate let id: Int
    fileprivate var opening: LiveAudioSample?
    fileprivate var atText: LiveAudioSample?
    fileprivate var closing: LiveAudioSample?

    fileprivate init(number: Int, id: Int, start: Start, opening: LiveAudioSample? = nil, hasText: Bool = false) {
        self.number = number
        self.id = id
        self.start = start
        self.opening = opening
        self.hasText = hasText
    }

    private var samples: [LiveAudioSample] { [opening, atText, closing].compactMap { $0 } }

    /// The output kinds seen in the window, in order, with a repeat left out.
    public var routes: [[LiveAudioRoute]] {
        samples.map(\.routes).reduce(into: []) { seen, routes in
            if seen.last != routes { seen.append(routes) }
        }
    }

    public var unitStopped: Bool { samples.contains { !$0.unitRunning } }
    public var packets: Int? { added(incoming: true) { $0.packets.map(Double.init) }.map { Int($0) } }
    public var decodedSeconds: Double? { added(incoming: true, \.decodedSeconds) }
    public var energy: Double? { added(incoming: true, \.energy) }
    public var unitSeconds: Double? { added(incoming: false, \.unitSeconds) }

    /// How much a total grew over the window, or nil when an end is missing or the total started over.
    private func added(incoming: Bool, _ value: (LiveAudioSample) -> Double?) -> Double? {
        guard let closing, let last = value(closing) else { return nil }
        // A call's totals start at zero, so the first window needs no opening reading.
        if number == 1 { return last }
        guard let opening, let first = value(opening) ?? (incoming && !opening.hasIncoming ? 0 : nil), last >= first
        else { return nil }
        return last - first
    }
}

/// What the phone saw of the call's audio around each reply, to find where a silent one is lost: whether audio arrived,
/// was handed to playout, had any loudness and reached the running audio unit, and to which kind of output. None of it
/// shows that Dan heard anything. A new window needs a new reply from Jarvis by the captions' turn rule, so words of
/// Dan's alone (a late transcript, an "mm-hm") never cut one short. The first window and the latest few are kept, in
/// memory, for one call.
public struct LiveAudioCheck: Equatable, Sendable {
    public static let recentLimit = 3

    enum Slot: Equatable, Sendable { case opening(Int), text(Int), closing(Int) }

    /// Something of Dan's that Jarvis's next reply may answer, with the totals as it began.
    private struct Pending: Equatable, Sendable {
        let id: Int
        let start: LiveAudioReply.Start
        var endMs: Double?
        var reading: LiveAudioSample?
    }

    public private(set) var replies: [LiveAudioReply] = []
    private var pending: Pending?
    private var jarvisEndMs: Double?
    private var lastID = 0

    public init() {}

    var latest: Int? { replies.last?.id }

    private var jarvisHasSpoken: Bool { replies.last?.hasText ?? false }

    mutating func typedSend() -> Slot? {
        guard jarvisHasSpoken else {
            openFirst()
            return nil
        }
        return hold(.typed, endMs: nil)
    }

    /// A transcript fragment. Returns where to file a reading of the totals, when one is due.
    mutating func heard(_ fragment: LiveTranscriptFragment) -> Slot? {
        guard !fragment.delta.allSatisfy(\.isWhitespace) else { return nil }
        switch fragment.speaker {
        case .dan: return danSaid(fragment)
        case .jarvis: return jarvisSaid(fragment)
        }
    }

    /// Files a reading. A window's opening reading also closes the one before it.
    mutating func record(_ sample: LiveAudioSample, _ slot: Slot) {
        switch slot {
        case let .opening(id):
            if pending?.id == id {
                pending?.reading = sample
            } else if let index = index(of: id) {
                replies[index].opening = sample
                if index > 0, replies[index - 1].number == replies[index].number - 1 { replies[index - 1].closing = sample }
            }
        case let .text(id):
            if let index = index(of: id) { replies[index].atText = sample }
        case let .closing(id):
            if let index = index(of: id) { replies[index].closing = sample }
        }
    }

    private mutating func danSaid(_ fragment: LiveTranscriptFragment) -> Slot? {
        guard jarvisHasSpoken else {
            openFirst()
            return nil
        }
        // A late transcript, or words said over Jarvis: his next reply does not answer them.
        if let start = fragment.startMs, let end = jarvisEndMs, start < end { return nil }
        if let pending,
           !LiveCaptions.startsNewTurn(startMs: fragment.startMs, afterMs: pending.endMs, otherSpoke: false) {
            self.pending?.endMs = fragment.endMs ?? pending.endMs
            return nil
        }
        return hold(.spoken, endMs: fragment.endMs)
    }

    private mutating func jarvisSaid(_ fragment: LiveTranscriptFragment) -> Slot? {
        let previousEndMs = jarvisEndMs
        if let end = fragment.endMs { jarvisEndMs = max(end, previousEndMs ?? end) }
        // Whatever Dan did before these words is behind them now, as it is for the captions.
        let prompt = pending
        pending = nil
        guard jarvisHasSpoken else {
            openFirst()
            replies[0].hasText = true
            return .text(replies[0].id)
        }
        guard LiveCaptions.startsNewTurn(startMs: fragment.startMs, afterMs: previousEndMs, otherSpoke: prompt != nil)
        else { return nil }
        if let prompt {
            append(id: prompt.id, start: prompt.start, opening: prompt.reading)
            return .text(prompt.id)
        }
        lastID += 1
        append(id: lastID, start: .pause, opening: nil)
        return .opening(lastID)
    }

    private func index(of id: Int) -> Int? { replies.firstIndex { $0.id == id } }

    private mutating func openFirst() {
        guard replies.isEmpty else { return }
        lastID += 1
        replies.append(LiveAudioReply(number: 1, id: lastID, start: .call))
    }

    private mutating func hold(_ start: LiveAudioReply.Start, endMs: Double?) -> Slot {
        lastID += 1
        pending = Pending(id: lastID, start: start, endMs: endMs)
        return .opening(lastID)
    }

    private mutating func append(id: Int, start: LiveAudioReply.Start, opening: LiveAudioSample?) {
        let last = replies.count - 1
        replies[last].closing = opening
        replies.append(LiveAudioReply(
            number: replies[last].number + 1, id: id, start: start, opening: opening, hasText: true))
        if replies.count > Self.recentLimit + 1 { replies.remove(at: 1) }
    }
}
