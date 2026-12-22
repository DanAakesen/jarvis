import JarvisCore
import SwiftUI
import WidgetKit

// The Watch's glanceable surfaces in the approved design: the complications and the Smart Stack's Up next card. The
// widget extension and the Watch app compile this file; the app only draws it in the DEBUG fixture previews.
//
// A complication shows on the watch face and in the always-on display, so counts stay visible, and everything that
// reads as personal text (event titles, places, task titles, the brief, nutrition and health numbers) is marked
// `.privacySensitive()`. Placeholder and snapshot entries carry no data and draw the "unavailable" form.

/// The design's colours for a glance. Read in a view body so a change of theme redraws it.
enum WatchGlanceTone {
    static var palette: JarvisDesignPalette { .current }
}

/// Geist at a fixed size: a complication is laid out by the system and does not follow Dynamic Type.
enum WatchGlanceType {
    enum Weight { case regular, medium, semibold }

    static func text(_ size: CGFloat, _ weight: Weight = .regular) -> Font {
        switch weight {
        case .regular: Font.custom("Geist-Regular", fixedSize: size)
        case .medium: Font.custom("Geist-Medium", fixedSize: size)
        case .semibold: Font.custom("Geist-SemiBold", fixedSize: size)
        }
    }
}

extension WatchEntry {
    /// The dashboard's time zone decides what "today" is; the Watch's own only when no dashboard is held.
    var timeZoneID: String? { dashboard?.timeZoneID }

    var calendar: Calendar { WatchDay.calendar(timeZoneID: timeZoneID) }

    /// Yesterday's numbers are not today's: before the first reading of the day a health value is unavailable.
    var todayHealth: WatchHealthSnapshot? {
        health.flatMap { WatchDay.isSameDay(date, $0.dayStart, timeZoneID: timeZoneID) ? $0 : nil }
    }

    var todayDashboard: WatchDashboardSnapshot? {
        dashboard.flatMap { WatchDay.isSameDay(date, $0.dayStart, timeZoneID: timeZoneID) ? $0 : nil }
    }

    /// Tasks due today or earlier, as the iPhone counted them.
    var tasksToday: Int? { todayHealth?.tasksToday ?? todayDashboard?.todayTasks?.totalCount }
}

/// What a glance says aloud. Personal values are spoken only when the system shows them: while the Watch is locked or
/// off the wrist (privacy redaction) the glance says only its name, the same as it shows.
private struct WatchGlanceAccessibility: ViewModifier {
    @Environment(\.redactionReasons) private var redactionReasons
    let name: String
    /// Nil joins the glance's own text, which is what a group without personal values says.
    let value: String?

    func body(content: Content) -> some View {
        if redactionReasons.contains(.privacy) {
            content.accessibilityElement(children: .ignore).accessibilityLabel(name)
        } else if let value {
            content.accessibilityElement(children: .ignore).accessibilityLabel(name).accessibilityValue(value)
        } else {
            content.accessibilityElement(children: .combine)
        }
    }
}

private extension View {
    /// One accessibility element carrying personal values: its name always, its value only unredacted.
    func watchGlanceAccessibility(_ name: String, value: String? = nil) -> some View {
        modifier(WatchGlanceAccessibility(name: name, value: value))
    }
}

/// The Up next entry: the event to show from `date` on. `event` is nil when nothing is left today.
struct WatchUpNextEntry: TimelineEntry {
    var date: Date
    var event: JarvisTodayCalendarEntry?
    /// False until the Watch holds an agenda; the card then asks to open Jarvis instead of claiming a free day.
    var agendaKnown = false
    var relevance: TimelineEntryRelevance?
}

/// The 270-degree ring of the round complications, open at the bottom.
struct WatchGlanceRing: View {
    let fraction: Double?
    var lineWidth: CGFloat = 3.5

    var body: some View {
        let palette = WatchGlanceTone.palette
        let style = StrokeStyle(lineWidth: lineWidth, lineCap: .round)
        ZStack {
            Circle().trim(from: 0, to: 0.75)
                .stroke(palette.lineStrong, style: style)
                .rotationEffect(.degrees(135))
            if let fraction, fraction > 0 {
                Circle().trim(from: 0, to: 0.75 * min(1, fraction))
                    .stroke(palette.accent, style: style)
                    .rotationEffect(.degrees(135))
                    .widgetAccentable()
            }
        }
        .padding(lineWidth / 2)
        .accessibilityHidden(true)
    }
}

/// The meter of the rectangular complications.
struct WatchGlanceMeter: View {
    let fraction: Double?
    var tint: Color?
    var height = CGFloat(WatchDesignMetrics.meterHeight)

    var body: some View {
        let palette = WatchGlanceTone.palette
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(palette.lineStrong)
                if let fraction, fraction > 0 {
                    Capsule().fill(tint ?? palette.accent)
                        .frame(width: max(height, proxy.size.width * CGFloat(min(1, fraction))))
                        .widgetAccentable()
                }
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

/// A line of a rectangular complication when the Watch holds nothing to show.
struct WatchGlanceMessage: View {
    let title: String
    let message: String

    var body: some View {
        let palette = WatchGlanceTone.palette
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(WatchGlanceType.text(13, .semibold)).foregroundStyle(palette.ink).lineLimit(1)
            Text(message).font(WatchGlanceType.text(11.5)).foregroundStyle(palette.inkMuted).lineLimit(2)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private enum WatchGlanceCopy {
    static let language = JarvisAppLanguage.default
    static let openJarvis = "Open Jarvis on iPhone"
    static let orbName = "Jarvis"
    static let orbHint = "Opens your glance"
    static let steps = JarvisWidgetCopy.steps.text(language: language)
    static let tasksCaption = JarvisWidgetCopy.tasksCaption.text(language: language)

    static func number(_ value: Int?) -> String { value.map { $0.formatted() } ?? "\u{2013}" }

    static func tasksLeft(_ count: Int) -> String {
        switch count {
        case 0: JarvisWidgetPhrase.noTasksToday(language: language)
        case 1: "1 task left"
        default: "\(count) tasks left"
        }
    }
}

// MARK: Round complications

/// Tasks today: the count and one word under it.
struct WatchTasksTodayGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let count = entry.tasksToday
        VStack(spacing: 0) {
            Text(WatchGlanceCopy.number(count))
                .font(WatchGlanceType.text(22, .semibold)).monospacedDigit()
                .foregroundStyle(palette.ink)
            Text(WatchGlanceCopy.tasksCaption)
                .font(WatchGlanceType.text(10)).foregroundStyle(palette.inkMuted)
        }
        .minimumScaleFactor(0.6).lineLimit(1)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(count.map { "\($0) tasks due today" } ?? "Today's tasks unavailable")
    }
}

/// Active energy: the day's kilocalories burned on the move, with no ring.
struct WatchActiveEnergyGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let kcal = entry.todayHealth?.dailyKcal
        VStack(spacing: 0) {
            Text(WatchGlanceCopy.number(kcal))
                .font(WatchGlanceType.text(18, .semibold)).monospacedDigit()
                .foregroundStyle(palette.ink)
            Text("active")
                .font(WatchGlanceType.text(10)).foregroundStyle(palette.inkMuted)
        }
        .minimumScaleFactor(0.6).lineLimit(1)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .privacySensitive()
        .watchGlanceAccessibility("Active energy", value: kcal.map { "\($0) kilocalories today" } ?? "Unavailable")
    }
}

/// Protein left: the ring is today's protein against the goal, the number is what is left.
struct WatchProteinLeftGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let remaining = entry.dashboard?.nutrition?.proteinRemaining(at: entry.date, calendar: entry.calendar)
        let grams = remaining.map { $0.grams.formatted(.number.precision(.fractionLength(0))) }
        ZStack {
            WatchGlanceRing(fraction: remaining?.fraction)
            VStack(spacing: 0) {
                Text(grams.map { (remaining?.isUpperBound == true ? "\u{2264}" : "") + $0 } ?? "\u{2013}")
                    .font(WatchGlanceType.text(15, .semibold)).monospacedDigit()
                    .foregroundStyle(palette.ink)
                Text("g left")
                    .font(WatchGlanceType.text(9)).foregroundStyle(palette.inkMuted)
            }
            .minimumScaleFactor(0.6).lineLimit(1).padding(.horizontal, 7)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .privacySensitive()
        .watchGlanceAccessibility("Protein left", value: Self.spoken(remaining, grams: grams))
    }

    private static func spoken(_ remaining: WatchProteinRemaining?, grams: String?) -> String {
        guard let remaining else { return "Unavailable for today" }
        if remaining.grams == 0 { return "Daily goal reached" }
        return (remaining.isUpperBound ? "Up to " : "") + (grams ?? "") + " grams remaining today"
    }
}

/// Talk: the Jarvis mark. A tap starts a voice session.
struct WatchTalkGlance: View {
    var body: some View {
        Image("JarvisMark")
            .resizable()
            .widgetAccentedRenderingMode(.accentedDesaturated)
            .scaledToFit()
            .frame(width: 30, height: 30)
            .widgetAccentable()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisWidgetCopy.talk.text(language: WatchGlanceCopy.language))
    }
}

/// The orb: the still Jarvis orb on the face. A tap opens the glance at the top and starts nothing, so it can sit
/// where a wrist brushes it. A complication cannot animate, so the orb is the same still picture the CarPlay mark
/// uses; it carries no personal value and is dimmed in the always-on display.
struct WatchOrbGlance: View {
    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.displayScale) private var displayScale

    private static let side: CGFloat = 38

    var body: some View {
        orb
            .frame(width: Self.side, height: Self.side)
            .opacity(isDimmed ? WatchDesignMetrics.glanceOrbDimmedOpacity : WatchDesignMetrics.glanceOrbOpacity)
            .widgetAccentable()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(WatchGlanceCopy.orbName)
            .accessibilityHint(WatchGlanceCopy.orbHint)
    }

    @ViewBuilder private var orb: some View {
        let frame = JarvisFilamentOrbAnimator.still(JarvisFilamentOrbInput(state: .idle, motionScale: 0, reduceMotion: true))
        let colors = JarvisFilamentOrbColors(tokens: WatchGlanceTone.palette.dark)
        let size = CGSize(width: Self.side, height: Self.side)
        if let image = JarvisFilamentOrbImageRenderer.renderCGImage(primary: frame, colors: colors, size: size, scale: displayScale) {
            Image(decorative: image, scale: displayScale)
                .resizable()
                .widgetAccentedRenderingMode(.accentedDesaturated)
                .scaledToFit()
        } else {
            Image("JarvisMark")
                .resizable()
                .widgetAccentedRenderingMode(.accentedDesaturated)
                .scaledToFit()
        }
    }
}

/// Dictate and Log lift: one icon that starts the action at once.
struct WatchActionGlance: View {
    let icon: JarvisIconName
    let label: String

    var body: some View {
        icon.image
            .resizable().scaledToFit()
            .frame(width: 24, height: 24)
            .foregroundStyle(WatchGlanceTone.palette.accent)
            .widgetAccentable()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}

// MARK: Rectangular complications

/// Steps: today's steps, the meter to the daily goal and how many are left.
struct WatchStepsGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let language = WatchGlanceCopy.language
        let health = entry.todayHealth
        let steps = health?.steps
        let goal = health?.stepGoal.flatMap { $0 > 0 ? $0 : nil }
        let left = steps.flatMap { steps in goal.map { max(0, $0 - steps) } }
        if steps == nil {
            WatchGlanceMessage(title: WatchGlanceCopy.steps, message: WatchGlanceCopy.openJarvis)
        } else {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(WatchGlanceCopy.number(steps))
                        .font(WatchGlanceType.text(20, .semibold)).monospacedDigit()
                        .foregroundStyle(palette.ink)
                    Text(WatchGlanceCopy.steps.lowercased())
                        .font(WatchGlanceType.text(12)).foregroundStyle(palette.inkMuted)
                }
                .lineLimit(1).minimumScaleFactor(0.7)
                WatchGlanceMeter(fraction: steps.flatMap { steps in goal.map { Double(steps) / Double($0) } })
                if let goal, let left {
                    HStack(spacing: 4) {
                        Text(JarvisWidgetCopy.ofGoal.formatted(goal.formatted(), language: language))
                        Spacer(minLength: 2)
                        Text(left == 0
                             ? JarvisWidgetCopy.goalReached.text(language: language)
                             : JarvisWidgetCopy.toGo.formatted(left.formatted(), language: language))
                    }
                    .font(WatchGlanceType.text(11)).foregroundStyle(palette.inkMuted)
                    .lineLimit(1).minimumScaleFactor(0.8)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .privacySensitive()
            .watchGlanceAccessibility("Daily steps", value: accessibilityValue(steps: steps, goal: goal))
        }
    }

    private func accessibilityValue(steps: Int?, goal: Int?) -> String {
        guard let steps else { return "Unavailable" }
        guard let goal else { return steps.formatted() }
        return "\(steps.formatted()) of \(goal.formatted())"
    }
}

/// Tasks: how many are left, the first one and the next event.
struct WatchTasksGlance: View {
    let entry: WatchEntry

    private var firstTask: VaultTask? {
        entry.todayDashboard?.todayTasks?.tasks.first { !$0.done }
    }

    private var nextEvent: JarvisTodayCalendarEntry? {
        JarvisTodayAgenda.nextEntry(entry.todayDashboard?.agenda ?? [], now: entry.date, calendar: entry.calendar)
    }

    var body: some View {
        let palette = WatchGlanceTone.palette
        let language = WatchGlanceCopy.language
        if let count = entry.tasksToday {
            VStack(alignment: .leading, spacing: 1) {
                Text(WatchGlanceCopy.tasksLeft(count))
                    .font(WatchGlanceType.text(14, .semibold)).foregroundStyle(palette.ink).lineLimit(1)
                Group {
                    if let task = firstTask {
                        Text(title(of: task, language: language))
                            .foregroundStyle(palette.ink).lineLimit(1)
                    }
                    if let event = nextEvent {
                        Text("Agenda \u{00b7} \(JarvisWidgetPhrase.time(event.start, language: language))")
                            .foregroundStyle(palette.inkMuted).lineLimit(1)
                    }
                }
                .font(WatchGlanceType.text(12))
                .privacySensitive()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .watchGlanceAccessibility("Tasks")
        } else {
            WatchGlanceMessage(title: JarvisWidgetCopy.tasks.text(language: language), message: WatchGlanceCopy.openJarvis)
        }
    }

    private func title(of task: VaultTask, language: JarvisAppLanguage) -> String {
        let today = JarvisTodayTaskLists.dayKey(entry.date)
        guard let due = task.dueDate, due < today else { return task.text }
        return "\(task.text) \u{00b7} \(JarvisWidgetCopy.late.text(language: language))"
    }
}

/// Nutrition: carbohydrates, fat and protein against the goals, with the amounts in grams.
struct WatchNutritionGlance: View {
    let entry: WatchEntry

    var body: some View {
        if let nutrition = entry.todayDashboard?.nutrition {
            let palette = WatchGlanceTone.palette
            VStack(alignment: .leading, spacing: 4) {
                row("Carbs", key: "CARB", consumed: nutrition.carbsGrams, goal: nutrition.carbsGoalGrams,
                    tint: palette.data1, partial: nutrition.partialNutrients)
                row("Fat", key: "FAT", consumed: nutrition.fatGrams, goal: nutrition.fatGoalGrams,
                    tint: palette.data2, partial: nutrition.partialNutrients)
                row("Protein", key: "PROT", consumed: nutrition.proteinGrams, goal: nutrition.proteinGoalGrams,
                    tint: palette.data3, partial: nutrition.partialNutrients)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .privacySensitive()
            .watchGlanceAccessibility("Nutrition")
        } else {
            WatchGlanceMessage(title: "Nutrition", message: WatchGlanceCopy.openJarvis)
        }
    }

    private func row(_ label: String, key: String, consumed: Double?, goal: Double?, tint: Color, partial: [String]) -> some View {
        let palette = WatchGlanceTone.palette
        let lowerBound = WatchDashboardFormatting.isPartialNutrient(key, in: partial)
        let fraction = consumed.flatMap { consumed in goal.flatMap { $0 > 0 ? consumed / $0 : nil } }
        var amount = "\u{2013}"
        if let consumed {
            let grams = lowerBound ? consumed.rounded(.down) : consumed.rounded()
            amount = (lowerBound ? "\u{2265}" : "") + Int(grams).formatted() + " g"
        }
        return HStack(spacing: 6) {
            Text(label).font(WatchGlanceType.text(11, .medium)).foregroundStyle(palette.inkMuted)
                .frame(width: 42, alignment: .leading)
            WatchGlanceMeter(fraction: fraction, tint: tint)
            Text(amount).font(WatchGlanceType.text(11, .medium)).monospacedDigit()
                .foregroundStyle(palette.ink).lineLimit(1).minimumScaleFactor(0.7)
                .frame(width: 38, alignment: .trailing)
        }
    }
}

/// Home: the one-line brief from the iPhone, with its highlighted words in the accent.
struct WatchHomeGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        if let brief = entry.todayDashboard?.brief, !brief.text.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                Text("Home").font(WatchGlanceType.text(11, .semibold)).foregroundStyle(palette.inkMuted)
                Text(phrase(brief, palette: palette))
                    .font(WatchGlanceType.text(13, .medium)).lineLimit(3)
                    .privacySensitive()
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .watchGlanceAccessibility("Home")
        } else {
            WatchGlanceMessage(title: "Home", message: "Open Jarvis on iPhone for your brief")
        }
    }

    private func phrase(_ brief: WatchBriefSummary, palette: JarvisDesignPalette) -> AttributedString {
        var result = AttributedString(brief.text)
        result.foregroundColor = palette.ink
        for term in brief.highlights where !term.isEmpty {
            if let range = result.range(of: term, options: [.caseInsensitive]) {
                result[range].foregroundColor = palette.accent
            }
        }
        return result
    }
}

/// Body fat: the latest percentage and the trend.
struct WatchBodyFatGlance: View {
    let entry: WatchEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let points = entry.dashboard?.bodyFat ?? []
        if let latest = points.last {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Body fat").font(WatchGlanceType.text(11, .semibold)).foregroundStyle(palette.inkMuted)
                    Spacer(minLength: 4)
                    Text(WatchDashboardFormatting.percentage(latest.percent))
                        .font(WatchGlanceType.text(18, .semibold)).monospacedDigit()
                        .foregroundStyle(palette.ink).lineLimit(1).minimumScaleFactor(0.7)
                }
                WatchBodyFatChart(dates: points.compactMap { WatchDashboardFormatting.day($0.date) },
                                  percentages: points.map(\.percent), showDates: false, compact: true)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .privacySensitive()
            .watchGlanceAccessibility("Body fat",
                                      value: "\(WatchDashboardFormatting.percentage(latest.percent)), measured \(latest.date). \(points.count) measurements.")
        } else {
            WatchGlanceMessage(title: "Body fat", message: entry.dashboard?.bodyFat == nil ? WatchGlanceCopy.openJarvis : "No measurements")
        }
    }
}

// MARK: Smart Stack

/// Up next: the next event with a countdown, its time and place, and a bar from now to its end.
struct WatchUpNextGlance: View {
    let entry: WatchUpNextEntry

    var body: some View {
        let palette = WatchGlanceTone.palette
        let language = WatchGlanceCopy.language
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                JarvisIconName.calendar.image
                    .resizable().scaledToFit().frame(width: 12, height: 12)
                    .foregroundStyle(palette.accent).widgetAccentable()
                Text(JarvisWidgetCopy.upNext.text(language: language))
                    .font(WatchGlanceType.text(11.5, .semibold)).foregroundStyle(palette.inkMuted)
                Spacer(minLength: 4)
                if let event = entry.event {
                    countdown(event, language: language)
                        .font(WatchGlanceType.text(11.5)).foregroundStyle(palette.inkFaint)
                        .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                        .privacySensitive()
                }
            }
            if let event = entry.event {
                Group {
                    Text(event.title)
                        .font(WatchGlanceType.text(15, .semibold)).foregroundStyle(palette.ink).lineLimit(1)
                    Text(detail(event, language: language))
                        .font(WatchGlanceType.text(12)).foregroundStyle(palette.inkMuted).lineLimit(1)
                }
                .privacySensitive()
                Spacer(minLength: 2)
                WatchUpNextBar(event: event, now: entry.date)
            } else {
                Text(entry.agendaKnown
                     ? JarvisWidgetCopy.nothingMoreToday.text(language: language)
                     : JarvisWidgetCopy.openApp.text(language: language))
                    .font(WatchGlanceType.text(14, .semibold)).foregroundStyle(palette.ink).lineLimit(2)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .watchGlanceAccessibility(JarvisWidgetCopy.upNext.text(language: language))
    }

    /// The system keeps a relative date current between entries, so the countdown never reads stale.
    private func countdown(_ event: JarvisTodayCalendarEntry, language: JarvisAppLanguage) -> Text {
        event.start > entry.date
            ? Text(event.start, style: .relative)
            : Text(JarvisWidgetCopy.now.text(language: language))
    }

    private func detail(_ event: JarvisTodayCalendarEntry, language: JarvisAppLanguage) -> String {
        let time = JarvisWidgetPhrase.time(event.start, language: language)
        guard let place = event.location, !place.isEmpty else { return time }
        return "\(time) \u{00b7} \(place)"
    }
}

/// The bar under Up next: a dot for now, then the event. While the event runs the system draws the fill from the
/// clock, so it keeps moving between timeline entries. Its timing is personal: redacted, only the empty track shows.
private struct WatchUpNextBar: View {
    @Environment(\.redactionReasons) private var redactionReasons
    let event: JarvisTodayCalendarEntry
    let now: Date

    var body: some View {
        let palette = WatchGlanceTone.palette
        Group {
            if redactionReasons.contains(.privacy) {
                Capsule().fill(palette.lineStrong).frame(height: 4)
            } else if event.start <= now, event.end > now {
                ProgressView(timerInterval: event.start...event.end, countsDown: false) { EmptyView() } currentValueLabel: { EmptyView() } // design-guard: allow rawLoadingIndicator — a time-driven progress bar, not a loading indicator
                    .tint(palette.accent)
                    .widgetAccentable()
            } else {
                scheduled(palette: palette)
            }
        }
        .frame(height: 6)
        .privacySensitive()
        .accessibilityHidden(true)
    }

    private func scheduled(palette: JarvisDesignPalette) -> some View {
        let lead = WatchUpNext.leadFraction(now: now, event: event)
        return GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                Capsule().fill(palette.lineStrong).frame(height: 4)
                Capsule().fill(palette.accent)
                    .frame(width: max(4, width * CGFloat(1 - lead)), height: 4)
                    .offset(x: width * CGFloat(lead))
                    .widgetAccentable()
                Circle().fill(palette.ink).frame(width: 6, height: 6)
            }
        }
    }
}
