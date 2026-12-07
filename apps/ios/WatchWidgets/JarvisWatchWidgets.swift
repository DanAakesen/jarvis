import JarvisCore
import SwiftUI
import WidgetKit

struct WatchProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchEntry { .init(date: Date(), health: nil) }
    func getSnapshot(in context: Context, completion: @escaping (WatchEntry) -> Void) { completion(entry()) }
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
        JarvisPalette.shared.reloadFromDefaults()
        let store = WatchSnapshotStore.appGroup()
        let snapshot = store?.load(.health).flatMap { try? JSONDecoder().decode(WatchHealthSnapshot.self, from: $0) }
        let dashboard = store?.load(.dashboard).flatMap { try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: $0) }
        return .init(date: date, health: snapshot?.version == 1 ? snapshot : nil,
                     dashboard: dashboard?.version == 1 ? dashboard : nil,
                     dashboardStale: dashboard != nil && dashboard?.isCurrent(at: date) != true)
    }
}

struct JarvisWatchHealthWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.steps, provider: WatchProvider()) { entry in
            WatchHealthView(entry: entry).containerBackground(.black, for: .widget).widgetURL(WatchAppLink.health.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Daily steps").description("Daily steps and progress toward your goal, read on your Watch.")
            .supportedFamilies([.accessoryRectangular]).contentMarginsDisabled()
    }
}
struct JarvisWatchTasksWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.tasks", provider: WatchProvider()) { entry in
            HStack(spacing: 5) {
                WatchGlyph(kind: .tasks).jarvisThemeFrame(width: 16, height: 20).widgetAccentable()
                Text(entry.health?.tasksToday.map(String.init) ?? "—").jarvisThemeFont(points: 25, weight: .semibold, design: .rounded).minimumScaleFactor(0.5)
            }.frame(maxWidth: .infinity, maxHeight: .infinity).containerBackground(.clear, for: .widget)
                .widgetURL(WatchAppLink.tasks.url)
                .accessibilityLabel(entry.health?.tasksToday.map { "\($0) tasks due today" } ?? "Today's tasks unavailable")
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Tasks Today").description("Remaining tasks due today.").supportedFamilies([.accessoryCircular])
    }
}
struct JarvisWatchDictateWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.dictate", provider: WatchProvider()) { _ in
            WatchGlyph(kind: .dictate).jarvisThemePadding(points: 5).frame(maxWidth: .infinity, maxHeight: .infinity)
                .widgetAccentable().containerBackground(.clear, for: .widget).widgetURL(WatchAppLink.dictate.url)
                .accessibilityLabel("Dictate a message")
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Dictate").description("Dictate into a draft, then send manually.").supportedFamilies([.accessoryCircular])
    }
}
struct JarvisWatchVoiceWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.voice", provider: WatchProvider()) { _ in
            WatchVoiceComplicationGlyph().jarvisThemePadding(points: 3).frame(maxWidth: .infinity, maxHeight: .infinity)
                .containerBackground(.clear, for: .widget).widgetURL(WatchAppLink.voice.url)
                .accessibilityLabel("Start or resume voice")
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Voice Session").description("Start or resume a spoken conversation.").supportedFamilies([.accessoryCircular])
    }
}
private struct WatchVoiceComplicationGlyph: View {
    @Environment(\.widgetRenderingMode) private var renderingMode
    @Environment(\.isLuminanceReduced) private var isDimmed

    var body: some View {
        if renderingMode == .fullColor && !isDimmed {
            WatchOrb()
        } else {
            JarvisIconName.waveform.image
                .resizable().scaledToFit().jarvisThemePadding(points: 3).widgetAccentable()
        }
    }
}

struct JarvisWatchNutritionWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.nutrition", provider: WatchProvider()) { entry in
            WatchNutritionComplicationView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(WatchAppLink.nutrition.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Nutrition").description("Today's carbohydrates, fat and protein against your saved goals.")
            .supportedFamilies([.accessoryRectangular]).contentMarginsDisabled()
    }
}
struct JarvisWatchProteinLeftWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.protein-left", provider: WatchProvider()) { entry in
            WatchProteinLeftComplicationView(entry: entry)
                .containerBackground(.clear, for: .widget)
                .widgetURL(WatchAppLink.nutrition.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Protein left").description("Grams left to reach today’s protein goal.")
            .supportedFamilies([.accessoryCircular])
    }
}

struct JarvisWatchHomeWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.home", provider: WatchProvider()) { entry in
            WatchHomeComplicationView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(WatchAppLink.home.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Home").description("A short highlight from your iPhone Home brief.")
            .supportedFamilies([.accessoryRectangular]).contentMarginsDisabled()
    }
}
struct JarvisWatchTaskListWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.task-list", provider: WatchProvider()) { entry in
            WatchTasksComplicationView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(WatchAppLink.tasks.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Tasks").description("Actual task titles due today, including overdue tasks.")
            .supportedFamilies([.accessoryRectangular]).contentMarginsDisabled()
    }
}
struct JarvisWatchBodyFatWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.body-fat", provider: WatchProvider()) { entry in
            WatchBodyFatComplicationView(entry: entry)
                .containerBackground(.black, for: .widget)
                .widgetURL(WatchAppLink.bodyFat.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Body Fat").description("Your latest body fat percentage and three-month trend.")
            .supportedFamilies([.accessoryRectangular]).contentMarginsDisabled()
    }
}
struct JarvisWatchLogLiftWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.watch.logLift", provider: WatchProvider()) { _ in
            WatchLogLiftComplicationView()
                .widgetAccentable().containerBackground(.clear, for: .widget).widgetURL(WatchAppLink.logLift.url)
                .jarvisSharedThemeProfile()
        }.configurationDisplayName("Log lift").description("Type or dictate a lift, then save explicitly.")
            .supportedFamilies([.accessoryCircular])
    }
}
@main
struct JarvisWatchWidgetBundle: WidgetBundle {
    var body: some Widget {
        JarvisWatchHealthWidget()
        JarvisWatchTasksWidget()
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
