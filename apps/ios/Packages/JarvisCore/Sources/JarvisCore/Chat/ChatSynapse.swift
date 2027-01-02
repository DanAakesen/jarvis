import Foundation

/// Live and saved steps share this mapping. An unlisted tool contributes a step, never a speculative source.
public enum SynapseSource: String, CaseIterable, Sendable {
    case drive = "Drive", groceries = "Groceries", factory = "Factory"
    case calendar = "Calendar", mail = "Mail", notes = "Notes", tasks = "Tasks"
    case memory = "Memory", health = "Health", github = "GitHub", web = "Web"

    public static let top: [Self] = [.drive, .groceries, .factory]
    public static let left: [Self] = [.calendar, .mail, .notes, .tasks]
    public static let right: [Self] = [.memory, .health, .github, .web]

    public init?(tool: String) {
        switch tool {
        case "drive_search", "drive_read", "drive_save_attachment": self = .drive
        case "grocery_list": self = .groceries
        case "list_projects", "create_project", "update_project", "archive_project", "confirm_project_archive",
             "list_tasks", "get_task", "get_work_status", "create_task", "set_task_model", "steer_task",
             "retry_task", "pause_task", "resume_task", "cancel_task": self = .factory
        case "vault_search", "vault_read", "vault_write", "vault_delete", "show_knowledge": self = .notes
        case "conversation_search": self = .memory
        case "owner_reminders": self = .tasks
        case "checks_list", "ci_log", "create_issue", "confirm_create_issue", "get_pending_issue",
             "issue_comment", "start_issue", "list_releases", "get_release", "manage_repository": self = .github
        case "search_web", "search_x", "weather": self = .web
        default:
            if tool.hasPrefix("calendar_") { self = .calendar }
            else if tool.hasPrefix("mail_") { self = .mail }
            else if tool.hasPrefix("memory_") && tool != "memory_" { self = .memory }
            else if tool.hasPrefix("vault_task_") && tool != "vault_task_" { self = .tasks }
            else if tool.hasPrefix("health_") || tool.hasPrefix("gym_") { self = .health }
            else if ["github_", "repo_", "pr_"].contains(where: { tool.hasPrefix($0) && tool != $0 }) { self = .github }
            else { return nil }
        }
    }
}

public struct SynapseStep: Equatable, Sendable, Identifiable {
    public let id: String
    public let tool: String
    public let names: [String]
    public let status: ChatToolStatus
    public let note: String?
    public let start: Date?
    public let end: Date?
    public var source: SynapseSource? { SynapseSource(tool: tool) }
    /// The same grocery tool reads and queues edits. The activity identifies neither the operation nor an Apple save.
    public var writing: Bool? {
        switch tool {
        case "grocery_list": nil
        case "drive_save_attachment", "set_task_model", "steer_task", "retry_task", "pause_task", "resume_task",
             "cancel_task", "vault_task_complete": true
        default: ChatToolKind(toolName: tool) == .edit
        }
    }

    public init(live: ChatToolActivity, started: Date?, finished: Date?) {
        self.init(id: live.id, tool: live.toolName, outcome: live.outcome, unknown: live.outcomeUnknown,
                  receipt: live.status, items: live.itemNames, incomplete: live.incomplete, start: started, end: finished)
    }

    public init(saved: ChatHistoryToolCall) {
        self.init(id: saved.activityId ?? saved.id, tool: saved.tool, outcome: saved.outcome,
                  unknown: saved.outcomeUnknown == true, receipt: saved.status, items: saved.itemNames ?? [],
                  incomplete: saved.incomplete == true, start: saved.startedAt.map { Date(timeIntervalSince1970: $0 / 1000) },
                  end: saved.endedAt.map { Date(timeIntervalSince1970: $0 / 1000) })
    }

    private init(id: String, tool: String, outcome: ChatToolOutcome?, unknown: Bool, receipt: String?,
                 items: [String], incomplete: Bool, start: Date?, end: Date?) {
        self.id = id
        self.tool = tool
        self.start = start
        self.end = end
        // History attaches the redacted Apple result to the original, successful preparation.
        // A Messages step has no source card. Its outcome belongs in the turn summary.
        if tool == "draft_message", outcome == .ok, !unknown {
            names = []
            // Until History has Apple's outcome, the phone only holds the preview: pending, never done.
            let pending = "Passed to iPhone. Sending unconfirmed."
            let text = items.count == 1 ? items[0] : pending
            if text == pending || text == "Draft prepared on iPhone. Sending unconfirmed." {
                status = .unconfirmed
                note = text
            } else {
                let result = JarvisMessageDraft.Outcome.allCases.first { $0.notice == text } ?? .unknown
                note = result.notice
                switch result {
                case .cancelled: status = .refused
                case .submitted: status = .succeeded
                case .failed, .unavailable: status = .failed
                case .unknown: status = .unconfirmed
                }
            }
            return
        }
        names = tool != "draft_message" && (outcome == .ok || receipt == "partial")
            ? Array(items.filter { !$0.isEmpty && $0.count <= 100 }.prefix(3)) : []
        status = ChatToolStatus(outcome: outcome, outcomeUnknown: unknown, status: receipt)
        switch status {
        case .running: note = nil
        case .refused: note = "Refused"
        case .failed: note = "Failed"
        case .partial: note = "Partially completed"
        case .partialUnknown: note = "Partially completed · Some unconfirmed"
        case .unconfirmed: note = "Outcome unconfirmed"
        case .succeeded:
            note = receipt == "opened_unverified" ? "Opened · unverified" : (incomplete ? "Incomplete results" : nil)
        }
    }

    public var action: String {
        switch tool {
        case "drive_search": "Searching Drive"
        case "drive_read": "Reading Drive"
        case "drive_save_attachment": "Saving to Drive"
        case "grocery_list": "Using Groceries"
        case "list_projects": "Checking projects"
        case "create_project": "Creating project"
        case "update_project": "Updating project"
        case "archive_project", "confirm_project_archive": "Archiving project"
        case "get_work_status": "Checking work"
        case "list_tasks", "get_task": "Checking Factory"
        case "create_task": "Creating Factory task"
        case "set_task_model": "Setting task model"
        case "steer_task": "Steering task"
        case "retry_task": "Retrying task"
        case "pause_task": "Pausing task"
        case "resume_task": "Resuming task"
        case "cancel_task": "Cancelling task"
        case "calendar_create_event", "calendar_create_events": "Adding event"
        case "calendar_list_events", "calendar_today_agenda", "calendar_next_event": "Checking calendar"
        case "mail_search": "Reading mail"
        case "vault_task_create": "Adding task"
        case "vault_read": "Reading notes"
        case "vault_search": "Searching notes"
        case "search_web": "Searching web"
        default: tool.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }
}

public struct SynapseTurn: Equatable, Sendable {
    public let steps: [SynapseStep]
    public let started: Date?

    public init(steps: [SynapseStep] = [], started: Date? = nil) {
        var seen = Set<String>()
        self.steps = steps.filter { seen.insert($0.id).inserted }
        self.started = started ?? steps.compactMap(\.start).min()
    }

    public var sources: [SynapseSource] {
        var seen = Set<SynapseSource>()
        return steps.compactMap(\.source).filter { seen.insert($0).inserted }
    }

    public var current: SynapseStep? { steps.last { $0.status == .running } }
    public var duration: TimeInterval? {
        guard let started, let end = steps.compactMap(\.end).max(), current == nil,
              end.timeIntervalSince(started) >= 0.05 else { return nil }
        return end.timeIntervalSince(started)
    }

    public var notes: [String] {
        var seen = Set<String>()
        return steps.compactMap(\.note).filter { seen.insert($0).inserted }
    }

    public func uses(_ source: SynapseSource) -> Self {
        Self(steps: steps.filter { $0.source == source })
    }

    public var details: [String] {
        var seen = Set<String>()
        var lines = notes
        lines += steps.flatMap(\.names).filter { seen.insert($0).inserted }
        if lines.isEmpty, let current { lines.append(current.action) }
        return lines
    }
}

/// Shared by the floating Chat orb, its wires and the in-call stage. All dimensions are in points.
/// Use source identity for the three edges. A saved turn has its own order, independent of edge or row.
public struct SynapseLayout: Sendable {
    public static let runHeight: CGFloat = 24
    public static let compactOrb: CGFloat = 80
    public static let callHeight: CGFloat = 324
    private static let tallCallHeight: CGFloat = 622
    private static let chatSideWidth: CGFloat = 100
    private static let callSideWidth: CGFloat = 92
    private static let cardLead: CGFloat = 28

    public let width: CGFloat
    public let cards: [SynapseSource]
    public let labelHeight: CGFloat
    private let call: Bool
    private let tall: Bool
    private let compact: Bool
    private let cardHeight: CGFloat

    public init(width: CGFloat, call: Bool = false, tall: Bool = false, compact: Bool = false,
                cards: [SynapseSource] = [], labelHeight: CGFloat = 16, lineHeight: CGFloat = 15, lines: Int = 1) {
        self.width = width
        self.call = call
        self.tall = tall
        self.compact = compact
        self.cards = cards
        self.labelHeight = labelHeight
        cardHeight = 14 + (20 + CGFloat(lines) * 15) * max(1, lineHeight / 15)
    }

    private var sideWidth: CGFloat { call ? Self.callSideWidth : Self.chatSideWidth }
    private var columns: Int { max(1, min(cards.count == 4 || width < 360 ? 2 : 3, cards.count)) }
    private var cardsTop: CGFloat { orb.maxY + labelHeight + Self.cardLead }
    /// Long inspections use the scrollable list with Close fixed above it, including at the smallest phone width.
    public var needsScrolling: Bool { cards.count > 2 * columns }

    public static func chatHeight(compact: Bool, labelHeight: CGFloat) -> CGFloat {
        (compact ? 138 : 184) + labelHeight
    }

    public var height: CGFloat {
        if call { return tall ? Self.tallCallHeight : Self.callHeight }
        if cards.isEmpty { return Self.chatHeight(compact: compact, labelHeight: labelHeight) }
        return cardsTop + CGFloat((cards.count + columns - 1) / columns) * (cardHeight + 8)
    }

    /// On Display Zoom the lowest two names can sit beside, rather than above, the state.
    public static func stateWidth(at width: CGFloat) -> CGFloat {
        min(140, max(1, width - 2 * chatSideWidth - 32))
    }

    public var orb: CGRect {
        let focused = !cards.isEmpty
        let diameter: CGFloat = compact ? Self.compactOrb : (focused ? 112 : (tall ? 236 : (call ? 184 : 120)))
        let limit = focused || tall ? width - 32 : width - 24 - 2 * sideWidth
        let size = max(60, min(diameter, limit))
        let center: CGFloat = compact ? 94 : (focused ? 82 : (tall ? 270 : (call ? 156 : 120)))
        return CGRect(x: (width - size) / 2, y: center - size / 2, width: size, height: size)
    }

    public func action(_ i: Int) -> CGRect {
        let h: CGFloat = tall ? 56 : 44
        let w = max(1, (width - 40) / 3)
        return CGRect(x: 12 + CGFloat(i) * (w + 8), y: height - h, width: w, height: h)
    }

    public func node(_ source: SynapseSource) -> CGRect {
        if let n = cards.firstIndex(of: source) {
            let w = max(1, columns == 1 ? min(width - 24, 228) : (width - 24 - CGFloat(columns - 1) * 8) / CGFloat(columns))
            let x = columns == 1 ? (width - w) / 2 : 12 + CGFloat(n % columns) * (w + 8)
            let y = cardsTop + CGFloat(n / columns) * (cardHeight + 8)
            return CGRect(x: x, y: y, width: w, height: cardHeight)
        }
        if let column = SynapseSource.top.firstIndex(of: source) {
            let spacing = min(110, max(1, (width - 24) / 3))
            let x = width / 2 + CGFloat(column - 1) * spacing
            return CGRect(x: x - spacing / 2, y: Self.runHeight, width: spacing, height: 22)
        }
        let left = SynapseSource.left.firstIndex(of: source)
        let row = left ?? SynapseSource.right.firstIndex(of: source) ?? 0
        // Keep the side rows clear of the status on Display Zoom. Calls keep their action and preview bounds.
        let narrow = width < 375
        let y: CGFloat
        if tall { y = row < 2 ? 54 + CGFloat(row) * 54 : 408 + CGFloat(row - 2) * 74 }
        else if call { y = 56 + CGFloat(row) * 54 }
        else if compact { y = 54 + CGFloat(row) * (narrow ? 22 : 23) }
        else { y = 54 + CGFloat(row) * (narrow ? 32 : 36) }
        let x: CGFloat = cards.isEmpty ? (left != nil ? 12 : width - 12 - sideWidth) : (left != nil ? -120 : width + 28)
        return CGRect(x: x, y: y, width: sideWidth, height: compact ? 22 : (call ? 52 : 24))
    }

    /// Bend in above Calendar and Memory, then enter the upper arc. Keep the two outer ends
    /// inside the side columns, even when the captions-off orb is wider than that opening.
    public func topWire(_ source: SynapseSource) -> (start: CGPoint, bend: CGPoint, end: CGPoint) {
        let rect = node(source)
        let side: CGFloat = source == .groceries ? 0 : (source == .drive ? -1 : 1)
        let start = CGPoint(x: rect.midX - side * (width < 375 ? 10 : 0), y: rect.maxY + 4)
        let radius = orb.width * 0.45
        let dx = side * min(radius * 0.5, max(0, orb.midX - sideWidth - 12) * 0.4)
        let end = CGPoint(x: orb.midX + dx, y: orb.midY - sqrt(radius * radius - dx * dx))
        return (start, CGPoint(x: end.x, y: start.y), end)
    }
}
