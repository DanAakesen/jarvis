import JarvisCore
import SwiftUI
import WidgetKit

/// What the complications read: the snapshots the Watch app already saved in the App Group. A complication never
/// calls the network. The app reloads the timelines when it saves a snapshot, signs out or loses the phone; the
/// timelines below also ask for a reload when a snapshot would expire.
private enum WatchWidgetStore {
    static func load() -> (health: WatchHealthSnapshot?, dashboard: WatchDashboardSnapshot?) {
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
        let value = entry()
        let nutritionMidnight = value.dashboard?.nutrition == nil ? nil : Calendar.current.dateInterval(of: .day, for: value.date)?.end
        let expiries = [value.health?.expiresAt(), value.health?.stepsExpireAt(), value.dashboard?.expiresAt(), nutritionMidnight,
                        value.dashboard?.brief?.generatedAt.addingTimeInterval(900)]
            .compactMap { $0 }.filter { $0 > value.date }.sorted()
        let entries = [value] + Array(Set(expiries)).sorted().map { entry(at: $0) }
        completion(Timeline(entries: entries, policy: .after(value.date.addingTimeInterval(900))))
    }
    private func entry(at date: Date = Date()) -> WatchEntry {
        let snapshots = WatchWidgetStore.load()
        return .init(date: date, health: snapshots.health, dashboard: snapshots.dashboard,
                     dashboardStale: snapshots.dashboard != nil && snapshots.dashboard?.isCurrent(at: date) != true)
    }
}

/// Up next. One entry now, then one an hour before each event, at its start and at its end, so the Smart Stack can
/// raise the card by itself. The agenda is the one the Watch app saved; the next reload is in an hour.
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
        let agenda = dashboard.flatMap { Calendar.current.isDate(now, inSameDayAs: $0.dayStart) ? $0.agenda : nil }
        return WatchUpNext.steps(agenda, now: now).map { step in
            WatchUpNextEntry(
                date: step.date, event: step.event, agendaKnown: agenda != nil,
                relevance: step.event == nil ? nil : TimelineEntryRelevance(score: step.relevanceScore, duration: step.relevanceDuration))
        }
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
        JarvisWatchNutritionWidget()
        JarvisWatchHomeWidget()
        JarvisWatchTaskListWidget()
        JarvisWatchBodyFatWidget()
        JarvisWatchLogLiftWidget()
        JarvisWatchProteinLeftWidget()
    }
}
