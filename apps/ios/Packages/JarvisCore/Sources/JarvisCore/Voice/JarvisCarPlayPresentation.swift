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

        /// Periodic loop frame pair for CarPlay animated images only (blends `primary` into `secondary` across a cycle).
        public struct LoopFramePair: Equatable, Sendable {
            public let primary: JarvisFilamentOrbFrame
            public let secondary: JarvisFilamentOrbFrame
            public let blend: Double

            public init(primary: JarvisFilamentOrbFrame, secondary: JarvisFilamentOrbFrame, blend: Double) {
                self.primary = primary
                self.secondary = secondary
                self.blend = blend
            }
        }

        /// Animator-time cycle matched to each state's dominant periodic motion (within CarPlay's 0.3–5.0 s range).
        public var cycleDuration: Double {
            switch self {
            case .connecting: 2 * .pi / 2.2
            case .listening: 2 * .pi / 3.325
            case .thinking: 1.0 / 0.45
            case .speaking: 2.0
            case .reconnecting: 4 * .pi / 5.0
            }
        }

        /// Playback duration for CarPlay's animated image, scaled by `motionScale` and clamped to 0.3–5.0 s.
        public func loopDuration(motionScale: Double) -> Double {
            let speed = min(1.6, max(0.25, motionScale))
            return min(5.0, max(0.3, cycleDuration / speed))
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

        /// Produces a seamless periodic CarPlay frame sequence without changing the shared orb formula.
        /// Captures two cycles and cross-fades `raw[i + count]` into `raw[i]` so the wrap matches frame 0.
        public func loopFramePairs(frameCount: Int = 10) -> [LoopFramePair] {
            let count = max(2, frameCount)
            var animator = JarvisFilamentOrbAnimator()
            let warmupInput = JarvisFilamentOrbInput(
                state: orbState,
                audioLevel: warmupAudioLevel,
                motionScale: 1,
                reduceMotion: false
            )
            for _ in 0..<16 { _ = animator.advance(by: 0.05, warmupInput) }
            let step = cycleDuration / Double(count)
            let substeps = max(1, Int(ceil(step / 0.04)))
            let subDelta = step / Double(substeps)
            var raw: [JarvisFilamentOrbFrame] = []
            raw.reserveCapacity(count * 2)
            for index in 0..<(count * 2) {
                let progress = Double(index % count) / Double(count)
                let input = JarvisFilamentOrbInput(
                    state: orbState,
                    audioLevel: sampleAudioLevel(progress: progress),
                    motionScale: 1,
                    reduceMotion: false
                )
                var frame = animator.advance(by: subDelta, input)
                if substeps > 1 {
                    for _ in 1..<substeps {
                        frame = animator.advance(by: subDelta, input)
                    }
                }
                raw.append(frame)
            }
            return (0..<count).map { index in
                LoopFramePair(
                    primary: raw[index + count],
                    secondary: raw[index],
                    blend: Double(index) / Double(count)
                )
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
        // While a fresh start or retry is in flight, ignore stale failure state and flags until performStart settles.
        if starting && (state == .idle || state == .ended || state == .failed) {
            return .active(.connecting)
        }
        if microphoneDenied { return .alert(.microphoneUnavailable) }
        if signInRequired { return .alert(.signInRequired) }
        if state == .ended || state == .idle { return .ended }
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
            if let picture = block.picture { return "Picture: " + (picture as NSString).lastPathComponent }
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
