import Foundation

/// The groups of the Notes list, in the order they are drawn.
public enum JarvisNoteGroupKind: String, CaseIterable, Sendable {
    case pinned, today, week, earlier
}

public struct JarvisNoteGroup: Equatable, Sendable, Identifiable {
    public let kind: JarvisNoteGroupKind
    public let notes: [VaultNoteSummary]
    public var id: String { kind.rawValue }

    public init(kind: JarvisNoteGroupKind, notes: [VaultNoteSummary]) {
        self.kind = kind
        self.notes = notes
    }
}

/// A folder in the Move sheet: its full path, its own name, how deep it sits and how many notes it holds.
public struct JarvisNoteFolderTarget: Identifiable, Equatable, Sendable {
    public let path: String
    public let name: String
    public let depth: Int
    public let count: Int
    public var id: String { path }

    public init(path: String, name: String, depth: Int, count: Int) {
        self.path = path
        self.name = name
        self.depth = depth
        self.count = count
    }
}

/// Pure list logic for the Notes screen: which folders the chips show, how notes are grouped by when they were
/// last changed, and the "Today 09:12" stamp under each title. Only what the backend sends is used.
public enum JarvisNotesGrouping {
    public static func date(_ iso: String) -> Date? {
        JarvisInsightsDates.parse(iso)
    }

    /// Top-level folders with the number of notes in each, most notes first, then by name.
    public static func folderCounts(_ notes: [VaultNoteSummary]) -> [(name: String, count: Int)] {
        var counts: [String: Int] = [:]
        for note in notes where !note.folder.isEmpty { counts[note.folder, default: 0] += 1 }
        return counts.map { (name: $0.key, count: $0.value) }.sorted {
            $0.count != $1.count ? $0.count > $1.count : $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }

    /// Where a note sits, as passive text on its row: the whole folder path, so a note in a subfolder of the chosen
    /// folder says which one. Nil for a note at the vault root.
    public static func location(_ note: VaultNoteSummary) -> String? {
        let path = note.directory.isEmpty ? note.folder : note.directory
        return path.isEmpty ? nil : path.split(separator: "/").joined(separator: " / ")
    }

    /// The folder a note sits in, from its own path: "" for a note at the vault root.
    public static func directory(of note: VaultNoteSummary) -> String {
        note.path.split(separator: "/").dropLast().joined(separator: "/")
    }

    /// One level of the Notes list (build 191: folders below Pinned instead of the folder chips). `notes` are the notes
    /// directly in `folder` ("" is the vault root), so root notes stay reachable; `folders` are its direct subfolders by
    /// name, each with the number of notes in it and below it. Folders come from the vault's folder list and from where
    /// notes sit, so one read failing does not hide a folder. Nothing is moved or written.
    public static func level(
        _ folder: String, notes: [VaultNoteSummary], directories: [String]
    ) -> (folders: [JarvisNoteFolderTarget], notes: [VaultNoteSummary]) {
        let depth = folder.isEmpty ? 0 : folder.split(separator: "/").count
        let here = notes.filter { directory(of: $0) == folder }
        var children = Set<String>()
        for path in directories + notes.map(directory(of:)) {
            guard folder.isEmpty || path.hasPrefix(folder + "/") else { continue }
            let parts = path.split(separator: "/")
            guard parts.count > depth else { continue }
            children.insert(parts.prefix(depth + 1).joined(separator: "/"))
        }
        let folders = children.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map { path in
            JarvisNoteFolderTarget(
                path: path, name: path.split(separator: "/").last.map(String.init) ?? path, depth: depth,
                count: notes.filter { let dir = directory(of: $0); return dir == path || dir.hasPrefix(path + "/") }.count
            )
        }
        return (folders, here)
    }

    /// Every folder a note can be moved into, subfolders included, in tree order. A folder's count covers the notes
    /// in it and in the folders below it.
    public static func moveTargets(notes: [VaultNoteSummary], directories: [String]) -> [JarvisNoteFolderTarget] {
        var all = Set<String>()
        for path in directories + notes.map(\.directory) where !path.isEmpty {
            var current = ""
            for part in path.split(separator: "/") {
                current = current.isEmpty ? String(part) : current + "/" + String(part)
                all.insert(current)
            }
        }
        func count(_ path: String) -> Int {
            notes.filter { $0.directory == path || $0.directory.hasPrefix(path + "/") }.count
        }
        func children(of parent: String) -> [String] {
            all.filter { path in
                guard parent.isEmpty || path.hasPrefix(parent + "/") else { return false }
                return !path.dropFirst(parent.isEmpty ? 0 : parent.count + 1).contains("/")
            }
        }
        var result: [JarvisNoteFolderTarget] = []
        func walk(_ parent: String, depth: Int) {
            let ranked = children(of: parent).map { (path: $0, count: count($0)) }.sorted {
                $0.count != $1.count ? $0.count > $1.count : $0.path.localizedStandardCompare($1.path) == .orderedAscending
            }
            for child in ranked {
                result.append(JarvisNoteFolderTarget(
                    path: child.path, name: child.path.split(separator: "/").last.map(String.init) ?? child.path,
                    depth: depth, count: child.count
                ))
                walk(child.path, depth: depth + 1)
            }
        }
        walk("", depth: 0)
        return result
    }

    /// Pinned notes first in the owner's pin order, then the rest by last change: today, the last seven days, earlier.
    /// A folder limits the list to the notes whose top-level folder it is, so its subfolders' notes are in it too; an
    /// empty folder shows every note. Within a day group the stored sort applies: by last change, or by title.
    public static func groups(
        notes: [VaultNoteSummary], pinned: [String], folder: String, sort: JarvisNoteSort = .updated,
        now: Date = Date(), calendar: Calendar = .current
    ) -> [JarvisNoteGroup] {
        let scoped = folder.isEmpty ? notes : notes.filter { $0.folder == folder }
        let byPath = Dictionary(scoped.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
        let pinnedNotes = pinned.compactMap { byPath[$0] }
        let pinnedPaths = Set(pinnedNotes.map(\.path))
        let dated = scoped.filter { !pinnedPaths.contains($0.path) }.map { ($0, date($0.updatedAt)) }
        let sorted = dated.sorted { left, right in
            switch (left.1, right.1) {
            case let (a?, b?): return a != b ? a > b : left.0.path < right.0.path
            case (nil, _?): return false
            case (_?, nil): return true
            case (nil, nil): return left.0.path < right.0.path
            }
        }
        var today: [VaultNoteSummary] = []
        var week: [VaultNoteSummary] = []
        var earlier: [VaultNoteSummary] = []
        for (note, modified) in sorted {
            guard let modified else { earlier.append(note); continue }
            if calendar.isDate(modified, inSameDayAs: now) {
                today.append(note)
            } else if let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: modified), to: calendar.startOfDay(for: now)).day,
                      days >= 0, days < 7 {
                week.append(note)
            } else {
                earlier.append(note)
            }
        }
        func ordered(_ group: [VaultNoteSummary]) -> [VaultNoteSummary] {
            sort == .updated ? group : group.sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        }
        return [
            JarvisNoteGroup(kind: .pinned, notes: pinnedNotes),
            JarvisNoteGroup(kind: .today, notes: ordered(today)),
            JarvisNoteGroup(kind: .week, notes: ordered(week)),
            JarvisNoteGroup(kind: .earlier, notes: ordered(earlier)),
        ].filter { !$0.notes.isEmpty }
    }

    /// "Today 09:12", "Yesterday 18:40", "Mon 14:20" within the last week, otherwise "12 Mar" (with the year when it
    /// is not this year). An unreadable stamp is returned as it came.
    public static func stamp(_ iso: String, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let modified = date(iso) else { return iso }
        func text(_ format: String) -> String {
            let key = "en_GB|\(calendar.identifier)|\(calendar.timeZone.identifier)|format|\(format)"
            return JarvisDateFormatterCache.shared.formatter(for: key) { formatter in
                formatter.locale = Locale(identifier: "en_GB")
                formatter.calendar = calendar
                formatter.timeZone = calendar.timeZone
                formatter.dateFormat = format
            }.string(from: modified)
        }
        if calendar.isDate(modified, inSameDayAs: now) { return "Today " + text("HH:mm") }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: modified), to: calendar.startOfDay(for: now)).day ?? 0
        if days == 1 { return "Yesterday " + text("HH:mm") }
        if days > 1, days < 7 { return text("EEE HH:mm") }
        return calendar.isDate(modified, equalTo: now, toGranularity: .year) ? text("d MMM") : text("d MMM yyyy")
    }
}
