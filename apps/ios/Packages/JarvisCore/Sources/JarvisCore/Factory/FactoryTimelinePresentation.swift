import Foundation

// What the Releases timeline writes (#3005). Figures and movements are the server's; this only lays them out.

/// One figure at one moment: what it was, and what came and went.
public struct FactoryTimelineCell: Equatable, Identifiable, Sendable {
    public let group: FactoryTimelineGroup
    /// Nil is unknown, never shown as zero.
    public let total: Int?
    /// Nil when the movements behind this total are not known.
    public let added: Int?
    public let removed: Int?

    public var id: String { group.id }
    public var isUnchanged: Bool { added == 0 && removed == 0 }

    public func spoken(doneHours: Int) -> String {
        var words = "\(group.title(doneHours: doneHours)) \(total.map(String.init) ?? "unknown")"
        if let added, added > 0 { words += ", \(added) added" }
        if let removed, removed > 0 { words += ", \(removed) removed" }
        return words
    }

    /// A total is only ever a reading's own figure, and movements are shown only beside the total they add up to.
    public static func cells(
        counts: FactoryTimelineCounts?, changes: FactoryTimelineChange?
    ) -> [FactoryTimelineCell] {
        FactoryTimelineGroup.allCases.map { group in
            let total = counts?[group]
            let change = changes?.groups[group]
            let agreed = total.flatMap { total in change.flatMap { $0.after == nil || $0.after == total ? $0 : nil } }
            return FactoryTimelineCell(
                group: group, total: total, added: agreed?.addedCount, removed: agreed?.removedCount)
        }
    }

    /// An Overview made longer ago than the server's own recheck interval is not Now.
    public static let overviewStandsInFor: TimeInterval = 15 * 60

    /// Now with today's movements, for the figures that stay at the top. Once the timeline has answered, only its own
    /// reading of Now is shown. Before that a just-made Overview stands in, without movements: today's were counted on
    /// the timeline's own reading.
    public static func header(
        timeline: FactoryReleaseTimeline?, overview: FactoryOverview?, now: Date
    ) -> [FactoryTimelineCell] {
        let read = timeline?.now.counts
        let standIn = overview.flatMap { report -> FactoryTimelineCounts? in
            guard timeline == nil, !report.stale, let made = FactoryOverviewTime.date(report.generatedAt),
                  now.timeIntervalSince(made) < overviewStandsInFor else { return nil }
            return report.timelineCounts
        }
        let clock = FactoryTimelineClock(timeZone: timeline?.timeZone, now: now, locale: .current)
        let today = timeline?.today.flatMap { $0.date == clock.day(now) ? $0 : nil }
        return cells(counts: read ?? standIn, changes: read == nil ? nil : today?.changes)
    }
}

public extension FactoryOverview {
    var timelineCounts: FactoryTimelineCounts? {
        counts.tests.map { tests in
            FactoryTimelineCounts(queued: counts.queued, working: counts.working, toTest: tests, done: counts.done)
        }
    }
}

public struct FactoryTimelineRow: Equatable, Identifiable, Sendable {
    /// `unconfirmed`: nothing is proven to have reached users, also when the run was green.
    public enum Mark: Equatable, Sendable { case now, testflight, server, unconfirmed, failed, cancelled }

    public let id: String
    /// What the detail read asks for; nil when there is nothing to open.
    public let detailID: String?
    public let mark: Mark
    public let title: String
    public let note: String?
    public let time: String?
    public let cells: [FactoryTimelineCell]
    /// Why figures are missing, late or counted from further back.
    public let remark: String?

    public func spoken(doneHours: Int) -> String {
        let head = [title, time, note].compactMap { $0 }.joined(separator: ", ")
        let figures = cells.map { $0.spoken(doneHours: doneHours) }.joined(separator: ". ")
        return [head, figures, remark].compactMap { $0 }.joined(separator: ". ")
    }
}

public struct FactoryTimelineLedger: Equatable, Sendable {
    public enum Entry: Equatable, Identifiable, Sendable {
        case row(FactoryTimelineRow)
        case gap(id: String, text: String)

        public var id: String {
            switch self {
            case .row(let row): row.id
            case .gap(let id, _): id
            }
        }
    }

    public struct Day: Equatable, Identifiable, Sendable {
        public let id: String
        public let title: String
        public let facts: String
        public let cells: [FactoryTimelineCell]
        public let entries: [Entry]
    }

    /// A gap between two releases this long is said.
    public static let quietAfter: TimeInterval = 4 * 3_600
    /// An observation this long after its release says when it was made.
    public static let lateAfter: TimeInterval = 120
    public static let nowID = "now"

    public let days: [Day]
    /// Where today's movements are counted from, when that is not midnight.
    public let todayFrom: String?
    public let footnote: String?
    public let hasEarlier: Bool

    private struct Placed {
        let row: FactoryTimelineRow
        let at: Date
        let day: String
        let since: FactoryTimelineChange.Since?
    }

    public init(
        timeline: FactoryReleaseTimeline, uploading: [Int] = [], now: Date, locale: Locale
    ) {
        let clock = FactoryTimelineClock(timeZone: timeline.timeZone, now: now, locale: locale)
        let read = FactoryOverviewTime.date(timeline.now.observedAt ?? timeline.generatedAt) ?? now
        let readDay = clock.day(read)
        let currentDay = clock.day(now)

        var placed = [Self.nowRow(timeline, uploading: uploading, at: read, day: readDay, clock: clock)]
        for day in timeline.days {
            placed += day.points.map { Self.pointRow($0, day: day.date, clock: clock) }
        }
        let names = Dictionary(
            timeline.days.flatMap { day in day.points.map { ($0.id, Self.name($0)) } },
            uniquingKeysWith: { first, _ in first })

        let gaps = (timeline.gaps ?? []).compactMap { gap -> (from: Date, to: Date)? in
            guard let from = FactoryOverviewTime.date(gap.from),
                  let to = FactoryOverviewTime.date(gap.to) else { return nil }
            return (from, to)
        }
        var entries: [String: [Entry]] = [:]
        for (index, item) in placed.enumerated() {
            let older = index + 1 < placed.count ? placed[index + 1] : nil
            var row = item.row
            // A movement counted from further back than the row below, or over unrecorded releases, says from where.
            if let since = item.since {
                let skipped = since.skippedPoints ?? 0
                let isFurther = older.map { since.pointId != $0.row.id } ?? false
                if isFurther || skipped > 0,
                   let from = since.pointId.flatMap({ names[$0] })
                       ?? since.at.flatMap(FactoryOverviewTime.date).map(clock.stamp) {
                    let missing = skipped > 0 ? ", \(skipped) not recorded" : ""
                    row = row.remarking("since \(from)\(missing)")
                }
            }
            entries[item.day, default: []].append(.row(row))
            guard let older else { continue }
            if let gap = gaps.first(where: { $0.from < item.at && $0.to > older.at }) {
                entries[item.day, default: []].append(
                    .gap(id: "gap-\(row.id)", text: "Not recorded \(clock.span(gap.from, gap.to))"))
            } else if item.day == older.day, item.at.timeIntervalSince(older.at) >= Self.quietAfter {
                let hours = Int((item.at.timeIntervalSince(older.at) / 3_600).rounded())
                entries[item.day, default: []].append(.gap(id: "gap-\(row.id)", text: "\(hours)h without a release"))
            }
        }

        let records = Dictionary(timeline.days.map { ($0.date, $0) }, uniquingKeysWith: { first, _ in first })
        let dates = Set(timeline.days.map(\.date) + [readDay]).sorted(by: >)
        days = dates.map { date in
            let record = records[date]
            let today = timeline.today.flatMap { $0.date == date ? $0 : nil }
            let changes = record?.changes ?? today?.changes
            var facts = Self.facts(record?.points ?? [])
            if let from = Self.start(of: date, since: changes?.since, clock: clock) { facts += " · from \(from)" }
            if record?.incomplete == true || changes?.incomplete == true { facts += " · may be incomplete" }
            if date == dates.last && timeline.nextBefore != nil { facts += " · more to load" }
            return Day(
                id: date, title: clock.dayTitle(date), facts: facts,
                cells: FactoryTimelineCell.cells(
                    counts: record?.counts ?? (date == readDay ? timeline.now.counts : nil), changes: changes),
                entries: entries[date] ?? [])
        }
        todayFrom = timeline.today.flatMap {
            $0.date == currentDay ? Self.start(of: $0.date, since: $0.changes?.since, clock: clock) : nil
        }
        hasEarlier = timeline.nextBefore != nil
        footnote = timeline.nextBefore == nil
            ? timeline.historySince.flatMap(FactoryOverviewTime.date).map { "Recorded since \(clock.stamp($0))." }
            : nil
    }

    /// Nil when that row is no longer loaded.
    public func row(_ id: String) -> FactoryTimelineRow? {
        for day in days {
            for case .row(let row) in day.entries where row.id == id { return row }
        }
        return nil
    }

    private static func nowRow(
        _ timeline: FactoryReleaseTimeline, uploading: [Int], at: Date, day: String, clock: FactoryTimelineClock
    ) -> Placed {
        let reading = timeline.now
        var remarks: [String] = []
        switch reading.status {
        case .pending: remarks.append("Counting\u{2026}")
        case .unavailable: remarks.append("Not available")
        case .ready: if reading.stale == true { remarks.append("Not rechecked") }
        }
        if reading.incomplete == true || reading.changes?.incomplete == true { remarks.append("May be incomplete") }
        let note = uploading.isEmpty
            ? nil : "build \(uploading.map(String.init).joined(separator: ", ")) uploading"
        let row = FactoryTimelineRow(
            id: nowID, detailID: reading.id, mark: .now, title: "Now", note: note, time: nil,
            cells: FactoryTimelineCell.cells(counts: reading.counts, changes: reading.changes),
            remark: remarks.isEmpty ? nil : remarks.joined(separator: " · "))
        return Placed(row: row, at: at, day: day, since: reading.changes?.since)
    }

    private static func pointRow(
        _ point: FactoryTimelinePoint, day: String, clock: FactoryTimelineClock
    ) -> Placed {
        let at = FactoryOverviewTime.date(point.at) ?? .distantPast
        var notes: [String] = []
        switch point.outcome {
        case .failure: notes.append("failed")
        case .cancelled: notes.append("cancelled")
        case .success:
            if point.delivery == .nothing {
                notes.append(point.kind == .server ? "nothing deployed" : "nothing uploaded")
            }
            if point.delivery == .unconfirmed { notes.append("unconfirmed") }
        }
        if point.outcome != .success && point.delivery == .live { notes.append("partly live") }
        if let count = point.issueCount, count > 0, point.outcome == .success {
            notes.append("\(count) change\(count == 1 ? "" : "s")")
        }
        if point.attempt.map({ $0 > 1 }) == true { notes.append("attempt \(point.attempt ?? 0)") }
        var remarks: [String] = []
        let isObserved = point.observation == .observed
        switch point.observation {
        case .missed: remarks.append("Not recorded")
        case .pending: remarks.append("Counting\u{2026}")
        case .observed:
            if point.incomplete == true || point.changes?.incomplete == true { remarks.append("May be incomplete") }
            if let observed = point.observedAt.flatMap(FactoryOverviewTime.date),
               observed.timeIntervalSince(at) >= lateAfter {
                remarks.append("Counted \(clock.time(observed))")
            }
        }
        let isDelivered = point.delivery == .uploaded || point.delivery == .live
        let mark: FactoryTimelineRow.Mark = switch point.outcome {
        case .failure: .failed
        case .cancelled: .cancelled
        case .success: !isDelivered ? .unconfirmed : point.kind == .testflight ? .testflight : .server
        }
        let row = FactoryTimelineRow(
            id: point.id, detailID: point.id, mark: mark, title: name(point),
            note: notes.isEmpty ? nil : notes.joined(separator: " · "), time: clock.time(at),
            cells: FactoryTimelineCell.cells(
                counts: isObserved ? point.counts : nil, changes: isObserved ? point.changes : nil),
            remark: remarks.isEmpty ? nil : remarks.joined(separator: " · "))
        return Placed(row: row, at: at, day: day, since: isObserved ? point.changes?.since : nil)
    }

    public static func name(_ point: FactoryTimelinePoint) -> String {
        switch point.kind {
        case .testflight: point.build.map { "Build \($0)" } ?? "TestFlight"
        case .server: point.target == "Runner deploy" ? "Runner" : "Server"
        }
    }

    /// A green run alone is not counted as a release; only an upload or a verified live deploy is.
    private static func facts(_ points: [FactoryTimelinePoint]) -> String {
        let builds = points.filter { $0.kind == .testflight && $0.delivery == .uploaded }.count
        let servers = points.filter { $0.kind == .server && $0.delivery == .live }.count
        let unconfirmed = points.filter { $0.outcome == .success && $0.delivery == .unconfirmed }.count
        let failed = points.filter { $0.outcome == .failure }.count
        let cancelled = points.filter { $0.outcome == .cancelled }.count
        let parts = [
            builds > 0 ? "\(builds) build\(builds == 1 ? "" : "s")" : nil,
            servers > 0 ? "\(servers) server" : nil,
            unconfirmed > 0 ? "\(unconfirmed) unconfirmed" : nil,
            failed > 0 ? "\(failed) failed" : nil,
            cancelled > 0 ? "\(cancelled) cancelled" : nil,
        ].compactMap { $0 }
        return parts.isEmpty ? "no release" : parts.joined(separator: " · ")
    }

    /// The baseline of a day's movements when it is not the day's first minute.
    private static func start(
        of day: String, since: FactoryTimelineChange.Since?, clock: FactoryTimelineClock
    ) -> String? {
        guard let at = since?.at.flatMap(FactoryOverviewTime.date) else { return nil }
        return clock.day(at) == day && clock.time(at) == "00:00" ? nil : clock.stamp(at)
    }

    /// Builds History shows uploading, only from a copy read just now and a run started recently.
    public static func uploadingBuilds(_ releases: FactoryReleaseView?, askedAt: Date?, now: Date) -> [Int] {
        guard let releases, let askedAt, now.timeIntervalSince(askedAt) < FactoryReadPolicy.freshFor else { return [] }
        let prefix = "Upload TestFlight build "
        return releases.workflowRuns.compactMap { run in
            guard run.status == "in_progress", run.workflow.hasPrefix(prefix),
                  let started = run.startedAt.flatMap(FactoryOverviewTime.date),
                  now.timeIntervalSince(started) < 2 * 3_600 else { return nil }
            return Int(run.workflow.dropFirst(prefix.count))
        }.sorted()
    }

    /// The issue's title without its number or the area it was filed under.
    public static func title(_ raw: String) -> String {
        let cleaned = JarvisHomeDelivery.headline(raw)
            .replacingOccurrences(of: "^[^\u{2014}:]{2,34}(\u{2014}|:)\\s+", with: "", options: .regularExpression)
        guard let first = cleaned.first, first.isLowercase,
              !(first == "i" && cleaned.dropFirst().first?.isUppercase == true) else { return cleaned }
        return first.uppercased() + cleaned.dropFirst()
    }

    /// Only a GitHub page of the project's own repository is opened.
    public static func githubURL(_ value: String?, repo: String) -> URL? {
        guard repo.range(of: #"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"#, options: .regularExpression) != nil,
              let value, let url = URL(string: value), url.scheme == "https", url.host == "github.com",
              url.path.hasPrefix("/\(repo)/"), !url.path.contains("..") else { return nil }
        return url
    }
}

/// The prepared ledger, kept while what it is made from stays the same, so a redraw or opening a release does not
/// lay the whole timeline out again.
public struct FactoryTimelineLedgerMemo: Sendable {
    private struct Key: Equatable {
        let timeline: FactoryReleaseTimeline
        let uploading: [Int]
        /// Today's title and clock words change with the day.
        let day: String
        let locale: String
    }

    private var key: Key?
    private var ledger: FactoryTimelineLedger?
    public private(set) var builds = 0

    public init() {}

    public mutating func ledger(
        for timeline: FactoryReleaseTimeline, uploading: [Int], now: Date, locale: Locale
    ) -> FactoryTimelineLedger {
        let day = FactoryTimelineClock(timeZone: timeline.timeZone, now: now, locale: locale).day(now)
        let wanted = Key(timeline: timeline, uploading: uploading, day: day, locale: locale.identifier)
        if wanted == key, let ledger { return ledger }
        let built = FactoryTimelineLedger(timeline: timeline, uploading: uploading, now: now, locale: locale)
        key = wanted
        ledger = built
        builds += 1
        return built
    }
}

private extension FactoryTimelineRow {
    func remarking(_ words: String) -> FactoryTimelineRow {
        FactoryTimelineRow(
            id: id, detailID: detailID, mark: mark, title: title, note: note, time: time, cells: cells,
            remark: [remark, words].compactMap { $0 }.joined(separator: " · "))
    }
}

/// Days and times in the timeline's own zone, so a day here is the day the server summed.
public struct FactoryTimelineClock: Sendable {
    private let calendar: Calendar
    private let now: Date
    private let locale: Locale

    public init(timeZone: String?, now: Date, locale: Locale) {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: timeZone ?? "Europe/Copenhagen")
            ?? TimeZone(identifier: "Europe/Copenhagen") ?? .current
        self.calendar = calendar
        self.now = now
        self.locale = locale
    }

    public func day(_ date: Date) -> String {
        let parts = calendar.dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    public func time(_ date: Date) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }

    public func endOfDay(_ date: Date) -> Date? { calendar.dateInterval(of: .day, for: date)?.end }

    /// "Today" or "Wed 30 Dec".
    public func dayTitle(_ day: String) -> String {
        if day == self.day(now) { return "Today" }
        let parts = day.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, let date = calendar.date(
            from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)) else { return day }
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "EEE d MMM"
        return formatter.string(from: date)
    }

    /// "Wed".
    public func weekday(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "EEE"
        return formatter.string(from: date)
    }

    public func stamp(_ date: Date) -> String { "\(dayTitle(day(date))) \(time(date))" }

    public func span(_ from: Date, _ to: Date) -> String {
        "\(stamp(from))\u{2013}\(day(from) == day(to) ? time(to) : stamp(to))"
    }
}

/// Items that moved the same way.
public struct FactoryTimelineMoveSection: Equatable, Identifiable, Sendable {
    public let from: FactoryTimelinePlace
    public let to: FactoryTimelinePlace
    public let count: Int
    public let numbers: [Int]

    public var id: String { "\(from.rawValue)-\(to.rawValue)" }
}

public struct FactoryTimelineItemFacts: Equatable, Sendable {
    public let number: Int
    public let title: String
    public let devices: String?
    /// Where Overview listed it, when that is known.
    public let place: FactoryTimelinePlace?
    public let now: String
    public let reported: String?
    public let builds: String
    public let server: String
    public let url: URL?
}

public extension FactoryTimelinePlace {
    var title: String {
        switch self {
        case .queued: "Queued"
        case .working: "Working"
        case .toTest: "To test"
        case .done: "Done"
        case .decision: "Needs you"
        case .new: "New"
        case .expired: "Older than 48 h"
        case .left: "Off the list"
        }
    }
}

public extension FactoryTimelinePoint {
    var heading: String {
        switch kind {
        case .testflight: build.map { "iPhone build \($0)" } ?? "TestFlight upload"
        case .server: target == "Runner deploy" ? "Runner release" : "Server release"
        }
    }

    /// The server's own words for what reached users, with a failure or cancellation first. An upload is never said to
    /// be installable.
    var stateWords: String {
        let ended: String? = switch outcome {
        case .failure: "Failed"
        case .cancelled: "Cancelled"
        case .success: nil
        }
        let reached = deliveryDetail.flatMap { $0.isEmpty ? nil : $0 } ?? {
            switch delivery {
            case .uploaded: "Uploaded to TestFlight"
            case .live: "Live"
            case .nothing: "Nothing was delivered"
            case .unconfirmed: "Delivery is not confirmed"
            }
        }()
        return [ended, reached].compactMap { $0 }.joined(separator: " \u{B7} ")
    }
}

public extension FactoryTimelineDetail {
    /// The largest movement first.
    var moveSections: [FactoryTimelineMoveSection] {
        (movements ?? []).filter { !$0.issues.isEmpty }.map { movement in
            FactoryTimelineMoveSection(
                from: movement.from, to: movement.to, count: movement.count ?? movement.issues.count,
                numbers: movement.issues)
        }.enumerated().sorted { left, right in
            left.element.count == right.element.count
                ? left.offset < right.offset : left.element.count > right.element.count
        }.map(\.element)
    }

    /// The exact counts say more moved than the sections list.
    var hasUnlistedMoves: Bool {
        let moves = movements ?? []
        if moves.contains(where: { ($0.count ?? $0.issues.count) > $0.issues.count }) { return true }
        guard let changes else { return false }
        return FactoryTimelineGroup.allCases.contains { group in
            let added = moves.filter { $0.to.rawValue == group.rawValue }.reduce(0) { $0 + $1.issues.count }
            let removed = moves.filter { $0.from.rawValue == group.rawValue }.reduce(0) { $0 + $1.issues.count }
            return changes.groups[group].addedCount > added || changes.groups[group].removedCount > removed
        }
    }

    /// The issues the release's commits name, each once.
    var releasedIssues: [Int] {
        var seen = Set<Int>()
        return (contents?.commits ?? []).flatMap { $0.issues ?? [] }.filter { seen.insert($0).inserted }
    }

    /// Commits whose issue is unknown, which are still in the release.
    var unlinkedCommits: [Contents.Commit] { (contents?.commits ?? []).filter { ($0.issues ?? []).isEmpty } }

    private var isShipped: Bool { point?.delivery != .nothing && point?.outcome == .success }

    var carriedTitle: String { isShipped ? "In this release" : "Not delivered" }

    /// Nil while what it carried is not known, so an unread release never counts as nothing.
    var carriedCount: Int? {
        let count = releasedIssues.count + unlinkedCommits.count
        return count > 0 || contents?.status == .complete ? count : nil
    }

    /// What can be trusted about the contents, in the server's own words for why not.
    var carriedNote: String? {
        let reason = contents?.reason.flatMap { $0.isEmpty ? nil : $0 }
        switch contents?.status {
        case .pending: return ["Still reading what it carried.", reason].compactMap { $0 }.joined(separator: " ")
        case .partial: return ["May be incomplete.", reason].compactMap { $0 }.joined(separator: " ")
        case .unknown, nil: return reason ?? "What it carried is not recorded."
        case .complete:
            guard releasedIssues.isEmpty && unlinkedCommits.isEmpty else { return nil }
            return isShipped ? "No change is named in its commits." : "Nothing shipped."
        }
    }

    func item(_ number: Int) -> Item? { items.first { $0.number == number } }

    /// An item's title, or its number while the server has none or its page has not arrived.
    func title(of number: Int) -> String {
        item(number)?.title.map(FactoryTimelineLedger.title) ?? "Issue #\(number)"
    }

    func facts(for item: Item, now: Date, timeZone: String?, locale: Locale) -> FactoryTimelineItemFacts {
        let clock = FactoryTimelineClock(timeZone: timeZone, now: now, locale: locale)
        let stamp = { (word: String, at: String) in
            [word, FactoryOverviewTime.date(at).map(clock.stamp)].compactMap { $0 }.joined(separator: " ")
        }
        let uploaded = Set(item.builds.filter { $0.delivery == .uploaded }.compactMap(\.build))
        let unconfirmed = Set(item.builds.filter { $0.delivery == .unconfirmed }.compactMap(\.build))
            .subtracting(uploaded)
        let builds = [
            uploaded.isEmpty ? nil : uploaded.sorted().suffix(4).map(String.init).joined(separator: ", "),
            unconfirmed.isEmpty ? nil
                : "\(unconfirmed.sorted().suffix(4).map(String.init).joined(separator: ", ")) unconfirmed",
        ].compactMap { $0 }.joined(separator: " · ")
        let newest = { (releases: [Item.Release]) in
            releases.max {
                (FactoryOverviewTime.date($0.at) ?? .distantPast) < (FactoryOverviewTime.date($1.at) ?? .distantPast)
            }
        }
        // What reached the server stays there, whatever a later run did.
        let server: String = if let live = newest(item.servers.filter({ $0.delivery == .live })) {
            stamp("live", live.at)
        } else if let last = newest(item.servers) {
            switch (last.outcome, last.delivery) {
            case (_, .unconfirmed): stamp("unconfirmed", last.at)
            case (.failure, _): stamp("failed", last.at)
            case (.cancelled, _): stamp("cancelled", last.at)
            default: stamp("not deployed", last.at)
            }
        } else {
            "\u{2013}"
        }
        let position: String = if let current = item.current {
            current.group.title + (current.stale == true || itemsCurrent == .stale ? " (not rechecked)" : "")
        } else {
            itemsCurrent == .unavailable ? "Not known" : "Off the list"
        }
        let devices = item.devices?.map { FactoryDevice(area: $0).label }.joined(separator: " + ")
        return FactoryTimelineItemFacts(
            number: item.number, title: title(of: item.number),
            devices: devices?.isEmpty == false ? devices : nil, place: item.current?.group, now: position,
            reported: item.openedAt.flatMap(FactoryOverviewTime.date).map { clock.dayTitle(clock.day($0)) },
            builds: builds.isEmpty ? "none recorded" : builds, server: server,
            url: FactoryTimelineLedger.githubURL(item.url, repo: project.repo))
    }
}
