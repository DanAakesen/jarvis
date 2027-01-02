/// Where the reader was in the transcript: a message row and where its top stood against the transcript's top edge
/// (negative when the row began above it). Kept for the signed-in session, so a rebuilt transcript returns there.
public struct ChatReadingPlace: Equatable, Sendable {
    public let messageID: String
    public let top: Double

    public init(messageID: String, top: Double) {
        self.messageID = messageID
        self.top = top
    }

    /// How much further the transcript must scroll so the row's top, now at `currentTop`, returns to `top`.
    public func correction(currentTop: Double) -> Double { currentTop - top }
}

/// The message rows on screen and where their tops are. Written on scroll frames, so it is not observed.
@MainActor
public final class ChatRowPositions {
    private var tops: [String: Double] = [:]
    private var shown: Set<String> = []

    public init() {}

    public func appeared(_ id: String) { shown.insert(id) }
    public func disappeared(_ id: String) { shown.remove(id) }
    public func moved(_ id: String, top: Double) { tops[id] = top }
    public func top(of id: String) -> Double? { tops[id] }

    /// The row crossing the transcript's top edge, or else the first one below it. Nil while no row is measured.
    public var readingPlace: ChatReadingPlace? {
        let measured = shown.compactMap { id in tops[id].map { ChatReadingPlace(messageID: id, top: $0) } }
        return measured.filter { $0.top <= 0 }.max { $0.top < $1.top }
            ?? measured.min { $0.top < $1.top }
    }
}
