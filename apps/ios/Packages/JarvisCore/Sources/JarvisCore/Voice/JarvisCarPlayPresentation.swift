import Foundation

public enum JarvisCarPlayPresentation {
    public static func indicator(
        state: VoiceSessionState, connection: VoiceConnectionPresentationState,
        starting: Bool, muted: Bool, audioReady: Bool, signInRequired: Bool, microphoneDenied: Bool
    ) -> String {
        if microphoneDenied { return "Microphone unavailable" }
        if signInRequired { return "Sign-in required" }
        if state == .ended || state == .idle { return starting ? "Connecting" : "Ended" }
        if connection == .lost { return "Voice unavailable" }
        if connection == .retrying { return "Reconnecting" }
        switch state {
        case .connecting: return "Connecting"
        case .failed: return "Voice unavailable"
        case .reconnecting: return "Reconnecting"
        case .thinking, .listening, .speaking:
            if muted { return "Muted" }
            if state == .thinking { return "Thinking" }
            if state == .speaking { return "Speaking" }
            return audioReady ? "Listening" : "Connecting"
        case .idle, .ended: return "Ended"
        }
    }

    /// Vault due dates and the list's "today" use the same ISO calendar day.
    public static func taskDeadline(date: String?, time: String?, today: String?) -> String? {
        guard let date, !date.isEmpty else { return nil }
        let label: String
        if date == today { label = "Due today" }
        else if let day = JarvisInsightsDates.date(fromDayKey: date) {
            let tomorrow = today.flatMap(JarvisInsightsDates.date(fromDayKey:)).flatMap {
                JarvisInsightsDates.calendar.date(byAdding: .day, value: 1, to: $0)
            }
            if day == tomorrow { label = "Due tomorrow" }
            else {
                let template = today?.prefix(4) == date.prefix(4) ? "dMMM" : "dMMMyyyy"
                let formatted = JarvisInsightsDates.template(day, template, language: .default)
                label = (today.map { date < $0 } == true ? "Overdue · " : "Due ") + formatted
            }
        } else { label = "Due " + date }
        return [label, time].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Show the body under its own note row, keeping the excerpt readable on narrow screens.
    public static func noteExcerpt(_ markdown: String) -> [String] {
        let body = JarvisNoteParts(markdown).body.trimmingCharacters(in: .whitespacesAndNewlines)
        let excerpt = JarvisMarkdownBlock.parse(String(body.prefix(400))).map { block in
            if let table = block.table {
                return table.rows.map { $0.joined(separator: " · ") }.joined(separator: "\n")
            }
            return block.text
        }.joined(separator: "\n")
        let prose = excerpt.split(whereSeparator: \.isNewline).map { line in
            String(line)
                .replacingOccurrences(of: #"^\s{0,3}#{1,6}\s+"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"\[([^\]]+)\]\([^)]*\)"#, with: "$1", options: .regularExpression)
                .replacingOccurrences(of: #"(?<!\w)(\*{1,3}|_{1,3}|==|~~|`+)(?=\S)(.+?)\1(?!\w)"#,
                                      with: "$2", options: .regularExpression)
        }.joined(separator: " ")
        var lines: [String] = []
        var line = ""
        for word in prose.split(whereSeparator: { $0.isWhitespace }) {
            if !line.isEmpty, line.count + word.count + 1 > 42 {
                lines.append(line)
                line = ""
            }
            line += (line.isEmpty ? "" : " ") + String(word)
        }
        if !line.isEmpty { lines.append(line) }
        if body.count > 400, !lines.isEmpty { lines[lines.count - 1] += "…" }
        return lines.isEmpty ? ["Empty note"] : lines
    }
}
