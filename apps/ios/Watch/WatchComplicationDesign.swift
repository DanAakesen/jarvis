import JarvisCore
import SwiftUI
import WidgetKit

// The Modular Ultra complications and the Smart Stack cards of the approved design. The widget extension and the Watch
// app compile this file; the app draws it only in DEBUG previews.
//
// Counts stay visible in Always-On; event titles, health numbers, task and briefing text are `.privacySensitive()`.
// Tinted faces recolour everything and keep only opacity, so every empty part of progress is drawn faint. Missing
// data is a dash, never zero.

/// The design's colours, read in a view body so a change of theme redraws it.
enum WatchGlanceTone {
    static var palette: JarvisDesignPalette { .current }

    /// The empty part of a ring, bar or dot row. On a tinted face the opaque line colour would look done.
    static func empty(_ rendering: WidgetRenderingMode) -> Color {
        rendering == .fullColor ? palette.lineStrong : palette.ink.opacity(FaceMetrics.tintedEmpty)
    }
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

private enum FaceMetrics {
    static let ring: CGFloat = 4
    static let segmentGap = 14.0
    static let nowDot: CGFloat = 5
    static let waveRing: CGFloat = 2.5
    static let waveStroke: CGFloat = 2.6
    static let waveWidth: CGFloat = 24
    static let waveHeight: CGFloat = 22
    static let sparkWidth: CGFloat = 25
    static let sparkHeight: CGFloat = 8
    static let sparkStroke: CGFloat = 1.5
    static let markSide: CGFloat = 30
    static let iconSide: CGFloat = 24
    static let dot: CGFloat = 8
    static let dotGap: CGFloat = 3
    static let bar: CGFloat = 6
    static let tickWidth: CGFloat = 2
    static let tickHeight: CGFloat = 10
    static let lineGap: CGFloat = 4
    static let itemGap: CGFloat = 5
    static let button: CGFloat = 22
    static let dim = 0.55
    static let tintedEmpty = 0.25
}

/// What a glance says aloud. Personal values are spoken only when the system shows them.
private struct WatchGlanceAccessibility: ViewModifier {
    @Environment(\.redactionReasons) private var redactionReasons
    let name: String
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
    func watchGlanceAccessibility(_ name: String, value: String? = nil) -> some View {
        modifier(WatchGlanceAccessibility(name: name, value: value))
    }
}

/// An arc of a round complication: degrees clockwise from 3 o'clock.
private struct WatchArc: View {
    let from: Double
    let to: Double
    let color: Color
    var dashed = false

    var body: some View {
        Circle()
            .trim(from: 0, to: max(0, min(360, to - from)) / 360)
            .stroke(color, style: StrokeStyle(lineWidth: FaceMetrics.ring, lineCap: .butt, dash: dashed ? [2, 3] : []))
            .rotationEffect(.degrees(from))
            .padding(FaceMetrics.ring / 2)
    }
}

// MARK: Round complications

/// Top left: the date inside a ring of today's timed events from 07 to 23, the next one lit, with a dot for now.
/// The track is dashed while the Watch holds no events for today.
struct WatchDateGlance: View {
    let entry: WatchEntry
    @Environment(\.widgetRenderingMode) private var rendering

    var body: some View {
        let palette = WatchGlanceTone.palette
        let ring = entry.todayDashboard?.dayEvents.map {
            WatchDayRing(events: $0, now: entry.date, calendar: entry.calendar)
        }
        ZStack {
            WatchArc(from: 135, to: 405, color: WatchGlanceTone.empty(rendering), dashed: ring == nil)
            if let ring {
                ForEach(Array(ring.arcs.enumerated()), id: \.offset) { _, arc in
                    WatchArc(from: 135 + arc.start * 270, to: 135 + arc.end * 270,
                             color: arc.isNext ? palette.accent : palette.inkFaint)
                        .widgetAccentable(arc.isNext)
                }
                if let now = ring.now { nowDot(degrees: 135 + now * 270) }
            }
            VStack(spacing: 0) {
                Text(entry.date.formatted(.dateTime.weekday(.abbreviated))).textCase(.uppercase)
                    .font(WatchGlanceType.text(8, .semibold)).foregroundStyle(palette.critical)
                Text(entry.date.formatted(.dateTime.day()))
                    .font(WatchGlanceType.text(16, .semibold)).foregroundStyle(palette.ink)
            }
        }
        .watchGlanceAccessibility(entry.date.formatted(.dateTime.weekday(.wide).day().month(.wide)),
                                  value: ring.map { $0.arcs.isEmpty ? "No timed events" : "\($0.arcs.count) timed events" }
                                    ?? "Agenda unavailable")
    }

    private func nowDot(degrees: Double) -> some View {
        GeometryReader { proxy in
            let radius = min(proxy.size.width, proxy.size.height) / 2 - FaceMetrics.ring / 2
            let angle = degrees * .pi / 180
            Circle().fill(WatchGlanceTone.palette.ink)
                .frame(width: FaceMetrics.nowDot, height: FaceMetrics.nowDot)
                .position(x: proxy.size.width / 2 + radius * cos(angle), y: proxy.size.height / 2 + radius * sin(angle))
        }
    }
}

/// Top middle: one segment per task done, late or due today, with the number left; a check when all are done.
struct WatchTaskRingGlance: View {
    let entry: WatchEntry
    @Environment(\.widgetRenderingMode) private var rendering

    var body: some View {
        let palette = WatchGlanceTone.palette
        let ring = entry.taskRing
        ZStack {
            if let ring, ring.total > 0 {
                segments(ring)
            } else {
                WatchArc(from: -90, to: 270, color: WatchGlanceTone.empty(rendering), dashed: ring == nil)
            }
            center(ring)
        }
        .opacity(entry.countsAreOld ? FaceMetrics.dim : 1)
        .watchGlanceAccessibility("Tasks", value: spoken(ring))
    }

    @ViewBuilder private func segments(_ ring: WatchTaskRing) -> some View {
        let each = 360.0 / Double(ring.total)
        if ring.isSegmented {
            let gap = ring.total > 1 ? FaceMetrics.segmentGap : 0
            ForEach(0..<ring.total, id: \.self) { index in
                let start = -90 + Double(index) * each + gap / 2
                let kind = index < ring.done ? Kind.done : index < ring.done + ring.late ? .late : .open
                WatchArc(from: start, to: start + each - gap, color: color(kind)).widgetAccentable(kind == .done)
            }
        } else {
            let done = -90 + Double(ring.done) * each
            let late = done + Double(ring.late) * each
            WatchArc(from: -90, to: done, color: color(.done)).widgetAccentable()
            WatchArc(from: done, to: late, color: color(.late))
            WatchArc(from: late, to: 270, color: color(.open))
        }
    }

    private enum Kind { case done, late, open }

    private func color(_ kind: Kind) -> Color {
        let palette = WatchGlanceTone.palette
        if kind == .open { return WatchGlanceTone.empty(rendering) }
        if rendering != .fullColor { return palette.ink }
        return kind == .done ? palette.accent : palette.critical
    }

    @ViewBuilder private func center(_ ring: WatchTaskRing?) -> some View {
        let palette = WatchGlanceTone.palette
        if let ring, ring.isAllDone {
            JarvisIconName.checkmark.image.resizable().scaledToFit()
                .frame(width: FaceMetrics.iconSide, height: FaceMetrics.iconSide)
                .padding(FaceMetrics.ring)
                .foregroundStyle(palette.accent).widgetAccentable()
        } else {
            VStack(spacing: 0) {
                Text(ring.map { $0.left.formatted() } ?? "\u{2013}")
                    .font(WatchGlanceType.text(17, .semibold)).monospacedDigit()
                    .foregroundStyle(ring?.total == 0 ? palette.inkFaint : palette.ink)
                Text("left").textCase(.uppercase)
                    .font(WatchGlanceType.text(8, .semibold)).foregroundStyle(palette.inkMuted)
            }
            .lineLimit(1).minimumScaleFactor(0.6)
        }
    }

    private func spoken(_ ring: WatchTaskRing?) -> String {
        guard let ring else { return "Unavailable" }
        if ring.total == 0 { return "Nothing due today" }
        if ring.isAllDone { return "All \(ring.total) done" }
        return "\(ring.left) left, \(ring.late) late, \(ring.done) done"
    }
}

/// Top right: the sound wave. A tap starts Dictate; Talk is on the orange button.
struct WatchDictateGlance: View {
    var body: some View {
        let palette = WatchGlanceTone.palette
        ZStack {
            Circle().strokeBorder(palette.accent, lineWidth: FaceMetrics.waveRing)
            WatchWaveShape()
                .stroke(palette.accent, style: StrokeStyle(lineWidth: FaceMetrics.waveStroke, lineCap: .round))
                .frame(width: FaceMetrics.waveWidth, height: FaceMetrics.waveHeight)
        }
        .widgetAccentable()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Dictate to Jarvis")
    }
}

private struct WatchWaveShape: Shape {
    func path(in rect: CGRect) -> Path {
        let bars: [(x: CGFloat, top: CGFloat, bottom: CGFloat)] =
            [(3, 9, 13), (7.5, 6, 16), (12, 2, 20), (16.5, 6, 16), (21, 9, 13)]
        var path = Path()
        for bar in bars {
            let x = rect.minX + bar.x / 24 * rect.width
            path.move(to: CGPoint(x: x, y: rect.minY + bar.top / 22 * rect.height))
            path.addLine(to: CGPoint(x: x, y: rect.minY + bar.bottom / 22 * rect.height))
        }
        return path
    }
}

enum WatchBodyMetric {
    case weight, fat, lean

    var label: String {
        switch self {
        case .weight: "weight"
        case .fat: "fat %"
        case .lean: "lean"
        }
    }

    var name: String {
        switch self {
        case .weight: "Weight"
        case .fat: "Body fat"
        case .lean: "Lean body mass"
        }
    }

    var unit: String {
        self == .fat ? "percent" : "kilograms"
    }

    func points(_ composition: JarvisWidgetComposition?) -> [JarvisWidgetComposition.Point]? {
        switch self {
        case .weight: composition?.weight
        case .fat: composition?.bodyFat
        case .lean: composition?.leanMass
        }
    }

    func sparkline(_ entry: WatchEntry) -> WatchBodySparkline? {
        WatchBodySparkline(points(entry.dashboard?.composition),
                           generatedAt: entry.dashboard?.composition?.generatedAt, now: entry.date)
    }
}

/// Bottom row: the latest value with its 30-day line, dimmed when the iPhone's read is old.
struct WatchBodyGlance: View {
    let entry: WatchEntry
    let metric: WatchBodyMetric

    var body: some View {
        let palette = WatchGlanceTone.palette
        let spark = metric.sparkline(entry)
        VStack(spacing: FaceMetrics.dotGap / 2) {
            Text(metric.label).textCase(.uppercase)
                .font(WatchGlanceType.text(8, .semibold)).foregroundStyle(palette.inkMuted)
            Text(spark.map { $0.latest.formatted(.number.precision(.fractionLength(1))) } ?? "\u{2013}")
                .font(WatchGlanceType.text(14, .semibold)).monospacedDigit().foregroundStyle(palette.ink)
            WatchSparkline(points: spark?.points ?? [])
                .frame(width: FaceMetrics.sparkWidth, height: FaceMetrics.sparkHeight)
        }
        .lineLimit(1).minimumScaleFactor(0.7)
        .opacity(spark?.isStale == true ? FaceMetrics.dim : 1)
        .privacySensitive()
        .watchGlanceAccessibility(metric.name, value: spark.map {
            "\($0.latest.formatted(.number.precision(.fractionLength(1)))) \(metric.unit)\($0.isStale ? ", not current" : "")"
        } ?? "Unavailable")
    }
}

struct WatchSparkline: View {
    let points: [WatchBodySparkline.Point]

    var body: some View {
        GeometryReader { proxy in
            Path { path in
                for (index, point) in points.enumerated() {
                    let position = CGPoint(x: proxy.size.width * point.x, y: proxy.size.height * (1 - point.y))
                    if index == 0 { path.move(to: position) } else { path.addLine(to: position) }
                }
            }
            .stroke(WatchGlanceTone.palette.accent,
                    style: StrokeStyle(lineWidth: FaceMetrics.sparkStroke, lineCap: .round, lineJoin: .round))
            .widgetAccentable()
        }
        .accessibilityHidden(true)
    }
}

/// Talk: the Jarvis mark, for a face without the Action button. A tap starts a voice session.
struct WatchTalkGlance: View {
    var body: some View {
        Image("JarvisMark")
            .resizable()
            .widgetAccentedRenderingMode(.accentedDesaturated)
            .scaledToFit()
            .frame(width: FaceMetrics.markSide, height: FaceMetrics.markSide)
            .widgetAccentable()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(JarvisWidgetCopy.talk.text(language: .default))
    }
}

/// Log lift: one icon that opens the capture at once.
struct WatchActionGlance: View {
    let icon: JarvisIconName
    let label: String

    var body: some View {
        icon.image
            .resizable().scaledToFit()
            .frame(width: FaceMetrics.iconSide, height: FaceMetrics.iconSide)
            .foregroundStyle(WatchGlanceTone.palette.accent)
            .widgetAccentable()
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}

// MARK: Middle rectangle

/// Next event, today's steps to their goal, this week's gym and runs, and the battery.
struct WatchTodayGlance: View {
    let entry: WatchEntry

    var body: some View {
        VStack(alignment: .leading, spacing: FaceMetrics.lineGap) {
            eventLine
            WatchStepsRow(entry: entry)
            HStack(spacing: FaceMetrics.itemGap) {
                WatchTrainingRow(health: entry.health)
                Spacer(minLength: 0)
                if let battery = entry.freshBattery { WatchBatteryLabel(battery: battery) }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    @ViewBuilder private var eventLine: some View {
        let palette = WatchGlanceTone.palette
        if let agenda = entry.todayDashboard?.agenda {
            if let next = WatchNextEvent(agenda: agenda, now: entry.date, calendar: entry.calendar) {
                HStack(alignment: .firstTextBaseline, spacing: FaceMetrics.itemGap) {
                    Text(lead(next)).font(WatchGlanceType.text(12, .semibold)).foregroundStyle(palette.accent)
                        .widgetAccentable()
                    Text(next.entry.title).font(WatchGlanceType.text(12, .semibold)).foregroundStyle(palette.ink)
                    if let detail = trailing(next) {
                        Spacer(minLength: 0)
                        detail.font(WatchGlanceType.text(11)).foregroundStyle(palette.inkMuted)
                            .layoutPriority(1)
                    }
                }
                .lineLimit(1)
                .privacySensitive()
            } else {
                Text("Nothing more today").font(WatchGlanceType.text(12)).foregroundStyle(palette.inkMuted)
            }
        } else {
            Text("Agenda \u{2013}").font(WatchGlanceType.text(12)).foregroundStyle(palette.inkMuted)
        }
    }

    private func lead(_ next: WatchNextEvent) -> String {
        switch next.timing {
        case .upcoming: next.entry.start.formatted(.dateTime.hour().minute())
        case .now: "Now"
        case .allDayToday: "Today"
        case .laterDay, .laterAllDay: next.entry.start.formatted(.dateTime.weekday(.abbreviated))
        }
    }

    /// A countdown only for a timed event still to come today. A later all-day event says "all day"; today's has no
    /// detail, so its name gets the room.
    private func trailing(_ next: WatchNextEvent) -> Text? {
        switch next.timing {
        case .upcoming: Text("in \(Text(next.entry.start, style: .relative))")
        case .now: Text("until \(next.entry.end.formatted(.dateTime.hour().minute()))")
        case .allDayToday: nil
        case .laterAllDay: Text("all day")
        case .laterDay: Text(next.entry.start.formatted(.dateTime.hour().minute()))
        }
    }
}

/// Steps against today's goal, raised when the week is behind, with a tick at the plain target.
struct WatchStepsRow: View {
    let entry: WatchEntry
    @Environment(\.widgetRenderingMode) private var rendering

    var body: some View {
        let palette = WatchGlanceTone.palette
        let health = entry.todayHealth
        let steps = health?.steps
        let goal = WatchStepGoal(target: health?.stepGoal, weekSteps: health?.weekSteps, now: entry.date,
                                 calendar: entry.calendar)
        VStack(alignment: .leading, spacing: FaceMetrics.lineGap) {
            HStack(alignment: .firstTextBaseline, spacing: FaceMetrics.lineGap) {
                Text(steps.map { $0.formatted() } ?? "\u{2013}")
                    .font(WatchGlanceType.text(17, .semibold)).monospacedDigit().foregroundStyle(palette.ink)
                Text("steps").font(WatchGlanceType.text(11)).foregroundStyle(palette.inkMuted)
                Spacer(minLength: 0)
                if let steps, let goal {
                    Text(goal.toGo(steps) == 0 ? "goal reached" : "\(goal.toGo(steps).formatted()) to go")
                        .font(WatchGlanceType.text(11)).foregroundStyle(palette.inkMuted)
                }
            }
            .lineLimit(1).minimumScaleFactor(0.8)
            bar(fraction: steps.flatMap { goal?.fraction($0) }, tick: goal?.tick)
        }
        .privacySensitive()
        .watchGlanceAccessibility("Steps", value: steps.map { steps in
            guard let goal else { return steps.formatted() }
            return "\(steps.formatted()) of \(goal.today.formatted())"
        } ?? "Unavailable")
    }

    private func bar(fraction: Double?, tick: Double?) -> some View {
        let palette = WatchGlanceTone.palette
        return GeometryReader { proxy in
            ZStack(alignment: .leading) {
                Capsule().fill(WatchGlanceTone.empty(rendering))
                if let fraction, fraction > 0 {
                    Capsule().fill(palette.accent).frame(width: max(FaceMetrics.bar, proxy.size.width * fraction))
                        .widgetAccentable()
                }
                if let tick {
                    Capsule().fill(palette.ink)
                        .frame(width: FaceMetrics.tickWidth, height: FaceMetrics.tickHeight)
                        .offset(x: max(0, proxy.size.width * tick - FaceMetrics.tickWidth))
                }
            }
        }
        .frame(height: FaceMetrics.bar)
        .accessibilityHidden(true)
    }
}

/// Gym and run this week, a dot per planned session.
struct WatchTrainingRow: View {
    let health: WatchHealthSnapshot?
    @Environment(\.widgetRenderingMode) private var rendering

    var body: some View {
        HStack(spacing: FaceMetrics.itemGap) {
            count("Gym", done: health?.gym, goal: health?.gymGoal)
            count("Run", done: health?.runs, goal: health?.runGoal)
        }
        .font(WatchGlanceType.text(12))
        .foregroundStyle(WatchGlanceTone.palette.inkMuted)
        .lineLimit(1)
    }

    private func count(_ title: String, done: Int?, goal: Int?) -> some View {
        let palette = WatchGlanceTone.palette
        return HStack(spacing: FaceMetrics.dotGap) {
            Text(title)
            if let done, let goal, goal > 0, goal <= 7 {
                ForEach(0..<goal, id: \.self) { index in
                    Circle().fill(index < done ? palette.accent : WatchGlanceTone.empty(rendering))
                        .frame(width: FaceMetrics.dot, height: FaceMetrics.dot)
                        .widgetAccentable(index < done)
                }
            } else {
                Text(done.map { done in goal.map { "\(done)/\($0)" } ?? "\(done)" } ?? "\u{2013}")
                    .foregroundStyle(palette.ink)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title) this week")
        .accessibilityValue(done.map { done in goal.map { "\(done) of \($0)" } ?? "\(done)" } ?? "Unavailable")
    }
}

private struct WatchBatteryLabel: View {
    let battery: WatchBatteryReading

    var body: some View {
        let palette = WatchGlanceTone.palette
        HStack(spacing: FaceMetrics.dotGap) {
            JarvisIcon(systemName: symbol)
            Text("\(battery.percent)%").monospacedDigit()
        }
        .font(WatchGlanceType.text(11))
        .foregroundStyle(battery.isLow ? palette.critical : palette.inkMuted)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Battery \(battery.percent) percent" + (battery.isCharging ? ", charging" : ""))
    }

    private var symbol: String {
        if battery.isCharging { return "battery.100.bolt" }
        return switch battery.percent {
        case 88...: "battery.100"
        case 63..<88: "battery.75"
        case 38..<63: "battery.50"
        case 13..<38: "battery.25"
        default: "battery.0"
        }
    }
}

// MARK: Smart Stack

private struct WatchCardHeader: View {
    let title: String
    let detail: String?

    var body: some View {
        let palette = WatchGlanceTone.palette
        HStack(spacing: FaceMetrics.itemGap) {
            Text(title).font(WatchGlanceType.text(11, .semibold)).foregroundStyle(palette.accent).widgetAccentable()
            Spacer(minLength: 0)
            if let detail { Text(detail).font(WatchGlanceType.text(10.5)).foregroundStyle(palette.inkMuted) }
        }
        .lineLimit(1)
    }
}

private struct WatchCardButtonLabel: View {
    let title: String
    var isPrimary = false

    var body: some View {
        let palette = WatchGlanceTone.palette
        Text(title).font(WatchGlanceType.text(12.5, .semibold))
            .foregroundStyle(isPrimary ? palette.onAccent : palette.ink)
            .frame(maxWidth: .infinity, minHeight: FaceMetrics.button)
            .background(isPrimary ? palette.accent : palette.fillControl, in: Capsule())
            .widgetAccentable(isPrimary)
    }
}

/// The briefing, one message at a time in the iPhone's order. Next moves on without marking anything seen.
struct WatchBriefingCard: View {
    let slide: JarvisBriefingSlide

    var body: some View {
        let palette = WatchGlanceTone.palette
        VStack(alignment: .leading, spacing: FaceMetrics.dotGap) {
            WatchCardHeader(title: "Briefing", detail: detail)
            switch slide.content {
            case .message(let message, _, let count):
                Text(message.headline).font(WatchGlanceType.text(13, .semibold)).foregroundStyle(palette.ink)
                    .lineLimit(count > 1 ? 2 : 3).privacySensitive()
                if count > 1 {
                    Button(intent: WatchBriefingNextIntent(displayedID: message.id)) { WatchCardButtonLabel(title: "Next") }
                        .buttonStyle(.plain)
                }
            case .empty:
                Text("Nothing for Home").font(WatchGlanceType.text(13)).foregroundStyle(palette.inkMuted)
            case .unavailable:
                Text("Open Jarvis on your iPhone").font(WatchGlanceType.text(13)).foregroundStyle(palette.inkMuted)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var detail: String? {
        guard case .message(_, let position, let count) = slide.content else { return nil }
        let place = "\(position) of \(count)"
        return slide.asOf.map { "\(place) \u{00b7} \($0.formatted(.dateTime.hour().minute()))" } ?? place
    }
}

/// The next task with Done. A tap is recorded and sent by the Watch app; it never reads as done before the iPhone
/// confirms.
struct WatchNextTaskCardView: View {
    let card: WatchNextTaskCard
    let openCount: Int?

    var body: some View {
        let palette = WatchGlanceTone.palette
        VStack(alignment: .leading, spacing: FaceMetrics.dotGap) {
            WatchCardHeader(title: "Next task", detail: detail)
            if let task = card.task {
                Text(task.text).font(WatchGlanceType.text(14, .semibold)).foregroundStyle(palette.ink)
                    .lineLimit(1).privacySensitive()
            }
            switch card.status {
            case .ready:
                if let task = card.task {
                    Button(intent: WatchTaskDoneIntent(task: task, revision: card.revision)) {
                        WatchCardButtonLabel(title: "\u{2713} Done", isPrimary: true)
                    }
                    .buttonStyle(.plain)
                }
            case .waiting(let state):
                status(state == .uncertain ? "Sent. Not confirmed yet." : "Not sent yet. Sends when Jarvis runs.",
                       color: palette.inkMuted)
            case .unconfirmed: stopped("Couldn't confirm. Check Tasks.", color: palette.caution)
            case .changed: stopped("Task changed. Check Tasks.", color: palette.caution)
            case .failed: stopped("Not done. Check Tasks.", color: palette.critical)
            case .nothing:
                status("No tasks due", color: palette.inkMuted)
            case .unknown:
                status("Open Jarvis on your iPhone", color: palette.inkMuted)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var detail: String? {
        let open = openCount.map { "\($0) open" }
        let sending = card.pending > 0 ? "\(card.pending) to confirm" : nil
        let parts = [open, sending].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " \u{00b7} ")
    }

    private func status(_ text: String, color: Color) -> some View {
        Text(text).font(WatchGlanceType.text(11)).foregroundStyle(color).lineLimit(2)
    }

    /// A tap that will not be sent again, until Dan has seen it.
    private func stopped(_ text: String, color: Color) -> some View {
        HStack(spacing: FaceMetrics.itemGap) {
            status(text, color: color)
            if let task = card.task {
                Button(intent: WatchTaskFailureDismissIntent(taskID: task.id)) { WatchCardButtonLabel(title: "OK") }
                    .buttonStyle(.plain)
            }
        }
    }
}

/// Health for the Smart Stack: steps, training and the three body values. Its size allows no 30-day lines.
struct WatchHealthCard: View {
    let entry: WatchEntry

    var body: some View {
        VStack(alignment: .leading, spacing: FaceMetrics.dotGap) {
            WatchStepsRow(entry: entry)
            WatchTrainingRow(health: entry.health)
            HStack(spacing: FaceMetrics.itemGap) {
                value(.weight, unit: "kg")
                value(.fat, unit: "%")
                value(.lean, unit: "kg lean")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func value(_ metric: WatchBodyMetric, unit: String) -> some View {
        let palette = WatchGlanceTone.palette
        let spark = metric.sparkline(entry)
        let number = spark.map { $0.latest.formatted(.number.precision(.fractionLength(1))) } ?? "\u{2013}"
        return HStack(alignment: .firstTextBaseline, spacing: 1) {
            Text(number).font(WatchGlanceType.text(12.5, .semibold)).monospacedDigit().foregroundStyle(palette.ink)
            Text(unit).font(WatchGlanceType.text(9)).foregroundStyle(palette.inkMuted)
        }
        .lineLimit(1).minimumScaleFactor(0.7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .opacity(spark?.isStale == true ? FaceMetrics.dim : 1)
        .privacySensitive()
        .watchGlanceAccessibility(metric.name, value: spark == nil ? "Unavailable" : "\(number) \(metric.unit)")
    }
}
