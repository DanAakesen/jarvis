import Foundation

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

/// One window of the check: from Dan's send or speech to the next one, or to the moment Dan asked to see it.
public struct LiveAudioReply: Equatable, Sendable {
    public let number: Int
    public let typed: Bool
    /// The reply's words arrived. They travel apart from the audio, so this says nothing about sound.
    public fileprivate(set) var hasText = false
    fileprivate var opening: LiveAudioSample?
    fileprivate var atText: LiveAudioSample?
    fileprivate var closing: LiveAudioSample?

    fileprivate init(number: Int, typed: Bool) {
        self.number = number
        self.typed = typed
    }

    private var samples: [LiveAudioSample] { [opening, atText, closing].compactMap { $0 } }

    /// The output kinds seen in the window, in order, with a repeat left out.
    public var routes: [[LiveAudioRoute]] {
        samples.map(\.routes).reduce(into: []) { seen, routes in
            if seen.last != routes { seen.append(routes) }
        }
    }

    public var unitStopped: Bool { samples.contains { !$0.unitRunning } }
    public var packets: Int? { added(fromZero: true) { $0.packets.map(Double.init) }.map { Int($0) } }
    public var decodedSeconds: Double? { added(fromZero: true, \.decodedSeconds) }
    public var energy: Double? { added(fromZero: true, \.energy) }
    public var unitSeconds: Double? { added(fromZero: false, \.unitSeconds) }

    /// How much a total grew over the window, or nil when an end is missing or the total started over.
    private func added(fromZero: Bool, _ value: (LiveAudioSample) -> Double?) -> Double? {
        guard let opening, let closing, let last = value(closing),
              let first = value(opening) ?? (fromZero && !opening.hasIncoming ? 0 : nil), last >= first
        else { return nil }
        return last - first
    }
}

/// What the phone saw of the call's audio around each reply, to find where a silent one is lost: whether audio arrived,
/// was handed to playout, had any loudness and reached the running audio unit, and to which kind of output. None of it
/// shows that Dan heard anything. The first window and the latest few are kept, in memory, for one call.
public struct LiveAudioCheck: Equatable, Sendable {
    public static let recentLimit = 3

    enum Moment: Sendable { case opening, text, closing }

    public private(set) var replies: [LiveAudioReply] = []
    private var opened = 0

    public init() {}

    var latest: Int? { replies.last?.number }

    mutating func typedSend() -> Int { open(typed: true) }

    /// Dan's speech opens a window once the last one has had its reply. Nil when it belongs to the open one.
    mutating func danSpoke() -> Int? {
        if let last = replies.last, !last.hasText { return nil }
        return open(typed: false)
    }

    /// The first words of the open window's reply. Nil for later ones, and before any window.
    mutating func jarvisSpoke() -> Int? {
        guard let index = replies.indices.last, !replies[index].hasText else { return nil }
        replies[index].hasText = true
        return replies[index].number
    }

    /// Files a reading under its window. A window's opening reading also closes the one before it.
    mutating func record(_ sample: LiveAudioSample, number: Int, moment: Moment) {
        for index in replies.indices {
            if replies[index].number == number {
                switch moment {
                case .opening: replies[index].opening = sample
                case .text: replies[index].atText = sample
                case .closing: replies[index].closing = sample
                }
            } else if moment == .opening, replies[index].number == number - 1 {
                replies[index].closing = sample
            }
        }
    }

    private mutating func open(typed: Bool) -> Int {
        opened += 1
        replies.append(LiveAudioReply(number: opened, typed: typed))
        if replies.count > Self.recentLimit + 1 { replies.remove(at: 1) }
        return opened
    }
}
