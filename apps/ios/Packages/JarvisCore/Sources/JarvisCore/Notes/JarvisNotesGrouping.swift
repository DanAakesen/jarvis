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

/// Pure list logic for the Notes screen: which folders the chips show, how notes are grouped by when they were
/// last changed, and the "Today 09:12" stamp under each title. Only what the backend sends is used.
public enum JarvisNotesGrouping {
    public static func date(_ iso: String) -> Date? {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions.insert(.withFractionalSeconds)
        return fractional.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
    }

    /// Top-level folders with the number of notes in each, most notes first, then by name.
    public static func folderCounts(_ notes: [VaultNoteSummary]) -> [(name: String, count: Int)] {
        var counts: [String: Int] = [:]
        for note in notes where !note.folder.isEmpty { counts[note.folder, default: 0] += 1 }
        return counts.map { (name: $0.key, count: $0.value) }.sorted {
            $0.count != $1.count ? $0.count > $1.count : $0.name.localizedStandardCompare($1.name) == .orderedAscending
        }
    }

    /// Pinned notes first in the owner's pin order, then the rest by last change: today, the last seven days, earlier.
    /// A folder limits the list to the notes whose top-level folder it is; an empty folder shows every note.
    public static func groups(
        notes: [VaultNoteSummary], pinned: [String], folder: String,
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
        return [
            JarvisNoteGroup(kind: .pinned, notes: pinnedNotes),
            JarvisNoteGroup(kind: .today, notes: today),
            JarvisNoteGroup(kind: .week, notes: week),
            JarvisNoteGroup(kind: .earlier, notes: earlier),
        ].filter { !$0.notes.isEmpty }
    }

    /// "Today 09:12", "Yesterday 18:40", "Mon 14:20" within the last week, otherwise "12 Mar" (with the year when it
    /// is not this year). An unreadable stamp is returned as it came.
    public static func stamp(_ iso: String, now: Date = Date(), calendar: Calendar = .current) -> String {
        guard let modified = date(iso) else { return iso }
        func text(_ format: String) -> String {
            let formatter = DateFormatter()
            formatter.locale = Locale(identifier: "en_GB")
            formatter.calendar = calendar
            formatter.timeZone = calendar.timeZone
            formatter.dateFormat = format
            return formatter.string(from: modified)
        }
        if calendar.isDate(modified, inSameDayAs: now) { return "Today " + text("HH:mm") }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: modified), to: calendar.startOfDay(for: now)).day ?? 0
        if days == 1 { return "Yesterday " + text("HH:mm") }
        if days > 1, days < 7 { return text("EEE HH:mm") }
        return calendar.isDate(modified, equalTo: now, toGranularity: .year) ? text("d MMM") : text("d MMM yyyy")
    }
}
