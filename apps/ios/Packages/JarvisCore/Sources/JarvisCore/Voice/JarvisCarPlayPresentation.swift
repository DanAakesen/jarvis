import Foundation

public enum JarvisCarPlayPresentation {
    /// The five states inside `CPVoiceControlTemplate` (Apple's voice-control state budget).
    /// Mute changes the action button without replacing the orb state; terminal errors present `CPAlertTemplate`.
    public enum VoiceState: String, CaseIterable, Equatable, Sendable {
        case connecting
        case listening
        case thinking
        case speaking
        case reconnecting

        public var identifier: String { rawValue }

        public var titleVariants: [String] {
            switch self {
            case .connecting: ["Connecting to Jarvis…", "Connecting…"]
            case .listening: ["Listening"]
            case .thinking: ["Thinking"]
            case .speaking: ["Speaking"]
            case .reconnecting: ["Reconnecting…", "Reconnecting"]
            }
        }

        public var orbState: JarvisFilamentOrbState {
            switch self {
            case .connecting: .connecting
            case .listening: .listening
            case .thinking: .thinking
            case .speaking: .speaking
            case .reconnecting: .reconnecting
            }
        }

        /// Animated image loop duration in seconds (within CarPlay's 0.3–5.0 s range).
        public var cycleDuration: Double {
            switch self {
            case .listening, .reconnecting: 2.4
            case .connecting, .thinking, .speaking: 2.0
            }
        }

        /// Constant level while listening avoids phase whips when `t * (2.2 + level * 2.5)` is evaluated per frame.
        public var warmupAudioLevel: Double? {
            switch self {
            case .listening: 0.45
            case .speaking: 0.55
            case .connecting, .thinking, .reconnecting: nil
            }
        }

        public func sampleAudioLevel(progress: Double) -> Double? {
            switch self {
            case .listening: 0.45
            case .speaking: 0.55 + 0.25 * sin(progress * 2 * .pi)
            case .connecting, .thinking, .reconnecting: nil
            }
        }

        public func actionKinds(isMuted: Bool) -> [VoiceActionKind] {
            switch self {
            case .connecting: [.end]
            case .listening, .thinking, .speaking: [isMuted ? .unmute : .mute, .end]
            case .reconnecting: [.retry, .end]
            }
        }
    }

    public enum VoiceActionKind: Equatable, Sendable {
        case mute
        case unmute
        case retry
        case end

        public var title: String {
            switch self {
            case .mute: "Mute"
            case .unmute: "Unmute"
            case .retry: "Retry"
            case .end: "End"
            }
        }

        public var symbolName: String {
            switch self {
            case .mute: "mic"
            case .unmute: "mic.slash"
            case .retry: "arrow.clockwise"
            case .end: "phone.down"
            }
        }
    }

    public struct VoiceAlert: Equatable, Sendable {
        public let titleVariants: [String]
        public let canRetry: Bool

        public init(titleVariants: [String], canRetry: Bool) {
            self.titleVariants = titleVariants
            self.canRetry = canRetry
        }

        public static let microphoneUnavailable = Self(
            titleVariants: ["Microphone unavailable", "Mic unavailable"],
            canRetry: false
        )
        public static let signInRequired = Self(
            titleVariants: ["Sign in on iPhone to use Jarvis", "Sign-in required"],
            canRetry: false
        )
        public static let voiceUnavailable = Self(
            titleVariants: ["Voice unavailable. Check connection.", "Voice unavailable"],
            canRetry: true
        )
    }

    public enum VoiceOutcome: Equatable, Sendable {
        case active(VoiceState)
        case alert(VoiceAlert)
        case ended
    }

    public struct ListSection<Item> {
        public var header: String?
        public var items: [Item]

        public init(header: String? = nil, items: [Item]) {
            self.header = header
            self.items = items
        }
    }

    public struct DetailRow: Equatable, Sendable {
        public let title: String
        public let detail: String?

        public init(title: String, detail: String? = nil) {
            self.title = title
            self.detail = detail
        }
    }

    public static func voiceOutcome(
        state: VoiceSessionState,
        connection: VoiceConnectionPresentationState,
        starting: Bool,
        audioReady: Bool,
        signInRequired: Bool,
        microphoneDenied: Bool
    ) -> VoiceOutcome {
        if microphoneDenied { return .alert(.microphoneUnavailable) }
        if signInRequired { return .alert(.signInRequired) }
        if state == .ended || state == .idle { return starting ? .active(.connecting) : .ended }
        if state == .failed { return .alert(.voiceUnavailable) }
        if connection == .lost || connection == .retrying { return .active(.reconnecting) }
        switch state {
        case .connecting: return .active(.connecting)
        case .reconnecting: return .active(.reconnecting)
        case .thinking: return .active(.thinking)
        case .speaking: return .active(.speaking)
        case .listening: return .active(audioReady ? .listening : .connecting)
        case .idle, .ended, .failed: return .ended
        }
    }

    /// Clamps list sections so the total item count never exceeds `CPListTemplate.maximumItemCount`.
    public static func clampSections<Item>(
        _ sections: [ListSection<Item>],
        maximumItemCount: Int
    ) -> [ListSection<Item>] {
        var remaining = max(0, maximumItemCount)
        guard remaining > 0 else { return [] }
        var result: [ListSection<Item>] = []
        for section in sections {
            guard remaining > 0 else { break }
            let slice = Array(section.items.prefix(remaining))
            guard !slice.isEmpty else { continue }
            result.append(ListSection(header: section.header, items: slice))
            remaining -= slice.count
        }
        return result
    }

    public static func todayHeaderSubtitle(
        nextEventTitle: String?,
        nextEventTime: String?,
        dueTaskCount: Int,
        isLater: Bool,
        status: String? = nil
    ) -> String {
        if let status, !status.isEmpty { return status }
        var parts: [String] = []
        if let title = nextEventTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            if let time = nextEventTime?.trimmingCharacters(in: .whitespacesAndNewlines), !time.isEmpty {
                parts.append("\(time) \(title)")
            } else {
                parts.append(title)
            }
        }
        if dueTaskCount > 0 {
            let noun = dueTaskCount == 1 ? "task" : "tasks"
            parts.append("\(dueTaskCount) \(noun) \(isLater ? "upcoming" : "due")")
        }
        if !parts.isEmpty { return parts.joined(separator: " · ") }
        return isLater ? "Nothing upcoming" : "All clear today"
    }

    public static func taskDetailItems(
        title: String,
        deadline: String?,
        scopeLabel: String,
        priorityLabel: String?
    ) -> [DetailRow] {
        var rows = [DetailRow(title: "Task", detail: title)]
        if let deadline, !deadline.isEmpty {
            rows.append(DetailRow(title: "Due", detail: deadline))
        }
        rows.append(DetailRow(title: "List", detail: scopeLabel))
        if let priorityLabel, !priorityLabel.isEmpty {
            rows.append(DetailRow(title: "Priority", detail: priorityLabel))
        }
        return Array(rows.prefix(10))
    }

    public static func noteDetailItems(
        title: String,
        location: String?,
        excerptLines: [String]
    ) -> [DetailRow] {
        var rows = [DetailRow(title: title, detail: location?.isEmpty == false ? location : nil)]
        for line in excerptLines {
            guard rows.count < 10 else { break }
            rows.append(DetailRow(title: line, detail: nil))
        }
        return rows
    }

    public static func eventDetailItems(
        title: String,
        timeLabel: String,
        location: String?
    ) -> [DetailRow] {
        var rows = [
            DetailRow(title: "Event", detail: title),
            DetailRow(title: "When", detail: timeLabel),
        ]
        if let location, !location.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            rows.append(DetailRow(title: "Location", detail: location))
        }
        return Array(rows.prefix(10))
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

    /// Strips vault frontmatter and formats the note body into short readable lines for `CPInformationTemplate`.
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
