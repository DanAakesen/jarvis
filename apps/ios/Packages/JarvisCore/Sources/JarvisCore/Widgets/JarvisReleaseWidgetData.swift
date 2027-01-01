import Foundation

/// What the release widgets draw (#3005): the same reading as Releases, cut to Now and the latest releases, so their
/// figures are the page's.
public struct JarvisReleaseWidgetData: Codable, Equatable, Sendable {
    /// The large widget's rows below Now.
    public static let releaseLimit = 10

    /// One group, in the order queued, working, to test, done.
    public struct Figure: Codable, Equatable, Sendable {
        public let total: Int?
        public let added: Int?
        public let removed: Int?

        public init(total: Int?, added: Int? = nil, removed: Int? = nil) {
            self.total = total
            self.added = added
            self.removed = removed
        }

        init(_ cell: FactoryTimelineCell) {
            self.init(total: cell.total, added: cell.added, removed: cell.removed)
        }
    }

    public enum Mark: String, Codable, Sendable { case testflight, server, unconfirmed, failed, cancelled }

    public struct Release: Codable, Equatable, Identifiable, Sendable {
        public let id: String
        public let name: String
        public let mark: Mark
        public let at: Date
        public let figures: [Figure]

        public init(id: String, name: String, mark: Mark, at: Date, figures: [Figure]) {
            self.id = id
            self.name = name
            self.mark = mark
            self.at = at
            self.figures = figures
        }
    }

    public let projectID: String
    public let doneHours: Int
    public let timeZone: String
    /// When the server made the reading.
    public let observedAt: Date
    /// The server could not recheck it.
    public let isServerStale: Bool
    /// Now, with the movements since the last release.
    public let now: [Figure]
    /// Now's totals with the movements of `day`.
    public let today: [Figure]
    public let day: String
    /// Where the day's movements start, when that is not its midnight.
    public let todayFrom: Date?
    public let releases: [Release]
    /// The repository read, when its request began and when the server made the answer; nil only in a copy saved
    /// before they were kept.
    public let repo: String?
    public let askedAt: Date?
    public let generatedAt: Date?

    public init(
        projectID: String, doneHours: Int, timeZone: String, observedAt: Date, isServerStale: Bool, now: [Figure],
        today: [Figure], day: String, todayFrom: Date?, releases: [Release], repo: String? = nil,
        askedAt: Date? = nil, generatedAt: Date? = nil
    ) {
        self.projectID = projectID
        self.doneHours = doneHours
        self.timeZone = timeZone
        self.observedAt = observedAt
        self.isServerStale = isServerStale
        self.now = now
        self.today = today
        self.day = day
        self.todayFrom = todayFrom
        self.releases = releases
        self.repo = repo
        self.askedAt = askedAt
        self.generatedAt = generatedAt
    }

    public init(timeline: FactoryReleaseTimeline, askedAt: Date? = nil) {
        let observed = FactoryOverviewTime.date(timeline.now.observedAt ?? timeline.generatedAt) ?? .distantPast
        let locale = Locale(identifier: "en_GB")
        let clock = FactoryTimelineClock(timeZone: timeline.timeZone, now: observed, locale: locale)
        let ledger = FactoryTimelineLedger(timeline: timeline, now: observed, locale: locale)
        let times = Dictionary(
            timeline.days.flatMap(\.points).map { ($0.id, $0.at) }, uniquingKeysWith: { first, _ in first })
        let rows = ledger.days.flatMap(\.entries).compactMap { entry -> Release? in
            guard case .row(let row) = entry, let at = times[row.id].flatMap(FactoryOverviewTime.date) else {
                return nil
            }
            let mark: Mark = switch row.mark {
            case .testflight: .testflight
            case .server: .server
            case .unconfirmed, .now: .unconfirmed
            case .failed: .failed
            case .cancelled: .cancelled
            }
            return Release(id: row.id, name: row.title, mark: mark, at: at, figures: row.cells.map(Figure.init))
        }
        let day = clock.day(observed)
        let header = FactoryTimelineCell.header(timeline: timeline, overview: nil, now: observed).map(Figure.init)
        let since = timeline.today.flatMap { $0.date == day ? $0.changes?.since?.at : nil }
            .flatMap(FactoryOverviewTime.date)
        self.init(
            projectID: timeline.project.id, doneHours: timeline.doneWindowHours ?? 48,
            timeZone: timeline.timeZone ?? "Europe/Copenhagen", observedAt: observed,
            isServerStale: timeline.now.stale == true,
            now: ledger.row(FactoryTimelineLedger.nowID)?.cells.map(Figure.init) ?? [],
            today: header, day: day,
            todayFrom: since.flatMap { clock.day($0) == day && clock.time($0) == "00:00" ? nil : $0 },
            releases: Array(rows.prefix(Self.releaseLimit)), repo: timeline.project.repo, askedAt: askedAt,
            generatedAt: FactoryOverviewTime.date(timeline.generatedAt))
    }

    public var isEmpty: Bool { releases.isEmpty && now.allSatisfy { $0.total == nil } }

    /// One group's figure as VoiceOver says it.
    public static func spoken(_ group: FactoryTimelineGroup, _ figure: Figure, doneHours: Int) -> String {
        FactoryTimelineCell(group: group, total: figure.total, added: figure.added, removed: figure.removed)
            .spoken(doneHours: doneHours)
    }

    private func clock(_ date: Date, _ locale: Locale) -> FactoryTimelineClock {
        FactoryTimelineClock(timeZone: timeZone, now: date, locale: locale)
    }

    /// Today's movements belong to the day they were counted on; past its midnight only the totals remain.
    public func today(at date: Date) -> [Figure] {
        clock(date, .current).day(date) == day ? today : today.map { Figure(total: $0.total) }
    }

    /// "Today", or where it starts when that is not midnight.
    public func todayTitle(at date: Date) -> String {
        let clock = clock(date, .current)
        guard clock.day(date) == day, let todayFrom else { return "Today" }
        return "Since \(clock.time(todayFrom))"
    }

    /// "22:59", with the weekday when the reading is from an earlier day.
    public func asOf(at date: Date, locale: Locale) -> String {
        let clock = clock(date, locale)
        return clock.day(observedAt) == clock.day(date)
            ? clock.time(observedAt) : "\(clock.weekday(observedAt)) \(clock.time(observedAt))"
    }

    /// The timeline's next midnight, whatever zone the phone is in.
    public func nextMidnight(after date: Date) -> Date? { clock(date, .current).endOfDay(date) }

    /// A release's time today, else its weekday.
    public func when(_ release: Release, at date: Date, locale: Locale) -> String {
        let clock = clock(date, locale)
        return clock.day(release.at) == clock.day(date) ? clock.time(release.at) : clock.weekday(release.at)
    }

    /// What one read of the timeline brought.
    public enum Read: Equatable, Sendable {
        case reading(JarvisReleaseWidgetData)
        /// A read that did not answer; `repo` when the project list named it.
        case failed(projectID: String, repo: String?, isOffline: Bool, askedAt: Date)
        /// Access is withdrawn, the server has no timeline or there is no project to show.
        case unavailable(askedAt: Date)

        /// What a failed read means for the widgets: withdrawn access removes the figures, anything temporary keeps
        /// them. Nil says nothing, when the stored sign-in could not be read while locked or signing in handles it.
        /// `isRevoked`: the server rejected that sign-in.
        public static func failure(
            _ error: any Error, projectID: String?, repo: String?, askedAt: Date, isOffline: Bool, isRevoked: Bool
        ) -> Read? {
            switch error as? JarvisClientError {
            case .signInRequired: return isRevoked ? .unavailable(askedAt: askedAt) : nil
            case .tokenStoreFailure: return nil
            default: break
            }
            if JarvisReadFailure.withdrawsValue(error) { return .unavailable(askedAt: askedAt) }
            return projectID.map { .failed(projectID: $0, repo: repo, isOffline: isOffline, askedAt: askedAt) }
        }
    }

    /// The section after a read: an older answer never replaces a newer one, also after figures were removed, a
    /// temporary failure keeps this repository's last reading and another's figures are never kept.
    public static func section(
        after read: Read, over stored: JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData>
    ) -> JarvisWidgetSnapshot.Section<JarvisReleaseWidgetData> {
        let kept = stored.value
        let latest = kept?.order.0 ?? stored.removedAt
        switch read {
        case .reading(let data):
            if let kept, data.order < kept.order { return stored }
            if let removedAt = stored.removedAt, data.order.0 <= removedAt { return stored }
            return .init(status: .ok, value: data)
        case .failed(let projectID, let repo, let isOffline, let askedAt):
            // A request begun before what is shown says nothing about it.
            if let latest, latest > askedAt { return stored }
            let isSame = kept?.projectID == projectID && (repo == nil || kept?.repo == repo)
            return .init(
                status: isOffline ? .offline : .error, value: isSame ? kept : nil,
                removedAt: isSame || kept == nil ? stored.removedAt : askedAt)
        case .unavailable(let askedAt):
            if let latest, latest > askedAt { return stored }
            return .init(status: .error, value: nil, removedAt: askedAt)
        }
    }

    /// The later request wins, as on the Releases page; the same request by when the server made its answer. An
    /// observation time is compared with neither.
    private var order: (Date, Date) {
        let made = generatedAt ?? observedAt
        return (askedAt ?? made, made)
    }
}
