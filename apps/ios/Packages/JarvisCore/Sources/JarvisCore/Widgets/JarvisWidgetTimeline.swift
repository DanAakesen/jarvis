import Foundation

public enum JarvisWidgetTopic: String, Sendable {
    case gym, factory, notes, home, agenda, voice, chat
    /// The GitHub-backed delivery overview of the Factory (#2688); a tap opens the Software Factory page.
    case delivery
    /// The release widgets (#3005); a tap opens a project's Releases.
    case releases
    /// The Home briefing: the Lock Screen widget glances at its current message and opens that message in the app.
    case briefing
    /// Opens Home straight into Dictate (#2301): the Dictate widget and Control Centre control.
    case dictate
}

/// What a widget, Lock Screen circle or control that starts Voice or Dictate shows: the word and the glyph of the
/// button it stands for in the app, so it says what it starts. Voice is the composer's waveform, Dictate is Home's
/// Dictate button; the microphone is never Voice's (build 189 drew it on the Voice control). Other topics have none.
public extension JarvisWidgetTopic {
    var launcherTitle: JarvisWidgetCopy? {
        switch self {
        case .voice: .voice
        case .dictate: .dictate
        default: nil
        }
    }

    /// The SF Symbol name; `JarvisIconName` holds the same spelling.
    var launcherSymbol: String? {
        switch self {
        case .voice: "waveform"
        case .dictate: "waveform.badge.plus"
        default: nil
        }
    }
}

/// The widgets, by identifier. The raw value is the WidgetKind `kind`, kept so installed widgets stay: the Delivery
/// small and medium kinds now draw the release widgets (#3005).
public enum JarvisWidgetKind: String, CaseIterable, Sendable {
    case gymSteps = "jarvis.widget.gym.steps"
    case gymWorkouts = "jarvis.widget.gym.workouts"
    case gymMedium = "jarvis.widget.gym.medium"
    case gymLarge = "jarvis.widget.gym.large"
    case factoryMedium = "jarvis.widget.factory.medium"
    case factoryLarge = "jarvis.widget.factory.large"
    case notesSmall = "jarvis.widget.notes.small"
    case notesMedium = "jarvis.widget.notes.medium"
    case notesLarge = "jarvis.widget.notes.large"
    case homeSmall = "jarvis.widget.home.small"
    case homeMedium = "jarvis.widget.home.medium"
    case homeLarge = "jarvis.widget.home.large"
    case agendaSmall = "jarvis.widget.agenda.small"
    case lockUpNext = "jarvis.widget.lock.upnext"
    case lockTasks = "jarvis.widget.lock.tasks"
    case lockFactory = "jarvis.widget.lock.factory"
    case lockTalk = "jarvis.widget.lock.talk"
    case dictateSmall = "jarvis.widget.dictate.small"
    case lockDictate = "jarvis.widget.lock.dictate"
    case releasesSmall = "jarvis.widget.delivery.small"
    case releasesMedium = "jarvis.widget.delivery.medium"
    case releasesLarge = "jarvis.widget.releases.large"

    public var topic: JarvisWidgetTopic {
        switch self {
        case .gymSteps, .gymWorkouts, .gymMedium, .gymLarge: .gym
        case .factoryMedium, .factoryLarge, .lockFactory: .factory
        case .releasesSmall, .releasesMedium, .releasesLarge: .releases
        case .notesSmall, .notesMedium, .notesLarge, .lockTasks: .notes
        case .homeSmall, .homeMedium, .homeLarge: .home
        case .agendaSmall: .agenda
        // The kind string is unchanged, so widgets already placed keep their place and now show the Home briefing.
        case .lockUpNext: .briefing
        case .lockTalk: .voice
        case .dictateSmall, .lockDictate: .dictate
        }
    }
}

/// What a widget shows for one topic.
public enum JarvisWidgetViewState<Value: Equatable & Sendable>: Equatable, Sendable {
    case loading
    case empty
    case error
    case offline
    /// Data to draw, including cached values when a refresh is overdue.
    case content(Value, isStale: Bool)
}

public enum JarvisWidgetPolicy {
    public static func refreshInterval(_ topic: JarvisWidgetTopic) -> TimeInterval {
        switch topic {
        case .gym: 30 * 60
        case .factory, .notes, .home, .agenda, .briefing, .voice, .chat, .dictate, .delivery, .releases: 15 * 60
        }
    }

    /// Data older than two refresh intervals is stale: a refresh was missed.
    public static func staleAfter(_ topic: JarvisWidgetTopic) -> TimeInterval {
        refreshInterval(topic) * 2
    }

    public static func resolve<Value: Codable & Equatable & Sendable>(
        _ section: JarvisWidgetSnapshot.Section<Value>,
        topic: JarvisWidgetTopic,
        generatedAt: (Value) -> Date,
        isEmpty: (Value) -> Bool,
        isStale: (Value) -> Bool = { _ in false },
        now: Date
    ) -> JarvisWidgetViewState<Value> {
        guard let value = section.value else {
            switch section.status {
            case .error: return .error
            case .offline: return .offline
            case .loading, .ok: return .loading
            }
        }
        if isEmpty(value) && section.status == .ok { return .empty }
        let aged = now.timeIntervalSince(generatedAt(value)) >= staleAfter(topic)
        return .content(value, isStale: aged || isStale(value) || section.status == .error || section.status == .offline)
    }
}

public struct JarvisWidgetEntry: Equatable, Sendable {
    public var date: Date
    public var language: JarvisAppLanguage
    public var composition: JarvisWidgetViewState<JarvisWidgetComposition> = .loading
    public var dayActivity: JarvisGymWidgetData.DayActivity?
    public var staleDayActivityAt: Date?
    public var rollingActivity: JarvisGymWidgetData.RollingActivity?
    public var staleRollingActivityAt: Date?
    public var gym: JarvisWidgetViewState<JarvisGymWidgetData>
    public var factory: JarvisWidgetViewState<JarvisFactoryWidgetData>
    public var notes: JarvisWidgetViewState<JarvisNotesWidgetData>
    public var home: JarvisWidgetViewState<JarvisHomeWidgetData>
    public var agenda: JarvisWidgetViewState<JarvisAgendaWidgetData> = .loading
    public var briefing: JarvisWidgetViewState<JarvisHomeBriefingWidgetData> = .loading
    public var delivery: JarvisWidgetViewState<JarvisDeliveryWidgetData> = .loading
    public var releases: JarvisWidgetViewState<JarvisReleaseWidgetData> = .loading
    public init(
        date: Date,
        language: JarvisAppLanguage,
        gym: JarvisWidgetViewState<JarvisGymWidgetData>,
        factory: JarvisWidgetViewState<JarvisFactoryWidgetData>,
        notes: JarvisWidgetViewState<JarvisNotesWidgetData> = .loading,
        home: JarvisWidgetViewState<JarvisHomeWidgetData> = .loading
    ) {
        self.date = date
        self.language = language
        self.gym = gym
        self.factory = factory
        self.notes = notes
        self.home = home
    }

    public static func placeholder(at date: Date = Date()) -> JarvisWidgetEntry {
        JarvisWidgetEntry(date: date, language: .default, gym: .loading, factory: .loading)
    }
}

public struct JarvisWidgetTimelinePlan: Equatable, Sendable {
    public var entries: [JarvisWidgetEntry]
    /// When WidgetKit should ask for a new timeline (`.after`).
    public var reloadAfter: Date
}

/// Turns the stored snapshot into scheduled timeline entries: one for now and one for each moment a section turns
/// stale, so staleness shows without a push update. A missing file is loading; an unreadable one is an error.
public enum JarvisWidgetTimeline {
    public static func plan(
        for load: JarvisWidgetSnapshotStore.LoadResult,
        topic: JarvisWidgetTopic,
        now: Date,
        calendar: Calendar = .current
    ) -> JarvisWidgetTimelinePlan {
        let snapshot: JarvisWidgetSnapshot?
        switch load {
        case .missing, .unreadable: snapshot = nil
        case .snapshot(let value): snapshot = value
        }

        func entry(at date: Date) -> JarvisWidgetEntry {
            guard let snapshot else {
                let missing = load == .missing
                var result = JarvisWidgetEntry(
                    date: date, language: .default,
                    gym: missing ? .loading : .error, factory: missing ? .loading : .error,
                    notes: missing ? .loading : .error, home: missing ? .loading : .error
                )
                result.composition = missing ? .loading : .error
                result.agenda = missing ? .loading : .error
                result.briefing = missing ? .loading : .error
                result.delivery = missing ? .loading : .error
                result.releases = missing ? .loading : .error
                return result
            }
            var notes = snapshot.notes
            notes.value = notes.value?.relative(to: date, calendar: calendar)
            var result = JarvisWidgetEntry(
                date: date,
                language: .default,
                gym: JarvisWidgetPolicy.resolve(
                    snapshot.gym, topic: .gym, generatedAt: \.generatedAt, isEmpty: \.isEmpty, now: date
                ),
                // An old or unchecked "nothing" is not an empty state: the widget draws it with its "As of" time.
                factory: JarvisWidgetPolicy.resolve(
                    snapshot.factory, topic: .factory, generatedAt: \.generatedAt,
                    isEmpty: {
                        $0.isEmpty && $0.isStale != true && $0.scope == nil
                            && date.timeIntervalSince($0.generatedAt) < JarvisWidgetPolicy.staleAfter(.factory)
                    },
                    isStale: { $0.isStale == true }, now: date
                ),
                notes: JarvisWidgetPolicy.resolve(
                    notes, topic: .notes, generatedAt: \.generatedAt, isEmpty: \.isEmpty, now: date
                ),
                home: JarvisWidgetPolicy.resolve(
                    snapshot.home, topic: .home, generatedAt: \.generatedAt, isEmpty: { _ in false },
                    isStale: { $0.isStale == true }, now: date
                )
            )
            result.composition = JarvisWidgetPolicy.resolve(snapshot.composition, topic: .gym, generatedAt: \.generatedAt,
                                                           isEmpty: { _ in false }, now: date)
            // A day without entries is still an answer ("Nothing planned"), not missing data.
            result.agenda = JarvisWidgetPolicy.resolve(snapshot.agenda, topic: .agenda, generatedAt: \.generatedAt,
                                                      isEmpty: { _ in false }, now: date)
            result.briefing = JarvisHomeBriefingWidgetData.resolve(snapshot.homeBriefing, now: date)
            // An old or unchecked "nothing" is not an empty state: the widget draws it with its "As of" time.
            result.delivery = JarvisWidgetPolicy.resolve(snapshot.delivery, topic: .delivery, generatedAt: \.generatedAt,
                                                        isEmpty: {
                $0.isEmpty && !$0.isStale && $0.scope == nil
                    && date.timeIntervalSince($0.generatedAt) < JarvisWidgetPolicy.staleAfter(.delivery)
            }, now: date)
            result.releases = JarvisWidgetPolicy.resolve(
                snapshot.releases, topic: .releases, generatedAt: \.observedAt, isEmpty: \.isEmpty,
                isStale: \.isServerStale, now: date
            )
            let daily = JarvisWidgetPolicy.resolve(snapshot.gym, topic: .gym, generatedAt: \.generatedAt,
                                                  isEmpty: { $0.dayActivity == nil }, now: date)
            if case let .content(gym, stale) = daily, calendar.isDate(gym.lastDay, inSameDayAs: date) {
                result.dayActivity = gym.dayActivity
                result.staleDayActivityAt = stale ? gym.generatedAt : nil
            }
            if let gym = snapshot.gym.value, let rolling = gym.rollingActivity(at: date, calendar: calendar) {
                result.rollingActivity = rolling
                let stale = snapshot.gym.status != .ok || !calendar.isDate(gym.lastDay, inSameDayAs: date)
                    || date.timeIntervalSince(gym.generatedAt) >= JarvisWidgetPolicy.staleAfter(.gym)
                result.staleRollingActivityAt = stale ? gym.generatedAt : nil
            }
            return result
        }

        // Each section the topic draws turns stale on its own schedule; the Home widgets draw all four.
        var generated: [(date: Date, topic: JarvisWidgetTopic)] = []
        if let snapshot {
            if topic == .gym, let date = snapshot.composition.value?.generatedAt { generated.append((date, .gym)) }
            if [.gym, .home].contains(topic), let date = snapshot.gym.value?.generatedAt { generated.append((date, .gym)) }
            if [.factory, .home].contains(topic), let date = snapshot.factory.value?.generatedAt { generated.append((date, .factory)) }
            if [.notes, .home].contains(topic), let date = snapshot.notes.value?.generatedAt { generated.append((date, .notes)) }
            if topic == .home, let date = snapshot.home.value?.generatedAt { generated.append((date, .home)) }
            if [.agenda, .home].contains(topic), let date = snapshot.agenda.value?.generatedAt { generated.append((date, .agenda)) }
            if topic == .briefing, let date = snapshot.homeBriefing.value?.generatedAt { generated.append((date, .briefing)) }
            if topic == .delivery, let date = snapshot.delivery.value?.generatedAt { generated.append((date, .delivery)) }
            if topic == .releases, let date = snapshot.releases.value?.observedAt { generated.append((date, .releases)) }
        }
        let staleDates = generated
            .map { $0.date.addingTimeInterval(JarvisWidgetPolicy.staleAfter($0.topic)) }
            .filter { $0 > now }
        var transitions = Set(staleDates)
        if (([.notes, .home].contains(topic) && snapshot?.notes.value != nil) || (topic == .gym && snapshot?.gym.value != nil)),
           let midnight = calendar.dateInterval(of: .day, for: now)?.end {
            transitions.insert(midnight)
        }
        // At midnight the release widgets name weekdays and drop yesterday's movements.
        if topic == .releases, snapshot?.releases.value != nil,
           let midnight = calendar.dateInterval(of: .day, for: now)?.end {
            transitions.insert(midnight)
        }
        // Up next moves on when an entry starts (its countdown ends) or ends, without waiting for a refresh.
        if [.agenda, .home].contains(topic), let events = snapshot?.agenda.value?.events {
            let moments = events.filter { !$0.allDay }.flatMap { [$0.start, $0.end] }.filter { $0 > now }
            transitions.formUnion(Set(moments).sorted().prefix(8))
            if let midnight = calendar.dateInterval(of: .day, for: now)?.end { transitions.insert(midnight) }
        }
        // The Home briefing moves to the next message in server order the moment one expires, without waiting for a refresh.
        if topic == .briefing, let entries = snapshot?.homeBriefing.value?.entries {
            transitions.formUnion(entries.map(\.expiresAt).filter { $0 > now })
        }
        let dates = [now] + transitions.sorted()
        return JarvisWidgetTimelinePlan(
            entries: dates.map(entry(at:)),
            reloadAfter: now.addingTimeInterval(JarvisWidgetPolicy.refreshInterval(topic))
        )
    }
}

/// The link a widget tap carries (`widgetURL`) and the app page it opens. The scheme is only ever handled by the
/// app's own `onOpenURL`; it carries no data beyond the topic, except a Home briefing tap, which names one message by
/// its id and revision (never its text).
public enum JarvisWidgetLink {
    public static let scheme = "jarvis-widget"

    public static func url(for topic: JarvisWidgetTopic) -> URL {
        URL(string: "\(scheme)://\(topic.rawValue)") ?? URL(fileURLWithPath: "/")
    }

    public static func destination(for url: URL) -> JarvisDestination? {
        guard url.scheme == scheme, let host = url.host, let topic = JarvisWidgetTopic(rawValue: host) else { return nil }
        switch topic {
        case .gym: return .health
        case .factory: return .softwareFactory
        case .delivery: return .softwareFactory
        case .releases: return .softwareFactory
        case .notes: return .notes
        case .home: return .today
        case .agenda: return .calendar
        case .briefing: return .today
        case .voice: return .voice
        case .chat: return .chat
        case .dictate: return .today
        }
    }

    /// Whether the link should also start Dictate once Home is showing.
    public static func startsDictate(_ url: URL) -> Bool {
        url.scheme == scheme && url.host == JarvisWidgetTopic.dictate.rawValue
    }

    /// One kind of work of one project, or one item of it (#2761). Only ids travel, never text.
    public static func url(for focus: FactoryWorkFocus) -> URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = JarvisWidgetTopic.delivery.rawValue
        components.queryItems = [
            focus.projectID.map { URLQueryItem(name: "project", value: $0) },
            URLQueryItem(name: "tone", value: focus.tone.rawValue),
            focus.issue.map { URLQueryItem(name: "issue", value: String($0)) },
        ].compactMap { $0 }
        return components.url ?? url(for: .delivery)
    }

    public static func factoryFocus(for url: URL) -> FactoryWorkFocus? {
        guard url.scheme == scheme, url.host == JarvisWidgetTopic.delivery.rawValue,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        func value(_ name: String) -> String? { items.first { $0.name == name }?.value }
        guard let tone = value("tone").flatMap(FactoryOverviewTone.init(rawValue:)) else { return nil }
        let project = value("project")
        if let project, !isValidFactoryID(project) { return nil }
        let issue = value("issue").flatMap { Int($0) }
        if let issue, issue < 1 { return nil }
        return FactoryWorkFocus(projectID: project, tone: tone, issue: issue)
    }

    /// A release widget's tap: that project's Releases.
    public static func url(forReleases projectID: String) -> URL {
        var components = URLComponents()
        components.scheme = scheme
        components.host = JarvisWidgetTopic.releases.rawValue
        components.queryItems = [URLQueryItem(name: "project", value: projectID)]
        return components.url ?? url(for: .releases)
    }

    /// Whether the link opens Releases, with or without naming a project.
    public static func opensReleases(_ url: URL) -> Bool {
        url.scheme == scheme && url.host == JarvisWidgetTopic.releases.rawValue
    }

    public static func releasesProject(for url: URL) -> String? {
        guard opensReleases(url),
              let project = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                  .queryItems?.first(where: { $0.name == "project" })?.value, isValidFactoryID(project)
        else { return nil }
        return project
    }

    /// A widget tap opens the project holding the work it leads with (#2761), never whichever was open last. Without
    /// exactly one such project it carries the topic only, which opens every project.
    public static func url(for kind: JarvisWidgetKind, entry: JarvisWidgetEntry) -> URL {
        switch kind {
        case .releasesSmall, .releasesMedium, .releasesLarge:
            if case .content(let data, _) = entry.releases { return url(forReleases: data.projectID) }
        case .factoryMedium, .factoryLarge, .lockFactory:
            if case .content(let factory, _) = entry.factory, let data = read(behind: factory, in: entry),
               let url = workURL(decisions: factory.count(.awaiting), tests: factory.count(.test), in: data) {
                return url
            }
        default:
            break
        }
        return url(for: kind.topic)
    }

    /// The item a delivery row shows. Without its project the app would have to guess one, so every project opens.
    public static func url(forItem item: JarvisDeliveryWidgetData.Item) -> URL {
        guard let project = item.projectId else { return url(for: .delivery) }
        return url(for: FactoryWorkFocus(projectID: project, tone: item.tone, issue: item.id))
    }

    /// The decision or test a Factory widget row shows. Nil for every other row, which then opens what the widget does.
    public static func url(forRow row: JarvisFactoryWidgetData.Task, entry: JarvisWidgetEntry) -> URL? {
        let tone: FactoryOverviewTone
        let prefix: String
        switch row.status {
        case .awaiting: (tone, prefix) = (.needsDan, "decision")
        case .test: (tone, prefix) = (.test, "test")
        default: return nil
        }
        guard case .content(let factory, _) = entry.factory, let data = read(behind: factory, in: entry),
              let item = data.items.filter({ $0.tone == tone }).enumerated()
                  .first(where: { row.id == "\(prefix)-\($0.offset)" })?.element,
              row.title == "#\(item.id) \(item.title)" else { return nil }
        return url(forItem: item)
    }

    /// The delivery copy the Factory figures were built from; a newer or older one says nothing about them.
    private static func read(
        behind factory: JarvisFactoryWidgetData, in entry: JarvisWidgetEntry
    ) -> JarvisDeliveryWidgetData? {
        guard case .content(let data, _) = entry.delivery, data.generatedAt == factory.generatedAt else { return nil }
        return data
    }

    /// The decisions, else the tests, when one project holds all of them. A count that also holds approvals, which
    /// belong to no project, is not located.
    private static func workURL(decisions: Int, tests: Int, in data: JarvisDeliveryWidgetData) -> URL? {
        let tone: FactoryOverviewTone = decisions > 0 ? .needsDan : .test
        let count = decisions > 0 ? decisions : tests
        guard count > 0, count == data.count(tone) else { return nil }
        let holders = (data.projects ?? []).filter { (tone == .needsDan ? $0.decisions : $0.tests) > 0 }
        guard holders.count == 1, let project = holders.first else { return nil }
        let listed = data.items.filter { $0.tone == tone && $0.projectId == project.id }
        return url(for: FactoryWorkFocus(projectID: project.id, tone: tone, issue: count == 1 ? listed.first?.id : nil))
    }
}
