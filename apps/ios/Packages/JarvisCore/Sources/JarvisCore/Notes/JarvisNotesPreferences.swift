import Foundation

public struct SharedNoteVisit: Codable, Equatable, Sendable {
    public let path: String
    public let openedAt: String
    public init(path: String, at date: Date) {
        self.path = path
        openedAt = date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true))
    }
}

public struct JarvisNotesPreferences: Codable, Equatable, Sendable {
    public var pinnedNotePaths: [String] = []
    public var pinnedTaskIds: [String] = []
    public var recentVisits: [SharedNoteVisit] = []
    public var noteSort: JarvisNoteSort = .updated
    public var taskSort: JarvisTaskSort = .due
    public var appliedSequence: Int?
    public init() {}

    public mutating func apply(_ change: NotePreferenceChange) {
        func reordered(_ current: [String], _ order: [String]) -> [String] {
            let existing = Set(current)
            var seen = Set<String>()
            let requested = order.filter { existing.contains($0) && seen.insert($0).inserted }
            var ordered = requested.makeIterator()
            return current.map { seen.contains($0) ? (ordered.next() ?? $0) : $0 }
        }
        func replaced(_ current: [String], old: String, new: String) -> [String] {
            guard old != new, current.contains(old) else { return current }
            return current.filter { $0 != new }.map { $0 == old ? new : $0 }
        }
        func mergeVisits(_ current: [SharedNoteVisit], _ added: [SharedNoteVisit]) -> [SharedNoteVisit] {
            var seen = Set<String>()
            let sorted = (current + added).sorted {
                $0.openedAt == $1.openedAt ? $0.path < $1.path : $0.openedAt > $1.openedAt
            }
            return Array(sorted.filter { seen.insert($0.path).inserted }.prefix(50))
        }
        switch change.op {
        case .pinNote, .unpinNote:
            guard let path = change.path else { return }
            pinnedNotePaths.removeAll { $0 == path }
            if change.op == .pinNote { pinnedNotePaths.insert(path, at: 0) }
        case .pinTask, .unpinTask:
            guard let id = change.id else { return }
            pinnedTaskIds.removeAll { $0 == id }
            if change.op == .pinTask { pinnedTaskIds.insert(id, at: 0) }
        case .orderNotes: pinnedNotePaths = reordered(pinnedNotePaths, change.paths ?? [])
        case .orderTasks: pinnedTaskIds = reordered(pinnedTaskIds, change.ids ?? [])
        case .replaceTask:
            if let from = change.from, let to = change.to { pinnedTaskIds = replaced(pinnedTaskIds, old: from, new: to) }
        case .renameNote:
            guard let from = change.from, let to = change.to, from != to else { return }
            pinnedNotePaths = replaced(pinnedNotePaths, old: from, new: to)
            var seen = Set<String>()
            pinnedTaskIds = pinnedTaskIds.map { id in
                id.hasPrefix(from + "#") ? to + id.dropFirst(from.count) : id
            }.filter { seen.insert($0).inserted }
            let moved = recentVisits.filter { $0.path == from }.map { SharedNoteVisit(path: to, openedAt: $0.openedAt) }
            recentVisits = mergeVisits(recentVisits.filter { $0.path != from }, moved)
        case .removeNote:
            if let path = change.path { pinnedTaskIds.removeAll { $0.hasPrefix(path + "#") } }
            pinnedNotePaths.removeAll { $0 == change.path }
            recentVisits.removeAll { $0.path == change.path }
        case .visit:
            if let path = change.path, let at = change.openedAt {
                recentVisits = mergeVisits(recentVisits, [SharedNoteVisit(path: path, openedAt: at)])
            }
        case .noteSort:
            if let mode = change.value.flatMap(JarvisNoteSort.init(rawValue:)) { noteSort = mode }
        case .taskSort:
            if let mode = change.value.flatMap(JarvisTaskSort.init(rawValue:)) { taskSort = mode }
        case .initialize:
            pinnedNotePaths += (change.pinnedNotePaths ?? []).filter { !pinnedNotePaths.contains($0) }
            pinnedTaskIds += (change.pinnedTaskIds ?? []).filter { !pinnedTaskIds.contains($0) }
            recentVisits = mergeVisits(recentVisits, change.recentVisits ?? [])
            if let mode = change.noteSort { noteSort = mode }
            if let mode = change.taskSort { taskSort = mode }
        }
    }
}

private extension SharedNoteVisit {
    init(path: String, openedAt: String) { self.path = path; self.openedAt = openedAt }
}

public struct NotePreferenceChange: Codable, Equatable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case pinNote, unpinNote, pinTask, unpinTask, orderNotes, orderTasks, renameNote, replaceTask
        case visit, removeNote, noteSort, taskSort, initialize
    }
    public let op: Kind
    public var path, id, from, to, openedAt, value: String?
    public var paths, ids, pinnedNotePaths, pinnedTaskIds: [String]?
    public var recentVisits: [SharedNoteVisit]?
    public var noteSort: JarvisNoteSort?
    public var taskSort: JarvisTaskSort?

    public init(_ op: Kind, path: String? = nil, id: String? = nil, from: String? = nil, to: String? = nil,
                value: String? = nil, paths: [String]? = nil, ids: [String]? = nil) {
        self.op = op
        self.path = path
        self.id = id
        self.from = from
        self.to = to
        self.value = value
        self.paths = paths
        self.ids = ids
    }

    public static func visit(_ path: String, at date: Date = Date()) -> Self {
        var change = Self(.visit, path: path)
        change.openedAt = SharedNoteVisit(path: path, at: date).openedAt
        return change
    }
}
