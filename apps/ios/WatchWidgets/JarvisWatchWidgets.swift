import JarvisCore
import SwiftUI
import WidgetKit

/// What the complications read: the snapshots the Watch app already saved in the App Group. A complication never
/// calls the network. The app reloads the timelines when it saves a snapshot, signs out or loses the phone; the
/// timelines below also ask for a reload when a snapshot would expire.
private enum WatchWidgetStore {
    typealias Snapshots = (health: WatchHealthSnapshot?, dashboard: WatchDashboardSnapshot?)
    static func load() -> Snapshots {
        JarvisPalette.shared.reloadFromDefaults()
        let store = WatchSnapshotStore.appGroup()
        let health = store?.load(.health).flatMap { try? JSONDecoder().decode(WatchHealthSnapshot.self, from: $0) }
        let dashboard = store?.load(.dashboard).flatMap { try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: $0) }
        return (health?.version == 1 ? health : nil, dashboard?.version == 1 ? dashboard : nil)
    }
}

struct WatchProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchEntry { .init(date: Date(), health: nil) }
    /// The widget gallery shows no real data; a snapshot taken for a face that is in use does.
    func getSnapshot(in context: Context, completion: @escaping (WatchEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : entry())
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchEntry>) -> Void) {
        let snapshots = WatchWidgetStore.load()
        let value = entry(at: Date(), snapshots)
        // Yesterday's numbers, tasks and brief must not show after midnight, and a finished event must not show as the
        // next one: an entry at each of those moments, never more than a handful.
        let midnight = WatchDay.nextMidnight(after: value.date, timeZoneID: snapshots.dashboard?.timeZoneID)
        let eventEnds: [Date] = (snapshots.dashboard?.agenda ?? []).filter { $0.allDay != true }.map(\.end)
        var moments: [Date?] = [value.health?.expiresAt(), value.health?.stepsExpireAt(), value.dashboard?.expiresAt(), midnight,
                                value.dashboard?.brief?.generatedAt.addingTimeInterval(900)]
        moments.append(contentsOf: eventEnds.map { Optional($0) })
        let expiries = moments.compactMap { $0 }.filter { $0 > value.date && $0 <= midnight }
        let entries = [value] + Array(Set(expiries)).sorted().map { entry(at: $0, snapshots) }
        completion(Timeline(entries: entries, policy: .after(value.date.addingTimeInterval(900))))
    }
    private func entry(at date: Date = Date(), _ snapshots: WatchWidgetStore.Snapshots = WatchWidgetStore.load()) -> WatchEntry {
        .init(date: date, health: snapshots.health, dashboard: snapshots.dashboard,
              dashboardStale: snapshots.dashboard != nil && snapshots.dashboard?.isCurrent(at: date) != true)
    }
}

/// Up next. One entry now, then one an hour before each event, at its start and at its end, so the Smart Stack can
/// raise the card by itself and a finished event never stays; a last one at midnight, when the agenda is no longer
/// today's. The agenda is the one the Watch app saved; the next reload is in an hour.
struct WatchUpNextProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchUpNextEntry { .init(date: Date()) }
    func getSnapshot(in context: Context, completion: @escaping (WatchUpNextEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : steps(now: Date()).first ?? placeholder(in: context))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchUpNextEntry>) -> Void) {
        let now = Date()
        completion(Timeline(entries: steps(now: now), policy: .after(now.addingTimeInterval(3600))))
    }
    private func steps(now: Date) -> [WatchUpNextEntry] {
        let dashboard = WatchWidgetStore.load().dashboard
        let timeZoneID = dashboard?.timeZoneID
        let midnight = WatchDay.nextMidnight(after: now, timeZoneID: timeZoneID)
        let agenda = dashboard.flatMap { WatchDay.isSameDay(now, $0.dayStart, timeZoneID: timeZoneID) ? $0.agenda : nil }
        let entries = WatchUpNext.steps(agenda, now: now, dayEnd: midnight).map { step in
            WatchUpNextEntry(
                date: step.date, event: step.event, agendaKnown: agenda != nil,
                relevance: step.event == nil ? nil : TimelineEntryRelevance(score: step.relevanceScore, duration: step.relevanceDuration))
        }
        return entries + [WatchUpNextEntry(date: midnight)]
    }
}

struct JarvisWatchHealthWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.steps, provider: WatchProvider()) { entry in
            WatchStepsGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.health.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Daily steps").description("Daily steps and what is left to reach your goal, read on your Watch.")
            .supportedFamilies([.accessoryRectangular])
    }
}
struct JarvisWatchTasksWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.tasks", provider: WatchProvider()) { entry in
            WatchTasksTodayGlance(entry: entry)
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.tasks.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Tasks Today").description("Remaining tasks due today.").supportedFamilies([.accessoryCircular])
    }
}
struct JarvisWatchActiveEnergyWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.active-energy", provider: WatchProvider()) { entry in
            WatchActiveEnergyGlance(entry: entry)
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.health.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Active energy").description("Kilocalories burned today, read on your Watch.")
            .supportedFamilies([.accessoryCircular])
    }
}
struct JarvisWatchDictateWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.dictate", provider: WatchProvider()) { _ in
            WatchActionGlance(icon: .micFill, label: "Dictate a message")
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.dictate.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Dictate").description("Dictate into a draft, then send manually.").supportedFamilies([.accessoryCircular])
    }
}
struct JarvisWatchVoiceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.voice", provider: WatchProvider()) { _ in
            WatchTalkGlance()
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.voice.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Talk").description("Start or resume a spoken conversation.").supportedFamilies([.accessoryCircular])
    }
}
/// A dedicated orb: it returns to the glance at the top and starts no capture, so it is safe to brush. Talk, Dictate
/// and the others keep their own complications; the orange Action Button belongs to Workout and is not touched.
struct JarvisWatchOrbWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.orb", provider: WatchProvider()) { _ in
            WatchOrbGlance()
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.dashboard.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Jarvis").description("Opens your glance. It starts nothing.").supportedFamilies([.accessoryCircular])
    }
}

struct JarvisWatchNutritionWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.nutrition", provider: WatchProvider()) { entry in
            WatchNutritionGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.nutrition.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Nutrition").description("Today's carbohydrates, fat and protein against your saved goals.")
            .supportedFamilies([.accessoryRectangular])
    }
}
struct JarvisWatchProteinLeftWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.protein-left", provider: WatchProvider()) { entry in
            WatchProteinLeftGlance(entry: entry)
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.nutrition.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Protein left").description("Grams left to reach today’s protein goal.")
            .supportedFamilies([.accessoryCircular])
    }
}

struct JarvisWatchHomeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.home", provider: WatchProvider()) { entry in
            WatchHomeGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.home.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Home").description("A short highlight from your iPhone Home brief.")
            .supportedFamilies([.accessoryRectangular])
    }
}
struct JarvisWatchTaskListWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.task-list", provider: WatchProvider()) { entry in
            WatchTasksGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.tasks.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Tasks").description("Tasks left today, the first one and your next event.")
            .supportedFamilies([.accessoryRectangular])
    }
}
struct JarvisWatchBodyFatWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.body-fat", provider: WatchProvider()) { entry in
            WatchBodyFatGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.bodyFat.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Body Fat").description("Your latest body fat percentage and three-month trend.")
            .supportedFamilies([.accessoryRectangular])
    }
}
struct JarvisWatchLogLiftWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.logLift", provider: WatchProvider()) { _ in
            WatchActionGlance(icon: .dumbbell, label: "Log a lift")
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
                .widgetURL(WatchAppLink.logLift.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Log lift").description("Type or dictate a lift, then save explicitly.")
            .supportedFamilies([.accessoryCircular])
    }
}
/// The Smart Stack card that rises by itself before an event.
struct JarvisWatchUpNextWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.up-next", provider: WatchUpNextProvider()) { entry in
            WatchUpNextGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.agenda.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Up next").description("Your next calendar event. It rises in the Smart Stack before it starts.")
            .supportedFamilies([.accessoryRectangular])
    }
}
@main
struct JarvisWatchWidgetBundle: WidgetBundle {
    var body: some Widget {
        JarvisWatchUpNextWidget()
        JarvisWatchHealthWidget()
        JarvisWatchTasksWidget()
        JarvisWatchActiveEnergyWidget()
        JarvisWatchDictateWidget()
        JarvisWatchVoiceWidget()
        JarvisWatchOrbWidget()
        JarvisWatchNutritionWidget()
        JarvisWatchHomeWidget()
        JarvisWatchTaskListWidget()
        JarvisWatchBodyFatWidget()
        JarvisWatchLogLiftWidget()
        JarvisWatchProteinLeftWidget()
    }
}
