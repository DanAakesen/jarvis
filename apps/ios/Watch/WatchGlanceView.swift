import JarvisCore
import SwiftUI
import WatchKit

/// The Watch glance: the large time over the orb, a short briefing, today's steps as a cumulative graph and the open
/// tasks. It reads the same dashboard and health snapshots as the rest of Home and invents nothing; what the
/// snapshots do not carry is left out or shown as a dash. The briefing message is the iPhone's current Home briefing
/// message, not the Daily brief. The wording and the freshness rules are `WatchGlance`
/// (JarvisCore); this file draws them. Where each part leads is `configuration`, so the navigation can change
/// without touching the layout. All of it belongs on the first screen (`WatchDesignMetrics.GlanceFit`). watchOS has
/// no way to hide its own clock, so the glance is laid out below it.
struct WatchGlanceView: View {
    let health: WatchHealthSnapshot?
    let dashboard: WatchDashboardSnapshot?
    let isSignedOut: Bool
    /// Voice is running: the orb resumes it instead of opening the chat chooser.
    let voiceActive: Bool
    var configuration = WatchGlanceConfiguration.proposal

    @Environment(\.isLuminanceReduced) private var isDimmed
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var battery = WatchBatteryMonitor()
    @State private var isShown = false
    @State private var isScrolledIn = true
    /// The height of the first screen below the system clock. Nil until it is measured.
    @State private var screenHeight: CGFloat?

    var body: some View {
        // The time is the point of the screen, so the glance keeps its own clock on the minute rather than on the
        // Home page's refresh. Always On redraws it once a minute as well.
        TimelineView(.everyMinute) { context in
            let glance = WatchGlance(health: health, dashboard: dashboard, isSignedOut: isSignedOut, now: context.date)
            WatchFirstScreen(height: screenHeight) {
                ViewThatFits(in: .vertical) {
                    content(glance, now: context.date, fit: .regular)
                    content(glance, now: context.date, fit: .compact)
                    content(glance, now: context.date, fit: .tight)
                }
            }
        }
        .background(alignment: .top) {
            Color.clear
                .containerRelativeFrame(.vertical)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { screenHeight = $0 }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        .onAppear {
            isShown = true
            battery.refresh()
        }
        .onDisappear { isShown = false }
        .onChange(of: scenePhase) { _, phase in if phase == .active { battery.refresh() } }
    }

    // MARK: Layout

    private func content(_ glance: WatchGlance, now: Date, fit: WatchDesignMetrics.GlanceFit) -> some View {
        let privacy = WatchGlancePrivacy.visibility(isLuminanceReduced: isDimmed)
        let signedIn = glance.session == .signedIn
        return VStack(alignment: .leading, spacing: CGFloat(fit.gap)) {
            header(now: now, stale: glance.hasStaleData).zIndex(1)
            timeBlock(now: now, showsOrb: signedIn, fit: fit)
            if signedIn {
                if privacy.showsBriefing { briefing(glance.briefing, now: now, fit: fit).zIndex(1) }
                if privacy.showsCounts { counts(glance, fit: fit) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func header(now: Date, stale: Bool) -> some View {
        let date = now.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
        return HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
            Text(date).textCase(.uppercase).watchType(.label).foregroundStyle(WatchColor.accentInk)
                .lineLimit(1).minimumScaleFactor(0.7)
            Spacer(minLength: CGFloat(WatchDesignMetrics.gap))
            if stale { WatchStatusMark(kind: .caution) }
            if let status = battery.status {
                HStack(spacing: 3) {
                    Text("\(status.percent)%").watchType(.label).foregroundStyle(WatchColor.ink)
                    JarvisIcon(systemName: status.symbolName).font(WatchFonts.icon(small: true))
                        .foregroundStyle(WatchColor.accentInk)
                }
                .accessibilityHidden(true)
            }
        }
        // Inset from the rounded corners of the display.
        .padding(.horizontal, CGFloat(WatchDesignMetrics.gap))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            [now.formatted(.dateTime.weekday(.wide).day().month(.wide)), battery.status?.spokenDescription,
             stale ? "Some information is not current" : nil].compactMap { $0 }.joined(separator: ", "))
    }

    @ViewBuilder
    private func timeBlock(now: Date, showsOrb: Bool, fit: WatchDesignMetrics.GlanceFit) -> some View {
        let time = now.formatted(.dateTime.hour().minute())
        let route = showsOrb ? configuration.orb.route(voiceActive: voiceActive) : nil
        let face = Text(time)
            .watchType(.glanceTime)
            .foregroundStyle(WatchColor.ink)
            .lineLimit(1)
            .minimumScaleFactor(0.5)
            // The box is shorter than the line in the smaller sizes; the digits must not shrink with it.
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity)
            .frame(height: CGFloat(fit.timeHeight))
            .background { if showsOrb { orb(size: fit.orb) } }
            .contentShape(Rectangle())
            .onScrollVisibilityChange(threshold: 0.25) { isScrolledIn = $0 }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(time)
            .accessibilityIdentifier("watch.glance.orb")
        if let route {
            NavigationLink(value: route.watchRoute) { face }
                .buttonStyle(.plain)
                .accessibilityHint(Self.hint(route))
        } else {
            face
        }
    }

    private func orb(size: Double) -> some View {
        let moves = WatchGlanceMotion.orb(
            isSceneActive: scenePhase == .active, isOnScreen: isShown && isScrolledIn,
            isLuminanceReduced: isDimmed, reduceMotion: reduceMotion,
            isLowPowerMode: battery.isLowPowerMode) == .live && !Self.isFixture
        return WatchFilamentOrb(activity: .idle, size: CGFloat(size),
                                isPaused: scenePhase != .active, isStill: !moves)
            .opacity(isDimmed ? WatchDesignMetrics.glanceOrbDimmedOpacity : WatchDesignMetrics.glanceOrbOpacity)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    // MARK: Briefing

    @ViewBuilder
    private func briefing(_ briefing: WatchGlance.Briefing, now: Date, fit: WatchDesignMetrics.GlanceFit) -> some View {
        let part = VStack(alignment: .leading, spacing: 2) {
            if let headline = briefing.headline {
                Text(Self.highlighted(headline, terms: briefing.highlights))
                    .watchType(.body).foregroundStyle(WatchColor.ink)
                    .lineLimit(fit.briefingLines)
            }
            if let line = briefing.eventLine(at: now) {
                Text(line).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
            }
            if briefing.isEmpty {
                Text("Briefing unavailable").watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
            }
        }
        .padding(.horizontal, CGFloat(WatchDesignMetrics.gap))
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("watch.glance.briefing")
        if !briefing.isEmpty, let route = configuration.briefing.route(voiceActive: voiceActive) {
            NavigationLink(value: route.watchRoute) { part }
                .buttonStyle(.plain)
                .accessibilityHint(Self.hint(route))
        } else {
            part
        }
    }

    private static func highlighted(_ text: String, terms: [String]) -> AttributedString {
        var result = AttributedString(text)
        for term in terms {
            if let range = result.range(of: term) { result[range].foregroundColor = WatchColor.accentInk }
        }
        return result
    }

    // MARK: Steps and tasks

    private func counts(_ glance: WatchGlance, fit: WatchDesignMetrics.GlanceFit) -> some View {
        HStack(alignment: .bottom, spacing: CGFloat(WatchDesignMetrics.gap)) {
            link(configuration.steps) { stepsPart(glance.steps, graphHeight: fit.graphHeight) }
            Rectangle().fill(WatchColor.line).frame(width: 1, height: CGFloat(WatchDesignMetrics.glanceDividerHeight))
                .accessibilityHidden(true)
            link(configuration.tasks) { tasksPart(glance.tasks) }
        }
        .padding(.horizontal, CGFloat(WatchDesignMetrics.gap))
    }

    @ViewBuilder
    private func link<Content: View>(_ destination: WatchGlanceConfiguration.Destination,
                                     @ViewBuilder content: () -> Content) -> some View {
        if let route = destination.route(voiceActive: voiceActive) {
            NavigationLink(value: route.watchRoute) { content() }
                .buttonStyle(.plain)
                .accessibilityHint(Self.hint(route))
        } else {
            content()
        }
    }

    private func stepsPart(_ steps: WatchGlance.Steps?, graphHeight: Double) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if let steps {
                Text(steps.count.formatted()).watchType(.glanceCount)
                    .foregroundStyle(steps.isCurrent ? WatchColor.ink : WatchColor.inkMuted)
                    .lineLimit(1).minimumScaleFactor(0.6)
                if steps.hasGraph {
                    WatchGlanceStepsGraph(points: steps.graphPoints)
                        .frame(height: CGFloat(graphHeight))
                }
            } else {
                Text("—").watchType(.glanceCount).foregroundStyle(WatchColor.inkFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Steps")
        .accessibilityValue(Self.stepsValue(steps))
        .accessibilityIdentifier("watch.glance.steps")
    }

    private func tasksPart(_ tasks: WatchGlance.Tasks?) -> some View {
        HStack(spacing: CGFloat(WatchDesignMetrics.gap)) {
            WatchGlanceTaskRing(isKnown: tasks != nil)
            if let tasks {
                if tasks.open > 0 {
                    Text(tasks.open.formatted()).watchType(.glanceCount)
                        .foregroundStyle(tasks.isCurrent ? WatchColor.ink : WatchColor.inkMuted)
                        .lineLimit(1).minimumScaleFactor(0.6)
                }
            } else {
                Text("—").watchType(.glanceCount).foregroundStyle(WatchColor.inkFaint)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Tasks")
        .accessibilityValue(Self.tasksValue(tasks))
        .accessibilityIdentifier("watch.glance.tasks")
    }

    // MARK: Spoken text

    private static func stepsValue(_ steps: WatchGlance.Steps?) -> String {
        guard let steps else { return "Not available" }
        let measured = steps.asOf.formatted(.dateTime.hour().minute())
        return "\(steps.count.formatted()), as of \(measured)" + (steps.isCurrent ? "" : ", not current")
    }

    private static func tasksValue(_ tasks: WatchGlance.Tasks?) -> String {
        guard let tasks else { return "Not available" }
        let text = tasks.open == 0 ? "None due today or overdue" : "\(tasks.open) due today or overdue"
        return text + (tasks.isCurrent ? "" : ", not current")
    }

    private static func hint(_ route: WatchGlanceRoute) -> String {
        switch route {
        case .chat: "Resumes your voice conversation"
        case .startChat: "Starts a chat"
        case .health: "Opens Health"
        case .tasks: "Opens your tasks"
        case .agenda: "Opens your agenda"
        case .brief: "Opens the daily brief"
        case .homeMessage: "Opens the full message"
        }
    }

    private static var isFixture: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("--watch-fixture")
        #else
        return false
        #endif
    }
}

extension WatchGlanceRoute {
    /// The Watch page this part of the glance opens.
    var watchRoute: WatchRoute {
        switch self {
        case .chat: .chat
        case .startChat: .startChat
        case .health: .health
        case .tasks: .tasks
        case .agenda: .agenda
        case .brief: .home
        case .homeMessage: .homeMessage
        }
    }
}

// MARK: - Parts

/// Steps so far today as a running total: a line in the theme's primary colour with a soft fill under it, ending on a
/// dot at the latest hour. The graph scales to the hours measured and to today's count, so it tells the shape of the
/// day, not a goal. A count that is not current is told by its muted number and the header's caution mark.
private struct WatchGlanceStepsGraph: View {
    let points: [WatchGlance.Steps.Point]

    var body: some View {
        Canvas { context, size in
            guard let first = points.first, let last = points.last else { return }
            let dot = CGFloat(WatchDesignMetrics.glanceGraphDot)
            let width = max(0, size.width - dot)
            let height = max(0, size.height - dot)
            func position(_ point: WatchGlance.Steps.Point) -> CGPoint {
                CGPoint(x: dot / 2 + CGFloat(point.x) * width, y: dot / 2 + CGFloat(1 - point.y) * height)
            }
            let color = WatchColor.accent
            var line = Path()
            line.move(to: position(first))
            for point in points.dropFirst() { line.addLine(to: position(point)) }
            var area = line
            area.addLine(to: CGPoint(x: position(last).x, y: size.height))
            area.addLine(to: CGPoint(x: position(first).x, y: size.height))
            area.closeSubpath()
            context.fill(area, with: .linearGradient(
                Gradient(colors: [color.opacity(WatchDesignMetrics.glanceGraphFill), color.opacity(0)]),
                startPoint: CGPoint(x: 0, y: 0), endPoint: CGPoint(x: 0, y: size.height)))
            context.stroke(line, with: .color(color), style: StrokeStyle(
                lineWidth: CGFloat(WatchDesignMetrics.glanceGraphLine), lineCap: .round, lineJoin: .round))
            let end = position(last)
            context.fill(Path(ellipseIn: CGRect(x: end.x - dot / 2, y: end.y - dot / 2, width: dot, height: dot)),
                         with: .color(color))
        }
        .accessibilityHidden(true)
    }
}

/// A ring with a check in green. The iPhone's snapshots carry the tasks still open and not a completed count, so the
/// ring has no progress to show; the number beside it says what is left.
private struct WatchGlanceTaskRing: View {
    /// False when the snapshot carries no tasks, so the ring stays muted and claims nothing.
    let isKnown: Bool

    var body: some View {
        ZStack {
            Circle().strokeBorder(isKnown ? WatchColor.positive : WatchColor.inkFaint,
                                  lineWidth: CGFloat(WatchDesignMetrics.glanceRingLine))
            JarvisIcon(.checkmark).font(WatchFonts.icon())
                .foregroundStyle(isKnown ? WatchColor.positive : WatchColor.inkMuted)
        }
        .frame(width: CGFloat(WatchDesignMetrics.glanceRing), height: CGFloat(WatchDesignMetrics.glanceRing))
        .accessibilityHidden(true)
    }
}

// MARK: - Layout

/// Offers its content the height of the first screen, so it can pick the sizes that fit, inside a scroll view that
/// offers no height of its own. It takes only the height the content uses; content that still does not fit scrolls.
private struct WatchFirstScreen: Layout {
    let height: CGFloat?

    private func offer(_ proposal: ProposedViewSize) -> ProposedViewSize {
        ProposedViewSize(width: proposal.width, height: height ?? proposal.height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        subviews.first?.sizeThatFits(offer(proposal)) ?? .zero
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, proposal: offer(proposal))
    }
}

// MARK: - Battery

/// The Watch's own battery. It is read on the Watch and is in no shared snapshot, so the glance asks the device on
/// appearing and once a minute. A Simulator reports no level; a fixture run shows a fixed one so captures are stable.
@MainActor
final class WatchBatteryMonitor: ObservableObject {
    @Published private(set) var status: WatchBatteryStatus?
    @Published private(set) var isLowPowerMode = false

    private let isFixture: Bool

    init() {
        #if DEBUG
        isFixture = ProcessInfo.processInfo.arguments.contains("--watch-fixture")
        #else
        isFixture = false
        #endif
        if !isFixture { WKInterfaceDevice.current().isBatteryMonitoringEnabled = true }
        refresh()
    }

    func refresh() {
        if isFixture {
            status = WatchBatteryStatus(level: 0.78, isCharging: false)
            return
        }
        let device = WKInterfaceDevice.current()
        let charging = device.batteryState == .charging || device.batteryState == .full
        status = WatchBatteryStatus(level: device.batteryLevel, isCharging: charging)
        isLowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
    }
}
