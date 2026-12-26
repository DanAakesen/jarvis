import Foundation

/// Mirrors Windows sourceFor. An unlisted tool contributes a step, never a speculative source.
public enum SynapseSource: String, CaseIterable, Sendable {
    case calendar = "Calendar", mail = "Mail", notes = "Notes", tasks = "Tasks"
    case memory = "Memory", health = "Health", github = "GitHub", web = "Web"

    public init?(tool: String) {
        switch tool {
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
    public var writing: Bool { ChatToolKind(toolName: tool) == .edit || tool == "vault_task_complete" }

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
        names = (outcome == .ok || receipt == "partial") ? Array(items.filter { !$0.isEmpty && $0.count <= 100 }.prefix(3)) : []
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
