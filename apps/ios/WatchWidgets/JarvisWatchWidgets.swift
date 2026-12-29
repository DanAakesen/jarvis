import JarvisCore
import SwiftUI
import WatchKit
import WidgetKit

/// The snapshots the Watch app saved in the App Group. A widget never calls the network; the app reloads the timelines
/// when it saves a snapshot, signs out or loses the phone.
private enum WatchWidgetStore {
    static func load() -> (health: WatchHealthSnapshot?, dashboard: WatchDashboardSnapshot?) {
        JarvisPalette.shared.reloadFromDefaults()
        let store = WatchSnapshotStore.appGroup()
        let health = store?.load(.health).flatMap { try? JSONDecoder().decode(WatchHealthSnapshot.self, from: $0) }
        let dashboard = store?.load(.dashboard).flatMap { try? JSONDecoder().decode(WatchDashboardSnapshot.self, from: $0) }
        return (health?.version == 1 ? health : nil, dashboard?.version == 1 ? dashboard : nil)
    }

    @MainActor
    static func battery(now: Date) -> WatchBatteryReading? {
        let device = WKInterfaceDevice.current()
        device.isBatteryMonitoringEnabled = true
        let charging = device.batteryState == .charging || device.batteryState == .full
        return WatchBatteryReading(level: device.batteryLevel, isCharging: charging, measuredAt: now)
    }

    /// The device's midnight, and Copenhagen's, which is when the task ring's day turns.
    static func midnights(after date: Date, timeZoneID: String?) -> [Date] {
        [WatchDay.nextMidnight(after: date, timeZoneID: timeZoneID),
         WatchDay.nextMidnight(after: date, timeZoneID: JarvisInsightsDates.timeZone.identifier)]
    }
}

struct WatchProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchEntry { .init(date: Date(), health: nil) }

    /// The widget gallery shows no real data; a snapshot taken for a face in use does.
    func getSnapshot(in context: Context, completion: @escaping (WatchEntry) -> Void) {
        if context.isPreview { return completion(placeholder(in: context)) }
        Task { @MainActor in completion(Self.entries().first ?? .init(date: Date(), health: nil)) }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchEntry>) -> Void) {
        Task { @MainActor in
            completion(Timeline(entries: Self.entries(), policy: .after(Date().addingTimeInterval(900))))
        }
    }

    /// Now, then each moment something must change: midnight, an event starting or ending, and data ageing out.
    @MainActor
    private static func entries() -> [WatchEntry] {
        let snapshots = WatchWidgetStore.load()
        let now = Date()
        let battery = WatchWidgetStore.battery(now: now)
        let health = snapshots.health
        let events = snapshots.dashboard?.agenda ?? []
        var moments = WatchWidgetStore.midnights(after: now, timeZoneID: snapshots.dashboard?.timeZoneID)
        moments += events.filter { $0.allDay != true }.flatMap { [$0.start, $0.end] }
        if let battery { moments.append(battery.expiresAt) }
        if let health { moments.append((health.newestReadAt ?? health.generatedAt).addingTimeInterval(7_200)) }
        if let read = snapshots.dashboard?.composition?.generatedAt {
            moments += [read.addingTimeInterval(WatchBodySparkline.dimAfter),
                        read.addingTimeInterval(WatchBodySparkline.hideAfter)]
        }
        let limit = now.addingTimeInterval(86_400)
        let dates = [now] + Array(Set(moments.filter { $0 > now && $0 <= limit })).sorted().prefix(12)
        return dates.map { WatchEntry(date: $0, health: health, dashboard: snapshots.dashboard, battery: battery) }
    }
}

struct WatchBriefingEntry: TimelineEntry {
    var date: Date
    var slide: JarvisBriefingSlide
}

/// The briefing card moves to the next message about every 15 minutes, in the iPhone's order.
struct WatchBriefingProvider: TimelineProvider {
    private static var noBriefing: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData> { .init() }

    func placeholder(in context: Context) -> WatchBriefingEntry {
        .init(date: Date(), slide: JarvisBriefingSlide.at(Date(), section: Self.noBriefing, rotation: nil))
    }

    func getSnapshot(in context: Context, completion: @escaping (WatchBriefingEntry) -> Void) {
        if context.isPreview { return completion(placeholder(in: context)) }
        completion(entries().first ?? placeholder(in: context))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchBriefingEntry>) -> Void) {
        completion(Timeline(entries: entries(), policy: .after(Date().addingTimeInterval(900))))
    }

    private func entries() -> [WatchBriefingEntry] {
        let section = WatchWidgetStore.load().dashboard?.homeBriefing?.section ?? Self.noBriefing
        let store = JarvisBriefingRotationStore.appGroup(WatchBriefingNextIntent.rotationKey)
        var rotation = store?.load()
        let slides = JarvisBriefingSlide.timeline(section: section, rotation: &rotation, now: Date())
        store?.save(rotation)
        return slides.map { WatchBriefingEntry(date: $0.date, slide: $0) }
    }
}

struct WatchNextTaskEntry: TimelineEntry {
    var date: Date
    var card: WatchNextTaskCard
    var openCount: Int?
    var relevance: TimelineEntryRelevance?
}

struct WatchNextTaskProvider: TimelineProvider {
    func placeholder(in context: Context) -> WatchNextTaskEntry {
        .init(date: Date(), card: WatchNextTaskCard(tasks: nil, queue: []))
    }

    func getSnapshot(in context: Context, completion: @escaping (WatchNextTaskEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : entry(at: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<WatchNextTaskEntry>) -> Void) {
        let now = Date()
        let midnights = WatchWidgetStore.midnights(after: now, timeZoneID: WatchWidgetStore.load().dashboard?.timeZoneID)
        let entries = [entry(at: now)] + Set(midnights).sorted().map { entry(at: $0) }
        completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(900))))
    }

    private func entry(at date: Date) -> WatchNextTaskEntry {
        let snapshots = WatchWidgetStore.load()
        let face = WatchEntry(date: date, health: snapshots.health, dashboard: snapshots.dashboard)
        let list = face.todayDashboard?.todayTasks
        let card = WatchTaskDoneQueue.appGroup()?.card(preview: list?.tasks)
            ?? WatchNextTaskCard(tasks: list?.tasks, queue: [])
        let ring = face.taskRing
        // A late task, or a tap that needs Dan's eye, raises the card in the Smart Stack.
        let raised = (ring?.late ?? 0) > 0 ||
            [WatchNextTaskCard.Status.failed, .changed, .unconfirmed].contains(card.status)
        return .init(date: date, card: card, openCount: ring?.left ?? list?.totalCount,
                     relevance: raised ? TimelineEntryRelevance(score: 50) : nil)
    }
}

private func circular<Content: View>(
    _ kind: String, name: String, description: String, link: WatchAppLink,
    @ViewBuilder content: @escaping (WatchEntry) -> Content
) -> some WidgetConfiguration {
    StaticConfiguration(kind: kind, provider: WatchProvider()) { entry in
        content(entry)
            .containerBackground(for: .widget) { AccessoryWidgetBackground() }
            .widgetURL(link.url)
            .jarvisSharedThemeProfile()
    }
    .configurationDisplayName(name)
    .description(description)
    .supportedFamilies([.accessoryCircular])
}

struct JarvisWatchDateWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.date, name: "Date", description: "The date ringed by today's events.",
                 link: .today) { WatchDateGlance(entry: $0) }
    }
}

struct JarvisWatchTasksWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.tasks, name: "Task ring", description: "Tasks done and left today.",
                 link: .today) { WatchTaskRingGlance(entry: $0) }
    }
}

struct JarvisWatchDictateWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.dictate, name: "Dictate", description: "Dictate into a draft, then send.",
                 link: .dictate) { _ in WatchDictateGlance() }
    }
}

struct JarvisWatchWeightWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.weight, name: "Weight", description: "Latest weight with its 30-day line.",
                 link: .health) { WatchBodyGlance(entry: $0, metric: .weight) }
    }
}

struct JarvisWatchFatWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.fat, name: "Body fat", description: "Latest body fat with its 30-day line.",
                 link: .health) { WatchBodyGlance(entry: $0, metric: .fat) }
    }
}

struct JarvisWatchLeanWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.lean, name: "Lean mass", description: "Latest lean body mass with its 30-day line.",
                 link: .health) { WatchBodyGlance(entry: $0, metric: .lean) }
    }
}

struct JarvisWatchVoiceWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.talk, name: "Talk", description: "Start or resume a spoken conversation.",
                 link: .voice) { _ in WatchTalkGlance() }
    }
}

struct JarvisWatchLogLiftWidget: Widget {
    var body: some WidgetConfiguration {
        circular(WatchComplicationKind.logLift, name: "Log lift", description: "Type or dictate a lift, then save.",
                 link: .logLift) { _ in WatchActionGlance(icon: .dumbbell, label: "Log a lift") }
    }
}

struct JarvisWatchTodayWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.today, provider: WatchProvider()) { entry in
            WatchTodayGlance(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.today.url)
                .jarvisSharedThemeProfile()
        }
        .configurationDisplayName("Today")
        .description("Next event, steps to today's goal, gym, runs and battery.")
        .supportedFamilies([.accessoryRectangular])
    }
}

struct JarvisWatchBriefingWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.briefing, provider: WatchBriefingProvider()) { entry in
            WatchBriefingCard(slide: entry.slide)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(Self.url(entry.slide))
                .jarvisSharedThemeProfile()
        }
        .configurationDisplayName("Briefing")
        .description("Your Home briefing. In the Smart Stack, Next moves on.")
        .supportedFamilies([.accessoryRectangular])
    }

    /// The tap opens exactly the message drawn.
    private static func url(_ slide: JarvisBriefingSlide) -> URL {
        if case .message(let message, _, _) = slide.content { return WatchAppLink.messageURL(message.ref) }
        return WatchAppLink.dashboard.url
    }
}

struct JarvisWatchNextTaskWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.nextTask, provider: WatchNextTaskProvider()) { entry in
            WatchNextTaskCardView(card: entry.card, openCount: entry.openCount)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.today.url)
                .jarvisSharedThemeProfile()
        }
        .configurationDisplayName("Next task")
        .description("Your next task. In the Smart Stack, Done completes it.")
        .supportedFamilies([.accessoryRectangular])
    }
}

struct JarvisWatchHealthCardWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchComplicationKind.healthCard, provider: WatchProvider()) { entry in
            WatchHealthCard(entry: entry)
                .containerBackground(for: .widget) { Color.clear }
                .widgetURL(WatchAppLink.health.url)
                .jarvisSharedThemeProfile()
        }
        .configurationDisplayName("Health")
        .description("Steps, gym, runs, weight, body fat and lean mass.")
        .supportedFamilies([.accessoryRectangular])
    }
}

/// The orange Action button: assigned once in Settings on the Watch.
struct JarvisWatchTalkControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "jarvis.watch.control.talk") {
            ControlWidgetButton(action: WatchTalkIntent()) {
                Label("Talk", systemImage: "waveform")
            }
        }
        .displayName("Talk to Jarvis")
        .description("Start a spoken conversation.")
    }
}

@main
struct JarvisWatchWidgetBundle: WidgetBundle {
    var body: some Widget {
        JarvisWatchTodayWidget()
        JarvisWatchDateWidget()
        JarvisWatchTasksWidget()
        JarvisWatchDictateWidget()
        JarvisWatchWeightWidget()
        JarvisWatchFatWidget()
        JarvisWatchLeanWidget()
        JarvisWatchBriefingWidget()
        JarvisWatchNextTaskWidget()
        JarvisWatchHealthCardWidget()
        JarvisWatchVoiceWidget()
        JarvisWatchLogLiftWidget()
        JarvisWatchTalkControl()
    }
}
