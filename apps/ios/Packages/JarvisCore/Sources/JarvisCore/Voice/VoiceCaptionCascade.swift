import Foundation

/// The camera captions are drawn as individual lines, so each can drop in on its own.
public enum VoiceCaptionLines {
    public struct Line: Equatable, Sendable {
        public let text: String
        /// The positions of this line's words in the whole caption.
        public let words: Range<Int>

        public init(text: String, words: Range<Int>) {
            self.text = text
            self.words = words
        }
    }

    /// Greedy word wrap that drops no word. A word wider than a line gets its own line, where the view wraps it again.
    public static func wrap(_ text: String, maximumWidth: Double, measure: (String) -> Double) -> [Line] {
        var lines: [Line] = []
        var wordCount = 0
        for paragraph in text.split(whereSeparator: \.isNewline) {
            var current = ""
            var start = wordCount
            for word in paragraph.split(whereSeparator: \.isWhitespace) {
                let candidate = current.isEmpty ? String(word) : current + " " + word
                if current.isEmpty || maximumWidth <= 0 || measure(candidate) <= maximumWidth {
                    current = candidate
                } else {
                    lines.append(Line(text: current, words: start..<wordCount))
                    current = String(word)
                    start = wordCount
                }
                wordCount += 1
            }
            if !current.isEmpty { lines.append(Line(text: current, words: start..<wordCount)) }
        }
        return lines
    }
}

/// Which caption words have already dropped in. It counts words, not lines, so a partial transcript update, another
/// line width, or a switch between the small and full preview never plays shown words again.
public struct VoiceCaptionCascade: Equatable, Sendable {
    public static let stagger = 0.46
    public static let maximumDelay = 1.38

    private var shownWords: [String: Int] = [:]
    private var lastStart: Double?

    public init() {}

    public func isShown(_ entry: VoiceCaptionEntry, line: VoiceCaptionLines.Line) -> Bool {
        line.words.lowerBound < shownWords[key(entry), default: 0]
    }

    /// The seconds before a new line starts to drop in, or nil when its words were shown before. `now` is any
    /// monotonic clock in seconds.
    public mutating func show(_ entry: VoiceCaptionEntry, line: VoiceCaptionLines.Line, now: Double) -> Double? {
        let wasShown = isShown(entry, line: line)
        shownWords[key(entry)] = max(shownWords[key(entry), default: 0], line.words.upperBound)
        guard !wasShown else { return nil }
        let start = lastStart.map { max(now, $0 + Self.stagger) } ?? now
        let delay = min(start - now, Self.maximumDelay)
        lastStart = now + delay
        return delay
    }

    /// Captions off: they drop in again when they come back.
    public mutating func reset() {
        shownWords = [:]
        lastStart = nil
    }

    private func key(_ entry: VoiceCaptionEntry) -> String {
        "\(entry.speaker.rawValue)|\(entry.id)"
    }
}
