import JarvisCore
import SwiftUI

/// The quick off switch for the cold-start opening screen: Settings > General > Opening screen, or the
/// `--no-opening` launch argument in debug builds.
enum JarvisOpening {
    static let enabledKey = "jarvis.opening.enabled"

    static var isEnabled: Bool {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--no-opening") { return false }
        #endif
        return UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true
    }
}

/// Connection evidence from the reads the app already makes. A read takes `account` before it starts and records under
/// it, so an answer that arrives after sign-out, another sign-in, lost access or cancellation changes nothing.
@MainActor
enum JarvisOpeningEvidence {
    /// Set while the opening is up, so a source it learns of can fly in.
    static var onSource: ((JarvisOpeningSource, Bool) -> Void)?

    static var account: String { JarvisOpeningMemory().account }

    static func record(_ source: JarvisOpeningSource, connected: Bool, account: String) {
        guard !Task.isCancelled, !JarvisComposition.accountAccessSuspended,
              JarvisOpeningMemory().record(source, connected: connected, account: account) else { return }
        onSource?(source, connected)
    }
}

/// Where the shell and Home say what their own cold-start reads answered. It exists only while the opening is up.
@MainActor
final class JarvisOpeningReporter {
    var onStep: ((JarvisOpeningStep, JarvisOpeningStepStatus, Int?) -> Void)?
    var onRouteAway: (() -> Void)?
    /// Home's card outlines in screen coordinates, which the burst flies to.
    private(set) var cardFrames: [String: CGRect] = [:]

    func step(_ step: JarvisOpeningStep, _ status: JarvisOpeningStepStatus, count: Int? = nil) {
        onStep?(step, status, count)
    }

    /// Something other than Home is being opened.
    func routeAway() { onRouteAway?() }

    func card(_ id: String, at frame: CGRect) { cardFrames[id] = frame }
}

private struct JarvisOpeningReporterKey: EnvironmentKey {
    static let defaultValue: JarvisOpeningReporter? = nil
}

extension EnvironmentValues {
    var jarvisOpening: JarvisOpeningReporter? {
        get { self[JarvisOpeningReporterKey.self] }
        set { self[JarvisOpeningReporterKey.self] = newValue }
    }
}

/// Reports a Home card's outline to the opening.
struct JarvisOpeningTarget: ViewModifier {
    let id: String
    @Environment(\.jarvisOpening) private var opening

    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { opening?.card(id, at: $0) }
    }
}

/// The cold-start opening (ScreenPhoneFirstRun, Gravity): the connected sources fly into the filament orb, the five
/// real reads tick, then Ready and a burst into Home. It draws on a timeline and changes no state per frame; a tap
/// after unlock skips it. It never touches the microphone and never claims what has not happened.
struct JarvisOpeningView: View {
    let run: JarvisOpeningRun
    let timing: JarvisOpeningTiming
    let field: JarvisGravityField
    let reporter: JarvisOpeningReporter
    /// Source cards, the name and the counts are drawn and spoken only while unlocked.
    let isUnlocked: Bool
    let onSkip: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme

    private var colors: JarvisFilamentOrbColors {
        JarvisFilamentOrbColors(tokens: design.palette.tokens(colorScheme))
    }

    var body: some View {
        GeometryReader { proxy in
            let layout = JarvisGravityLayout(size: proxy.size)
            TimelineView(.animation(minimumInterval: 1.0 / 60)) { timeline in
                let frame = run.frame(at: timeline.date, timing: timing)
                ZStack {
                    if timing.isStill {
                        stillField(frame, layout)
                    } else {
                        gravity(frame, layout)
                    }
                    status(frame, layout)
                }
                .frame(width: proxy.size.width, height: proxy.size.height)
                .opacity(frame.opacity)
            }
        }
        .ignoresSafeArea()
        .contentShape(Rectangle())
        .onTapGesture(perform: onSkip)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisNotesLocalization.string(.openingLabel))
        .accessibilityValue(spokenProgress)
        .accessibilityAddTraits(.updatesFrequently)
        .accessibilityAction(named: Text(JarvisNotesLocalization.string(.openingSkip)), onSkip)
        .accessibilityIdentifier("opening.screen")
    }

    private var statuses: [JarvisOpeningStepStatus] { JarvisOpeningStep.allCases.map { run.status(of: $0) } }

    /// Counts and the name are spoken only while unlocked and once everything has answered.
    private var spokenProgress: String {
        if isUnlocked, run.settledAt != nil, !run.hasFailure {
            return [run.summary.title(language: .default), run.summary.details(language: .default)]
                .compactMap { $0 }.joined(separator: ". ")
        }
        var value = String(format: JarvisNotesLocalization.string(.openingProgressValue),
                           statuses.filter { $0 == .fresh }.count, statuses.count)
        let failed = statuses.filter { $0 == .failed }.count
        if failed > 0 {
            value += ", " + String(format: JarvisNotesLocalization.string(.openingProgressFailed), failed)
        }
        return value
    }

    // MARK: Motion

    private func gravity(_ frame: JarvisOpeningFrame, _ layout: JarvisGravityLayout) -> some View {
        let home = frame.burst.map { frame.time > $0 } == true
            ? JarvisGravityField.homeTargets(homeRects(layout), count: field.particles.count) : []
        return Canvas { context, size in
            var drawing = context
            zoom(&drawing, frame, layout)
            JarvisGravityPainter(field: field, colors: colors, time: frame.time, ready: frame.ready,
                                 burst: frame.burst, home: home)
                .paint(&drawing, size: size)
            if isUnlocked { drawCards(&drawing, frame, layout) }
        } symbols: {
            ForEach(Array(field.cards.enumerated()), id: \.offset) { index, card in
                chip(card.source).tag(index * 2)
                chip(card.source, isLit: true).tag(index * 2 + 1)
            }
        }
    }

    private func zoom(_ context: inout GraphicsContext, _ frame: JarvisOpeningFrame, _ layout: JarvisGravityLayout) {
        guard frame.zoom != 1 else { return }
        context.translateBy(x: layout.centre.x, y: layout.centre.y)
        context.scaleBy(x: frame.zoom, y: frame.zoom)
        context.translateBy(x: -layout.centre.x, y: -layout.centre.y)
    }

    private func drawCards(_ context: inout GraphicsContext, _ frame: JarvisOpeningFrame,
                           _ layout: JarvisGravityLayout) {
        let burst = frame.burst ?? .infinity
        let leaving = 1 - JarvisGravityField.phase(frame.time, burst - 0.1, burst + 0.15)
        for (index, card) in field.cards.enumerated() {
            guard leaving > 0, let resting = context.resolveSymbol(id: index * 2),
                  let lit = context.resolveSymbol(id: index * 2 + 1),
                  let pose = JarvisGravityField.pose(card, at: frame.time, width: resting.size.width) else { continue }
            var copy = context
            let centre = layout.point(pose.x, pose.y)
            copy.translateBy(x: centre.x, y: centre.y)
            copy.scaleBy(x: pose.scale * layout.scale, y: pose.scale * layout.scale)
            copy.opacity = pose.opacity * leaving
            copy.draw(resting, at: .zero)
            copy.opacity = pose.opacity * pose.lit * leaving
            copy.draw(lit, at: .zero)
        }
    }

    /// Home's visible cards, or the reference outlines, plus where the composer and the bar stand.
    private func homeRects(_ layout: JarvisGravityLayout) -> [CGRect] {
        let screen = CGRect(origin: .zero, size: layout.size)
        let cards = reporter.cardFrames.sorted { $0.key < $1.key }.map(\.value).filter { $0.intersects(screen) }
        guard !cards.isEmpty else { return JarvisGravityField.fallbackHome }
        return cards.map(layout.logical) + JarvisGravityField.fallbackHome.suffix(2)
    }

    private func chip(_ source: JarvisOpeningSource, isLit: Bool = false, isCompact: Bool = false) -> some View {
        JarvisSourceChip(icon: source.icon, title: JarvisNotesLocalization.string(source.titleKey),
                         isLit: isLit, isCompact: isCompact)
    }

    // MARK: Reduce Motion

    /// A still orb and a still list of sources; only opacity changes.
    private func stillField(_ frame: JarvisOpeningFrame, _ layout: JarvisGravityLayout) -> some View {
        let t = frame.time, burst = frame.burst ?? .infinity
        let leaving = 1 - JarvisGravityField.phase(t, burst, burst + 0.3)
        let shown = isUnlocked ? field.cards : []
        let rows = [shown.prefix(4), shown.dropFirst(4).prefix(3), shown.dropFirst(7)]
        return ZStack {
            JarvisOpeningStillOrb(colors: colors)
                .equatable()
                .opacity(JarvisGravityField.phase(t, 0, 0.5) * leaving)
            ForEach(Array(rows.enumerated()), id: \.offset) { row, cards in
                HStack(spacing: 8) {
                    ForEach(Array(cards), id: \.source) { card in
                        chip(card.source, isCompact: true)
                            .opacity(JarvisGravityField.phase(t, card.from, card.from + 0.25) * leaving)
                    }
                }
                .scaleEffect(layout.scale)
                .position(layout.point(JarvisGravityField.centreX, 104 + Double(row) * 40))
            }
        }
    }

    // MARK: Progress and Ready

    @ViewBuilder
    private func status(_ frame: JarvisOpeningFrame, _ layout: JarvisGravityLayout) -> some View {
        let t = frame.time, burst = frame.burst ?? .infinity, ready = frame.ready ?? .infinity
        let visible = JarvisGravityField.phase(t, 0.15, 0.4)
            * (1 - JarvisGravityField.phase(t, burst - 0.1, burst + 0.15))
        let x = JarvisGravityField.centreX
        if t < ready || !isUnlocked {
            JarvisStepTicks(statuses: statuses)
                .position(layout.point(x, 657.5))
                .opacity(visible * (1 - JarvisGravityField.phase(t, ready - 0.2, ready)))
        } else {
            let k = JarvisGravityField.easeOut(JarvisGravityField.phase(t, ready, ready + 0.35))
            let rise = timing.isStill ? 0 : (1 - k) * 14
            JarvisGateText(run.summary.title(language: .default), .display)
                .frame(maxWidth: layout.size.width)
                .position(layout.point(x, 619 + rise))
                .opacity(visible * k)
            if let details = run.summary.details(language: .default) {
                JarvisGateText(details, .lead)
                    .frame(maxWidth: layout.size.width)
                    .position(layout.point(x, 660 + rise))
                    .opacity(visible * JarvisGravityField.easeOut(
                        JarvisGravityField.phase(t, ready + 0.15, ready + 0.5)))
            }
        }
    }
}

/// The spiral as it settles, without sources, so it stays still as their chips appear.
private struct JarvisOpeningStillOrb: View, Equatable {
    let colors: JarvisFilamentOrbColors

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.colors == rhs.colors
    }

    var body: some View {
        Canvas { context, size in
            JarvisGravityPainter(field: JarvisGravityField(), colors: colors, time: 3.1, ready: nil, burst: nil,
                                 home: [], showsRing: false)
                .paint(&context, size: size)
        }
    }
}

private extension JarvisOpeningSource {
    var icon: JarvisIconName {
        switch self {
        case .calendar: .calendar
        case .mail: .envelope
        case .tasks: .checkmarkSquare
        case .vault: .docText
        case .memory: .bookmark
        case .health: .heart
        case .chats: .textBubble
        case .location: .location
        case .drive: .folder
        case .github: .arrowTriangleBranch
        }
    }
}
