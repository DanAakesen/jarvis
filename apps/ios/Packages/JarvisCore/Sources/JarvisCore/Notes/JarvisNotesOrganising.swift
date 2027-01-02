import Foundation

public enum JarvisNoteSort: String, Codable, CaseIterable, Sendable {
    /// Folders follow the owner's manual order; notes in a folder are listed by title.
    case updated, title, manual
}

public enum JarvisTaskSort: String, Codable, CaseIterable, Sendable {
    case due, priority
}

public enum JarvisTaskScopeFilter: String, CaseIterable, Sendable {
    case all, work, personal
}

public struct JarvisTaskSection: Equatable, Sendable, Identifiable {
    public enum Kind: String, Sendable {
        case pinned, overdue, today, upcoming, noDate, high, medium, normal
    }

    public let kind: Kind
    public let tasks: [VaultTask]
    public var id: String { kind.rawValue }
}

extension JarvisNotesPresentation {
    /// Display order only. Sorting never touches a file.
    public static func sorted(_ notes: [VaultNoteSummary], by sort: JarvisNoteSort) -> [VaultNoteSummary] {
        switch sort {
        case .updated:
            return notes.sorted {
                $0.updatedAt == $1.updatedAt
                    ? $0.title.localizedStandardCompare($1.title) == .orderedAscending
                    : $0.updatedAt > $1.updatedAt
            }
        case .title, .manual:
            return notes.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
    }
}

extension JarvisNotesPresentation {
    /// The graph limited to a folder and its subfolders. Edges are kept only when both ends remain.
    public static func graph(_ source: KnowledgeGraph, in folder: String) -> KnowledgeGraph {
        guard !folder.isEmpty else { return source }
        let nodes = source.nodes.filter { $0.directory == folder || $0.directory.hasPrefix(folder + "/") }
        let ids = Set(nodes.map(\.id))
        return KnowledgeGraph(
            nodes: nodes, edges: source.edges.filter { ids.contains($0.source) && ids.contains($0.target) },
            updatedAt: source.updatedAt, openTaskNoteCount: source.openTaskNoteCount,
            taskCountsPartial: source.taskCountsPartial
        )
    }
}

/// Manual order of pins and folders is display metadata; it never moves a file.
public enum JarvisManualOrder {
    public static func moved(_ items: [String], _ item: String, by offset: Int) -> [String] {
        guard let index = items.firstIndex(of: item) else { return items }
        let target = min(max(index + offset, 0), items.count - 1)
        guard target != index else { return items }
        var result = items
        result.remove(at: index)
        result.insert(item, at: target)
        return result
    }

    /// The semantics of SwiftUI's `onMove`: `destination` is an index in the original array.
    public static func moved(_ items: [String], from source: IndexSet, to destination: Int) -> [String] {
        let valid = source.filter { items.indices.contains($0) }
        guard !valid.isEmpty else { return items }
        let moving = valid.sorted().map { items[$0] }
        var rest = items.enumerated().filter { !valid.contains($0.offset) }.map(\.element)
        let insertAt = min(max(destination - valid.filter { $0 < destination }.count, 0), rest.count)
        rest.insert(contentsOf: moving, at: insertAt)
        return rest
    }
}

public struct JarvisFolderPickerRow: Equatable, Sendable, Identifiable {
    public let path: String
    public let name: String
    public let depth: Int
    public let isExpandable: Bool
    public let isExpanded: Bool
    public var id: String { path }
}

/// The destination picker lists the vault root and every normal folder, nested ones included.
/// Expansion and selection are separate: the view toggles `expanded` and chooses `path` independently.
public enum JarvisFolderPicker {
    public static func rows(
        paths: [String], rootName: String, expanded: Set<String>, query: String = ""
    ) -> [JarvisFolderPickerRow] {
        let valid = Array(Set(paths.filter { !$0.isEmpty && JarvisNotesLogic.validFolder($0) }))
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !needle.isEmpty {
            // A search shows matching folders flat, with their full location, so nested matches are reachable.
            var all = Set<String>()
            for path in valid {
                var prefix = ""
                for segment in path.split(separator: "/") {
                    prefix = prefix.isEmpty ? String(segment) : "\(prefix)/\(segment)"
                    all.insert(prefix)
                }
            }
            return all
                .filter { $0.range(of: needle, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
                .sorted { $0.localizedStandardCompare($1) == .orderedAscending }
                .map {
                    JarvisFolderPickerRow(
                        path: $0, name: $0.replacingOccurrences(of: "/", with: " / "), depth: 0,
                        isExpandable: false, isExpanded: false
                    )
                }
        }
        var rows = [JarvisFolderPickerRow(path: "", name: rootName, depth: 0, isExpandable: false, isExpanded: true)]
        func append(_ nodes: [VaultFolderNode], depth: Int) {
            for node in nodes {
                let isOpen = expanded.contains(node.path)
                rows.append(JarvisFolderPickerRow(
                    path: node.path, name: node.name, depth: depth,
                    isExpandable: !node.children.isEmpty, isExpanded: isOpen
                ))
                if isOpen { append(node.children, depth: depth + 1) }
            }
        }
        append(JarvisNotesPresentation.folderTree(valid), depth: 1)
        return rows
    }
}

extension VaultTask {
    /// Pins follow the task's note and its exact line text (the version), not its line number, so deleting or
    /// inserting a line elsewhere never moves a pin onto a different task. Editing the task's words lapses its pin.
    public var pinKey: String { "\(path)#\(version)" }
}

/// What happened to task pins and when it reached this phone (#2904). The open tasks may have been read before it: a
/// pin naming none of them (made, renamed or rescheduled elsewhere), or a pin another device removed, as completing
/// the task does, that they still hold. Either asks for one read from after that moment, so a pin of a deleted or
/// unlisted task, or of a task unpinned but still open, asks only that once.
public struct JarvisTaskPinChanges: Equatable, Sendable {
    private var arrived: [String: Date] = [:]
    private var removed: [String: Date] = [:]

    public init() {}

    /// `fromServer` marks a change another device made; this phone's own changes read their tasks themselves.
    public mutating func pinsChanged(to pins: [String], at now: Date, fromServer: Bool = false) {
        let kept = Dictionary(pins.map { ($0, arrived[$0] ?? now) }, uniquingKeysWith: { first, _ in first })
        if fromServer {
            for key in arrived.keys where kept[key] == nil { removed[key] = now }
        }
        for key in kept.keys { removed[key] = nil }
        arrived = kept
    }

    /// The moment the open tasks must have been asked for after, or nil when they agree with every change.
    /// `tasks` is nil while none are loaded.
    public func readNeeded(for tasks: [VaultTask]?) -> Date? {
        guard let tasks else { return (Array(arrived.values) + Array(removed.values)).max() }
        let listed = Set(tasks.map(\.pinKey))
        let missing = arrived.filter { !listed.contains($0.key) }.values
        let lingering = removed.filter { listed.contains($0.key) }.values
        return (Array(missing) + Array(lingering)).max()
    }
}

/// The rows of Home's Tasks card for the one scope it shows.
public struct JarvisHomeTaskList: Equatable, Sendable {
    /// Overdue, today, the other pins, then upcoming and undated work, each task once.
    public let tasks: [VaultTask]
    /// How many rows show before the card is expanded: every overdue, today and pinned task, and at least the preview.
    public let folded: Int
    /// Open tasks the server counted but cut from its list. Their scope is unknown, so while there are any, `tasks` is
    /// only a minimum for the scope and an empty scope is not proven empty.
    public let unlisted: Int
}

extension JarvisNotesLogic {
    /// Home's Tasks card, over one scope of the one open-task read: overdue and today, then the other pins in their
    /// stored order, then upcoming and undated work. Upcoming and undated work only fills what is left of the preview.
    /// When two or more rows are left and upcoming work would fill them all, the last one goes to an undated task, so a
    /// task without a date is not hidden. A task just added on Home (`added`) is shown too: as the last folded row when
    /// it would otherwise be hidden. `total` is the server's count of open tasks in both scopes.
    public static func homeTasks(
        _ tasks: [VaultTask], scope: VaultTaskScope, total: Int, today: String, pinned: [String],
        added: VaultTaskWrite? = nil, preview: Int = JarvisTodayExpansion.cap
    ) -> JarvisHomeTaskList {
        let unlisted = max(total - tasks.filter { !$0.done }.count, 0)
        let groups = taskGroups(tasks.filter { $0.scope == scope }, today: today)
        let due = groups.overdue + groups.today
        var seen = Set(due.map(\.id))
        let byKey = Dictionary(grouping: groups.upcoming + groups.noDate, by: \.pinKey)
        let pins = pinned.flatMap { byKey[$0] ?? [] }.filter { seen.insert($0.id).inserted }
        var upcoming = groups.upcoming.filter { !seen.contains($0.id) }
        var undated = groups.noDate.filter { !seen.contains($0.id) }
        // A pinned task that became due is already among `due`, so it counts once.
        let spare = preview - due.count - pins.count
        if spare >= 2, upcoming.count >= spare, !undated.isEmpty {
            upcoming.insert(undated.removeFirst(), at: spare - 1)
        }
        var rows = due + pins + upcoming + undated
        var folded = min(rows.count, max(preview, due.count + pins.count))
        // An id is the note and line number, which another line can take over, so only the saved note and text identify
        // the added task: at its old id first, then wherever it moved. A task that is gone promotes nothing.
        if let added {
            let isAdded = { (task: VaultTask) in task.path == added.path && task.version == added.version }
            if let index = rows.firstIndex(where: { $0.id == added.id && isAdded($0) }) ?? rows.lastIndex(where: isAdded),
               index >= folded {
                let position = max(due.count + pins.count, preview - 1)
                rows.insert(rows.remove(at: index), at: position)
                folded = position + 1
            }
        }
        return JarvisHomeTaskList(tasks: rows, folded: folded, unlisted: unlisted)
    }

    /// Sections for the Tasks page. Pinned tasks lead, in their pinned order, and are not repeated below.
    public static func taskSections(
        _ tasks: [VaultTask], today: String, sort: JarvisTaskSort,
        scope: JarvisTaskScopeFilter, pinned: [String]
    ) -> [JarvisTaskSection] {
        let open = tasks.filter { task in
            !task.done && (scope == .all || (scope == .work) == (task.scope == .work))
        }
        // Identical lines in one note share a pin key; each of them is pinned and none drops off the page.
        let byKey = Dictionary(grouping: open, by: \.pinKey)
        var seen = Set<String>()
        let pinnedTasks = pinned.flatMap { byKey[$0] ?? [] }.filter { seen.insert($0.id).inserted }
        let rest = open.filter { !seen.contains($0.id) }
        var sections: [JarvisTaskSection] = []
        if !pinnedTasks.isEmpty { sections.append(JarvisTaskSection(kind: .pinned, tasks: pinnedTasks)) }
        switch sort {
        case .due:
            let groups = taskGroups(rest, today: today)
            sections += [
                JarvisTaskSection(kind: .overdue, tasks: groups.overdue),
                JarvisTaskSection(kind: .today, tasks: groups.today),
                JarvisTaskSection(kind: .upcoming, tasks: groups.upcoming),
                JarvisTaskSection(kind: .noDate, tasks: groups.noDate),
            ]
        case .priority:
            let ordered = taskGroups(rest, today: today)
            let flat = ordered.overdue + ordered.today + ordered.upcoming + ordered.noDate
            sections += [
                JarvisTaskSection(kind: .high, tasks: flat.filter { $0.priority == .high }),
                JarvisTaskSection(kind: .medium, tasks: flat.filter { $0.priority == .medium }),
                JarvisTaskSection(kind: .normal, tasks: flat.filter { $0.priority == .normal }),
            ]
        }
        return sections.filter { !$0.tasks.isEmpty }
    }
}
