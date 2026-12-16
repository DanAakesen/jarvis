import Foundation

/// One numbered line of a code view, ready to draw.
public struct GeneratedCodeLine: Equatable, Sendable, Identifiable {
    public let number: Int
    public let text: String
    public let isHighlighted: Bool

    public var id: Int { number }
}

extension GeneratedCodeData {
    /// The lines to show. The backend escapes the text for the web (`&`, `<`, `>`, `"`, `'`); this turns those
    /// entities back into the characters they stand for. Lines count up from `startLine`; a highlight range names
    /// line numbers in that same numbering.
    public var displayLines: [GeneratedCodeLine] {
        let first = max(startLine ?? 1, 1)
        // Swift treats "\r\n" as one character, so line endings are made "\n" first, as the validator counts them.
        let text = Self.unescaped(content)
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var rows = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        if rows.last == "" { rows.removeLast() }
        return rows.enumerated().map { offset, text in
            let number = first + offset
            let highlighted = (highlight ?? []).contains { number >= $0.from && number <= $0.to }
            return GeneratedCodeLine(number: number, text: text, isHighlighted: highlighted)
        }
    }

    /// Repository, path and ref on one line, e.g. `owner/repo · src/app.ts · abc123`.
    public var location: String {
        [repo, path, ref].compactMap { $0 }.filter { !$0.isEmpty }.map(Self.unescaped).joined(separator: " · ")
    }

    private static func unescaped(_ value: String) -> String {
        value
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&amp;", with: "&")
    }
}

extension ChatBlockForecast {
    /// Every value of the forecast as label and value pairs, for "View data". A value the source did not give
    /// reads as `missing`.
    public func dataRows(
        labels: ForecastDataLabels,
        dateText: String,
        locale: Locale,
        missing: String
    ) -> [[String]] {
        func temperature(_ value: Double?) -> String {
            value.map { ChatBlockFormatting.value($0, unit: "°C", locale: locale) } ?? missing
        }
        return [
            [labels.place, place],
            [labels.date, dateText],
            [labels.conditions, conditions],
            [labels.high, temperature(highC)],
            [labels.low, temperature(lowC)],
            [labels.rainChance, rainChancePercent.map { ChatBlockFormatting.value($0, unit: "%", locale: locale) } ?? missing],
        ]
    }
}

/// The row labels of a forecast's data table.
public struct ForecastDataLabels: Equatable, Sendable {
    public let place: String
    public let date: String
    public let conditions: String
    public let high: String
    public let low: String
    public let rainChance: String

    public init(place: String, date: String, conditions: String, high: String, low: String, rainChance: String) {
        self.place = place
        self.date = date
        self.conditions = conditions
        self.high = high
        self.low = low
        self.rainChance = rainChance
    }
}

/// The in-app routes the generated-view contract allows an `open-route` action to name.
public enum GeneratedViewRoute: Equatable, Sendable {
    case home
    case usage
    case settings
    case factoryTask(String)
    case factoryProject
    case factoryRelease

    /// `nil` for a route the contract does not allow.
    public init?(route: String) {
        let path = route.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? route
        switch path {
        case "/": self = .home
        case "/usage": self = .usage
        case "/settings": self = .settings
        default:
            let parts = path.split(separator: "/").map(String.init)
            guard path.hasPrefix("/"), parts.count == 3, parts[0] == "factory", !parts[2].isEmpty, parts[2].count <= 19,
                  parts[2].allSatisfy({ $0.isASCII && $0.isNumber }), parts[2].first != "0" else { return nil }
            switch parts[1] {
            case "tasks": self = .factoryTask(parts[2])
            case "projects": self = .factoryProject
            case "releases": self = .factoryRelease
            default: return nil
            }
        }
    }
}

extension GeneratedView {
    /// A text view that is only sentences, so a window adds nothing to it. Dan: plain prose never opens a Voice or Chat
    /// window; it is said or given as an ordinary answer. Every other view is still shown, and so is a text view that
    /// carries one of the signals the server already sends for a result (#2498):
    /// - a typed source status other than complete: work under way (Browser task progress), a partial or unavailable
    ///   result, which an update keeps current;
    /// - an action, or Markdown structure (a table, a list of two or more items, a code block, a picture);
    /// - rows in the shapes the server writes for results: at least two rows of `label: value` (Browser task, Sync),
    ///   lines that start with a date or time (agenda, free time) or fields joined by ` · ` (all-day events), with
    ///   only short headings between them (a day, "Step 2").
    /// A paragraph, however many lines it wraps over, has none of these and is prose.
    public var isPlainProse: Bool {
        guard case .text(let envelope) = self, envelope.actions?.isEmpty ?? true,
              envelope.source.status == .complete else { return false }
        let lines = envelope.data.content.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        if envelope.data.format == .markdown, Self.hasMarkdownStructure(lines) { return false }
        return !Self.isResultRows(lines)
    }

    private static func hasMarkdownStructure(_ lines: [String]) -> Bool {
        var listItems = 0
        for line in lines {
            if line.hasPrefix("```") || line.hasPrefix("~~~") || line.contains("![") { return true }
            if line.hasPrefix("|"), line.dropFirst().contains("|") { return true }
            if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("+ ")
                || line.range(of: #"^\d{1,3}[.)] "#, options: .regularExpression) != nil {
                listItems += 1
            }
        }
        return listItems >= 2
    }

    /// Result rows with nothing between them but short headings, and no more headings than rows: two or more rows, or
    /// one timed row under its heading (the next event, a single all-day event, one free slot). One `label: value` row
    /// alone stays prose.
    private static func isResultRows(_ lines: [String]) -> Bool {
        var rows = 0
        var timedRows = 0
        var headings = 0
        for line in lines {
            if isResultRow(line) {
                rows += 1
                if isTimedRow(line) { timedRows += 1 }
            } else if line.count <= 60, line.last.map({ !".!?…".contains($0) }) ?? false {
                headings += 1
            } else {
                return false
            }
        }
        guard headings <= rows else { return false }
        return rows >= 2 || (timedRows == 1 && headings == 1)
    }

    /// The agenda's `09:00–10:00 · Standup` and `All day · Holiday`, and a free slot led by its date and time.
    private static func isTimedRow(_ line: String) -> Bool {
        line.contains(" · ")
            || (line.first?.isNumber == true && line.range(of: #"\d{1,2}:\d{2}"#, options: .regularExpression) != nil)
    }

    private static func isResultRow(_ line: String) -> Bool {
        line.first?.isNumber == true
            || line.contains(" · ")
            || line.range(of: #"^[^\s:][^:]{0,39}:\s+\S"#, options: .regularExpression) != nil
    }
}
