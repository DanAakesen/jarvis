import AppIntents
import JarvisCore
import SwiftUI
import WidgetKit

/// The medium Home Screen briefing widget: one message at a time in the server's order, moving on about every 15
/// minutes or with Next. Showing or skipping a message records nothing about it being seen.
struct JarvisBriefingMediumWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "jarvis.widget.briefing.medium", provider: JarvisBriefingWidgetProvider()) { entry in
            JarvisBriefingMediumWidgetView(slide: entry.slide)
                .modifier(JarvisWidgetContentInset(family: .systemMedium))
                .jarvisWidgetPresentation()
                .jarvisSharedThemeProfile()
                .widgetURL(entry.url)
        }
        .configurationDisplayName(JarvisWidgetCopy.displayNameHomeBriefing.text(language: .default))
        .supportedFamilies([.systemMedium])
        .contentMarginsDisabled()
    }
}

struct JarvisBriefingWidgetEntry: TimelineEntry {
    let date: Date
    let slide: JarvisBriefingSlide

    /// The tap opens exactly the message drawn.
    var url: URL {
        if case .message(let message, _, _) = slide.content { return JarvisWidgetLink.briefingURL(message.ref) }
        return JarvisWidgetLink.url(for: .briefing)
    }
}

struct JarvisBriefingWidgetProvider: TimelineProvider {
    static let rotationKey = "iphone.briefing.rotation"

    static var section: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData> {
        if case .snapshot(let snapshot)? = JarvisWidgetSnapshotStore.appGroup()?.load() { return snapshot.homeBriefing }
        return .init()
    }

    func placeholder(in context: Context) -> JarvisBriefingWidgetEntry {
        let sample = JarvisWidgetSnapshot.Section(status: .ok, value: JarvisWidgetSamples.homeBriefing)
        let now = JarvisWidgetSamples.homeBriefing.generatedAt
        return .init(date: now, slide: JarvisBriefingSlide.at(now, section: sample, rotation: nil))
    }

    func getSnapshot(in context: Context, completion: @escaping (JarvisBriefingWidgetEntry) -> Void) {
        if context.isPreview { return completion(placeholder(in: context)) }
        completion(entries().first ?? placeholder(in: context))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<JarvisBriefingWidgetEntry>) -> Void) {
        completion(Timeline(entries: entries(), policy: .atEnd))
    }

    private func entries() -> [JarvisBriefingWidgetEntry] {
        JarvisPalette.shared.reloadFromDefaults()
        let store = JarvisBriefingRotationStore.appGroup(Self.rotationKey)
        var rotation = store?.load()
        let slides = JarvisBriefingSlide.timeline(section: Self.section, rotation: &rotation, now: Date())
        store?.save(rotation)
        return slides.map { .init(date: $0.date, slide: $0) }
    }
}

/// Next: the message after the one drawn.
struct JarvisBriefingNextIntent: AppIntent {
    static let title: LocalizedStringResource = "Next"
    static let isDiscoverable = false

    @Parameter(title: "Message")
    var displayedID: String

    init() {}

    init(displayedID: String) { self.displayedID = displayedID }

    func perform() async throws -> some IntentResult {
        let live = JarvisBriefingWidgetProvider.section.value?.live(at: Date()).map(\.id) ?? []
        JarvisBriefingRotationStore.appGroup(JarvisBriefingWidgetProvider.rotationKey)?
            .save(JarvisBriefingRotation.next(after: displayedID, liveIDs: live, now: Date()))
        return .result()
    }
}

struct JarvisBriefingMediumWidgetView: View {
    let slide: JarvisBriefingSlide
    private var language: JarvisAppLanguage { .default }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            JarvisWidgetHeader(title: JarvisWidgetCopy.displayNameHomeBriefing.text(language: language), trailing: detail)
            switch slide.content {
            case .message(let message, _, let count):
                content(message, hasNext: count > 1)
            case .empty:
                line(JarvisWidgetCopy.noBriefing.text(language: language))
            case .unavailable:
                line(JarvisWidgetCopy.openApp.text(language: language))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .jarvisWidgetSurface()
    }

    private var detail: String? {
        guard case .message(_, let position, let count) = slide.content else { return nil }
        let place = "\(position) \(JarvisWidgetCopy.ofGoal.formatted("\(count)", language: language))"
        guard let asOf = slide.asOf else { return place }
        let time = JarvisWidgetPhrase.time(asOf, language: language)
        return "\(place) \u{00b7} \(JarvisWidgetCopy.deliveryAsOf.formatted(time, language: language))"
    }

    private func content(_ message: JarvisHomeBriefingWidgetData.Entry, hasNext: Bool) -> some View {
        let highlights = JarvisHomeBriefingGlance.highlightsLine(message)
        return HStack(alignment: .bottom, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(message.headline)
                    .font(JarvisWidgetType.text(15, .semibold))
                    .foregroundStyle(JarvisWidgetTone.ink)
                    .lineLimit(highlights.isEmpty ? 4 : 3)
                    .minimumScaleFactor(0.85)
                if !highlights.isEmpty {
                    Text(highlights)
                        .font(JarvisWidgetType.text(12))
                        .foregroundStyle(JarvisWidgetTone.inkMuted)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .privacySensitive()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisHomeBriefingGlance.accessibilityLabel(message, language: language))
            if hasNext {
                Button(intent: JarvisBriefingNextIntent(displayedID: message.id)) {
                    JarvisWidgetRoundIcon(icon: .chevronForward)
                        .accessibilityLabel("Next")
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func line(_ text: String) -> some View {
        Text(text)
            .font(JarvisWidgetType.text(13))
            .foregroundStyle(JarvisWidgetTone.ink)
            .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}
