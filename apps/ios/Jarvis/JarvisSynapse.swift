import JarvisCore
import SwiftUI

/// The reference measures in points at the default text size. Narrow screens shrink the orb first.
enum SynapseDesign {
    static let motion = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.55)
    /// A saved turn's sources opening from its summary: the same curve, a little slower.
    static let reveal = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.75)
    static let flow = 0.7
    static let port: CGFloat = 7
    static let title: CGFloat = 12
    static let line: CGFloat = 11
    static let cameraGap: CGFloat = 12
    static let preview: CGFloat = 156
    static let largePreview: CGFloat = 246
    static let callHeight = SynapseLayout.callHeight
    static let compactOrb = SynapseLayout.compactOrb
    /// The list of sources shown at large text sizes; with the orb and status above it, it grows as the status does.
    static let accessibleListHeight: CGFloat = 142
    static let accessibleCompactListHeight: CGFloat = 66
    /// While earlier messages are read the orb waits here, between the title and Search.
    static let dockOrb: CGFloat = 64
    static let headerRowHeight: CGFloat = 60
    /// The state under the orb.
    static let stateWidth: CGFloat = 140
    static let stateHeight: CGFloat = 16
    static let shimmer: TimeInterval = 1.6
    /// Down from the header: the orb travels, then the wires and names fan out. Back up they fold first.
    static let travelTime = 0.45
    static let travel = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: travelTime)
    static let travelBack = travel.delay(0.14)
    static let fan = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.4).delay(travelTime * 0.7)
    static let fold = Animation.timingCurve(0.4, 0, 0.6, 1, duration: 0.2)
    static let headerFade: CGFloat = 48
    /// How far the header's fade runs past the stage: less than the transcript's top padding and spacing, so
    /// messages at rest stay clear.
    static let headerOverhang: CGFloat = 24
    static let runHeight = SynapseLayout.runHeight
    static let cameraCaptionHeight: CGFloat = 72
    static let captionHeight: CGFloat = 132
}

private extension SynapseSource {
    var symbol: String {
        switch self {
        case .drive: "folder"
        case .groceries: "cart"
        case .factory: "arrow.triangle.branch"
        case .calendar: "calendar"
        case .mail: "envelope"
        case .notes: "book.closed"
        case .tasks: "checkmark.circle"
        case .memory: "brain"
        case .health: "heart.text.square"
        case .github: "point.3.connected.trianglepath.dotted"
        case .web: "globe"
        }
    }
}

private func seconds(_ duration: TimeInterval) -> String {
    String(format: "%.1f s", max(0, duration))
}

extension SynapseDesign {
    /// At large text sizes the sources are a list instead of names around the orb.
    static func usesList(_ typeSize: DynamicTypeSize) -> Bool {
        typeSize.isAccessibilitySize || typeSize >= .xxLarge
    }

    /// The live Chat stage's height at either size.
    static func liveHeight(compact: Bool, typeSize: DynamicTypeSize, labelHeight: CGFloat) -> CGFloat {
        if usesList(typeSize) { return listHeight(compact: compact, labelHeight: labelHeight) }
        return SynapseLayout.chatHeight(compact: compact, labelHeight: labelHeight)
    }

    static func listRunHeight(_ labelHeight: CGFloat) -> CGFloat { max(runHeight, labelHeight + 8) }

    static func listHeight(compact: Bool, labelHeight: CGFloat) -> CGFloat {
        listRunHeight(labelHeight) + compactOrb + labelHeight + (compact ? accessibleCompactListHeight : accessibleListHeight)
    }

    /// How far the docked orb and its state reach under the header row.
    static func dockOverhang(rowHeight: CGFloat, labelHeight: CGFloat) -> CGFloat {
        max(0, (dockOrb - rowHeight) / 2 + labelHeight + 2)
    }
}

struct JarvisSynapseSummary: View {
    let turn: SynapseTurn
    var expanded = false
    var closing = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.compact) {
            HStack(spacing: theme.spacing.compact) {
                if !turn.sources.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: theme.spacing.compact) {
                            ForEach(turn.sources, id: \.self) { source in
                                JarvisIcon(systemName: source.symbol)
                            }
                        }.fixedSize()
                        Text("\(turn.sources.count) sources").fixedSize()
                        EmptyView()
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(turn.sources.map(\.rawValue).joined(separator: ", "))
                }
                Text(turn.countLabel).layoutPriority(1)
                if let duration = turn.duration { Text("· \(seconds(duration))") }
                if !turn.sources.isEmpty {
                    JarvisIcon(systemName: closing ? "xmark" : (expanded ? "chevron.up" : "chevron.down"))
                }
            }
            .lineLimit(closing ? 1 : nil)
            if !turn.notes.isEmpty && !closing {
                Text(turn.notes.joined(separator: " · ")).foregroundStyle(design.palette.caution)
            }
        }
        .font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
        .monospacedDigit()
        .foregroundStyle(design.palette.inkMuted)
        .accessibilityElement(children: .combine)
    }
}

private extension SynapseTurn {
    var countLabel: String { steps.count == 1 ? "1 step" : "\(steps.count) steps" }
}

/// Chat's floating header, drawn over the transcript: the title row, the Synapse stage under it and the one orb with
/// its state. Reading earlier messages folds the stage away and carries the orb up between the title and Search. None
/// of it takes part in the transcript's layout (`JarvisSynapseSpace` does), so reading never moves the messages.
struct JarvisSynapseHeader: View {
    let title: String
    let language: JarvisAppLanguage
    let state: String
    let active: Bool
    let turn: SynapseTurn
    let inspecting: Bool
    /// Earlier messages are being read, away from the latest.
    let docked: Bool
    var compact = false
    @Binding var rowHeight: CGFloat
    let onClose: () -> Void
    let onVoice: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.jarvisDesign) private var design
    @ScaledMetric(relativeTo: .caption) private var labelHeight: CGFloat = SynapseDesign.stateHeight
    @State private var stageHeight: CGFloat = 0

    private var busy: Bool { active && !inspecting }
    private var resize: Animation { inspecting ? SynapseDesign.reveal : SynapseDesign.motion }
    /// Keep the names and wires on the solid part of the header. Fade below the status.
    private var groundSolid: CGFloat {
        guard !docked else { return rowHeight }
        return rowHeight + stageHeight
    }

    var body: some View {
        VStack(spacing: 0) {
            JarvisPageHeader(title: title, language: language)
                .environment(\.jarvisHeaderSlot, .top)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { rowHeight = $0 }
            stage
        }
        .overlay(alignment: .top) { orb.jarvisTypeBoundary() }
        .background(alignment: .top) { ground.jarvisTypeBoundary() }
        .jarvisAnimation(resize, value: compact)
        .jarvisAnimation(resize, value: stageHeight)
    }

    /// One aligned layer behind the frosted header keeps transcript text out of the thin wires.
    private var ground: some View {
        JarvisTopBackdrop(height: groundSolid, fade: docked ? SynapseDesign.headerFade : SynapseDesign.headerOverhang)
            .background(alignment: .top) {
                if !docked {
                    GeometryReader { proxy in
                        JarvisBackdropLayer(windowOrigin: proxy.frame(in: .global).origin)
                    }
                    .frame(height: groundSolid + SynapseDesign.headerOverhang)
                    .mask {
                        VStack(spacing: 0) {
                            Rectangle()
                            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
                                .frame(height: SynapseDesign.headerOverhang)
                        }
                    }
                    .opacity(design.legibleOpacity(0.85, floor: 0.75))
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .jarvisAnimation(docked ? SynapseDesign.fold : SynapseDesign.travel, value: docked)
    }

    private var stage: some View {
        JarvisSynapseStage(turn: turn, busy: busy, inspecting: inspecting, onClose: onClose, paused: docked,
                           compact: compact, fanned: !docked)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stageHeight = $0 }
            // Only a saved turn's Close and the large-text list take touches; elsewhere a drag reaches the transcript.
            .allowsHitTesting(inspecting || (!docked && SynapseDesign.usesList(typeSize)))
            .accessibilityHidden(docked)
            .jarvisAnimation(docked ? SynapseDesign.fold : SynapseDesign.fan, value: docked)
    }

    private var orb: some View {
        GeometryReader { proxy in
            let frame = orbFrame(width: proxy.size.width)
            JarvisSynapseOrb(
                state: state, busy: active,
                orbState: busy ? (turn.current == nil ? .thinking : .acting) : .idle,
                diameter: frame.width, labelHeight: labelHeight,
                stateWidth: docked || inspecting || SynapseDesign.usesList(typeSize)
                    ? SynapseDesign.stateWidth : SynapseLayout.stateWidth(at: proxy.size.width),
                framesPerSecond: docked || compact ? 30 : 60, onVoice: onVoice
            )
            .position(x: frame.midX, y: frame.midY + labelHeight / 2)
        }
        .jarvisAnimation(docked ? SynapseDesign.travelBack : SynapseDesign.travel, value: docked)
        .jarvisAnimation(resize, value: compact)
        .jarvisAnimation(resize, value: inspecting)
    }

    /// Where the orb is: between the title and Search while docked, else where the stage draws its wires to.
    private func orbFrame(width: CGFloat) -> CGRect {
        if docked {
            let size = SynapseDesign.dockOrb
            return CGRect(x: (width - size) / 2, y: (rowHeight - size) / 2, width: size, height: size)
        }
        let layout = SynapseLayout(width: width, compact: compact, cards: inspecting && !compact ? turn.sources : [])
        if SynapseDesign.usesList(typeSize) || layout.needsScrolling {
            let size = SynapseDesign.compactOrb
            return CGRect(x: (width - size) / 2, y: rowHeight + SynapseDesign.listRunHeight(labelHeight),
                          width: size, height: size)
        }
        return layout.orb.offsetBy(dx: 0, dy: rowHeight)
    }
}

/// The one Chat orb with the state under it. It is a single view that only changes size and place, so its motion never
/// restarts between the header and the stage.
struct JarvisSynapseOrb: View {
    let state: String
    let busy: Bool
    let orbState: JarvisFilamentOrbState
    let diameter: CGFloat
    let labelHeight: CGFloat
    let stateWidth: CGFloat
    let framesPerSecond: Double
    let onVoice: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        VStack(spacing: 0) {
            JarvisRowButton(identifier: "chat.orb", isCompact: true, action: onVoice) {
                JarvisFilamentOrb(state: orbState,
                                  colors: JarvisFilamentOrbColors(tokens: design.palette.tokens(scheme)),
                                  maximumFramesPerSecond: framesPerSecond)
                    .frame(width: diameter, height: diameter)
                    .jarvisCarryOver(.orb)
            }
            .frame(width: diameter, height: diameter)
            .accessibilityLabel("Start voice")
            JarvisSynapseState(state: state, busy: busy)
                .frame(width: stateWidth, height: labelHeight)
        }
    }
}

/// What Jarvis is doing, under its orb: quiet at rest, and while busy a soft light runs across the words. Reduce Motion
/// and Motion off keep them still.
struct JarvisSynapseState: View {
    let state: String
    let busy: Bool
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase

    var body: some View {
        let period = theme.motion.duration(SynapseDesign.shimmer, reduceMotion: reduceMotion)
        let shimmers = busy && period != nil && !ProcessInfo.processInfo.isLowPowerModeEnabled
        TimelineView(.animation(minimumInterval: 1 / 30.0, paused: !shimmers || phase != .active)) { tick in
            Text(state)
                .font(JarvisFont.font(.caption))
                .lineLimit(1)
                .minimumScaleFactor(0.8)
                .foregroundStyle(shimmers ? AnyShapeStyle(light(at: tick.date, period: period ?? 1))
                    : AnyShapeStyle(busy ? design.palette.ink : design.palette.inkMuted))
        }
        // New words replace the old ones at once; a cross-fade would draw both on top of each other.
        .contentTransition(.identity)
        .transaction(value: state) { $0.animation = nil }
        .accessibilityIdentifier("chat.state")
        .accessibilityAddTraits(.updatesFrequently)
    }

    private func light(at date: Date, period: TimeInterval) -> LinearGradient {
        let centre = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period * 2 - 0.5
        let ink = design.palette.ink
        return LinearGradient(colors: [ink.opacity(0.45), ink, ink.opacity(0.45)],
                              startPoint: UnitPoint(x: centre - 0.5, y: 0.5), endPoint: UnitPoint(x: centre + 0.5, y: 0.5))
    }
}

/// The room Chat's floating header needs at the top of the transcript. It stays the same while Dan scrolls, so nothing
/// jumps; only a chat too short to scroll also reserves the stage, so its messages are never under it.
struct JarvisSynapseSpace: View {
    let rowHeight: CGFloat
    let reservesStage: Bool
    var compact = false
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var labelHeight: CGFloat = SynapseDesign.stateHeight

    var body: some View {
        let dock = SynapseDesign.dockOverhang(rowHeight: rowHeight, labelHeight: labelHeight)
        let stage = reservesStage
            ? SynapseDesign.liveHeight(compact: compact, typeSize: typeSize, labelHeight: labelHeight) : 0
        JarvisHeaderInfo {
            Color.clear.frame(height: rowHeight + max(dock, stage))
        }
    }
}

struct SynapseAction: Identifiable {
    let id: String
    let symbol: String
    let status: String
    let active: Bool
    let action: (() -> Void)?
}

/// A wire as one cubic, from a source to the orb, so it can move with both while the stage resizes.
private struct SynapseCurve {
    var start, control1, control2, end: CGPoint
    var reversed: SynapseCurve { SynapseCurve(start: end, control1: control2, control2: control1, end: start) }
    var path: Path {
        var path = Path()
        path.move(to: start)
        path.addCurve(to: end, control1: control1, control2: control2)
        return path
    }
}

private struct SynapseWire {
    var curve: SynapseCurve
    var opacity: Double = 1
    var active = false
    var used = false
    /// Nil marks an active tool whose direction is not in the owner feed.
    var reverse: Bool? = false
    var port = false
}

/// Every wire's points and visibility as one value SwiftUI can interpolate.
private struct SynapseVector: VectorArithmetic {
    var values: [Double] = []
    static var zero: SynapseVector { SynapseVector() }

    static func + (lhs: SynapseVector, rhs: SynapseVector) -> SynapseVector { combine(lhs, rhs, +) }
    static func - (lhs: SynapseVector, rhs: SynapseVector) -> SynapseVector { combine(lhs, rhs, -) }
    mutating func scale(by rhs: Double) { values = values.map { $0 * rhs } }
    var magnitudeSquared: Double { values.reduce(0) { $0 + $1 * $1 } }

    private static func combine(_ lhs: SynapseVector, _ rhs: SynapseVector,
                                _ operation: (Double, Double) -> Double) -> SynapseVector {
        SynapseVector(values: (0..<max(lhs.values.count, rhs.values.count)).map {
            operation($0 < lhs.values.count ? lhs.values[$0] : 0, $0 < rhs.values.count ? rhs.values[$0] : 0)
        })
    }
}

private extension Array where Element == SynapseWire {
    var geometry: SynapseVector {
        get {
            SynapseVector(values: flatMap { wire in
                let curve = wire.curve
                return [curve.start, curve.control1, curve.control2, curve.end]
                    .flatMap { [Double($0.x), Double($0.y)] } + [wire.opacity]
            })
        }
        set {
            let values = newValue.values
            guard values.count == count * 9 else { return }
            for index in indices {
                let at = index * 9
                func point(_ offset: Int) -> CGPoint { CGPoint(x: values[at + offset], y: values[at + offset + 1]) }
                self[index].curve = SynapseCurve(start: point(0), control1: point(2), control2: point(4), end: point(6))
                self[index].opacity = values[at + 8]
            }
        }
    }
}

private extension SynapseLayout {
    /// Curves run from each source to the orb, including a card reopened from history.
    func sourceWire(_ source: SynapseSource) -> SynapseCurve {
        let rect = node(source)
        if cards.contains(source) {
            return curve(to: CGPoint(x: rect.midX, y: rect.minY), below: true).reversed
        }
        if SynapseSource.top.contains(source) {
            let wire = topWire(source)
            return SynapseCurve(start: wire.start, control1: wire.bend, control2: wire.bend, end: wire.end)
        }
        let x = SynapseSource.left.contains(source) ? rect.maxX : rect.minX
        return curve(to: CGPoint(x: x, y: rect.minY + 10), below: false)
    }

    /// Below the orb the cubic runs from the orb to `point`; beside it, from `point` to the orb.
    func curve(to point: CGPoint, below: Bool) -> SynapseCurve {
        let origin = CGPoint(x: orb.midX, y: orb.midY)
        let angle = atan2(point.y - origin.y, point.x - origin.x)
        let delta = CGPoint(x: cos(angle), y: sin(angle))
        let edge = orb.width * 0.45
        if below {
            // The call's controls hang from the orb; a card's wire starts under Chat's status, never across it.
            let y = cards.isEmpty ? origin.y + edge : orb.maxY + labelHeight + 2
            let bend = min(40, max(12, (point.y - y) * 0.6))
            return SynapseCurve(start: CGPoint(x: origin.x, y: y), control1: CGPoint(x: origin.x, y: y + bend),
                                control2: CGPoint(x: point.x, y: point.y - bend), end: point)
        }
        let end = CGPoint(x: origin.x + edge * delta.x, y: origin.y + edge * delta.y)
        let bend = max(14, abs(end.x - point.x) * 0.6) * (point.x < origin.x ? 1 : -1)
        return SynapseCurve(start: point, control1: CGPoint(x: point.x + bend, y: point.y),
                            control2: CGPoint(x: end.x + delta.x * 18, y: end.y + delta.y * 18), end: end)
    }
}

struct JarvisSynapseStage: View {
    let turn: SynapseTurn
    let busy: Bool
    var inspecting = false
    var onClose: () -> Void = {}
    var call: VoiceScreenModel?
    var actions: [SynapseAction] = []
    var tall = false
    var paused = false
    /// Chat with the software keyboard up: every source and the run line in less than half the height.
    var compact = false
    /// False while Chat's header is docked: the names, cards and wires fold in behind the orb.
    var fanned = true
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var lineHeight: CGFloat = 15
    @ScaledMetric(relativeTo: .caption) private var labelHeight: CGFloat = SynapseDesign.stateHeight
    @State private var width: CGFloat = 393

    /// The keyboard keeps the same eleven sources. Only an inspected turn reorganizes them into cards.
    private var cards: [SynapseSource] { call == nil && inspecting && !compact ? turn.sources : [] }
    private var listsEveryName: Bool { call == nil && !inspecting }
    private var lines: Int { max(1, min(3, cards.map { turn.uses($0).details.count }.max() ?? 1)) }
    private func layout(width: CGFloat) -> SynapseLayout {
        SynapseLayout(width: width, call: call != nil, tall: tall, compact: compact,
                      cards: cards, labelHeight: labelHeight, lineHeight: lineHeight, lines: lines)
    }

    var body: some View {
        // Each layout is its own view type (#2454): inside one type they made it too large to build on the phone.
        Group {
            if SynapseDesign.usesList(typeSize) || layout(width: width).needsScrolling {
                accessibleStage.jarvisTypeBoundary()
            } else {
                stage.jarvisTypeBoundary()
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .jarvisAnimation(resize, value: cards)
        .jarvisAnimation(resize, value: lines)
        .jarvisAnimation(resize, value: tall)
        .jarvisAnimation(resize, value: compact)
    }

    private var resize: Animation { inspecting ? SynapseDesign.reveal : SynapseDesign.motion }

    private var stage: some View {
        GeometryReader { proxy in
            let layout = self.layout(width: proxy.size.width)
            ZStack(alignment: .topLeading) {
                wires(layout).allowsHitTesting(false)
                orb(diameter: layout.orb.width)
                    .position(x: layout.orb.midX, y: layout.orb.midY)
                ForEach(SynapseSource.allCases, id: \.self) { source in
                    let rect = layout.node(source)
                    let away = !fanned || (!cards.isEmpty && !cards.contains(source))
                    JarvisSynapseNode(source: source, turn: turn, side: cards.isEmpty, limit: detailLines(for: source),
                                      lineHeight: lineHeight, chat: call == nil)
                        .frame(width: rect.width, height: rect.height, alignment: .top)
                        .clipped()
                        .position(x: fanned ? rect.midX : proxy.size.width / 2, y: rect.midY)
                        .opacity(away ? 0 : 1)
                        .accessibilityHidden(away)
                }
                ForEach(Array(actions.enumerated()), id: \.element.id) { index, item in
                    let rect = layout.action(index)
                    JarvisSynapseActionTile(item: item).frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                }
                runLine.jarvisTypeBoundary()
                    .frame(width: max(1, proxy.size.width - 24), height: SynapseDesign.runHeight)
                    .position(x: proxy.size.width / 2, y: SynapseDesign.runHeight / 2)
                    .opacity(fanned ? 1 : 0)
            }
            .frame(width: proxy.size.width, height: layout.height)
        }
        .frame(height: layout(width: width).height)
        .clipped()
    }

    private func detailLines(for source: SynapseSource) -> Int {
        if !cards.isEmpty { return lines }
        guard call != nil, !SynapseSource.top.contains(source) else { return 0 }
        return lineHeight > 15 ? 1 : 2
    }

    private var accessibleStage: some View {
        VStack(spacing: 0) {
            if call == nil {
                // Chat's orb is drawn by the header, over this space. Only the list and Close take touches.
                runLine.frame(height: SynapseDesign.listRunHeight(labelHeight)).allowsHitTesting(inspecting)
                Color.clear.frame(height: SynapseDesign.compactOrb + labelHeight).allowsHitTesting(false)
            }
            ScrollView {
                VStack(spacing: theme.spacing.small) {
                    if call != nil {
                        runLine
                        orb(diameter: SynapseDesign.preview)
                    }
                    ForEach(listsEveryName || turn.sources.isEmpty ? SynapseSource.allCases : turn.sources,
                            id: \.self) { source in
                        JarvisSynapseNode(source: source, turn: turn, side: false,
                                          limit: listsEveryName ? 0 : nil, lineHeight: lineHeight)
                    }
                    ForEach(actions) { JarvisSynapseActionTile(item: $0) }
                }
                .padding(.horizontal, theme.spacing.large)
            }
        }
        .frame(height: call != nil ? SynapseDesign.callHeight : SynapseDesign.listHeight(compact: compact, labelHeight: labelHeight))
        .opacity(fanned ? 1 : 0)
    }

    /// Text replaces text at once: a cross-fade inside the stage's animation drew old and new words on each other.
    private var runLine: some View {
        Group {
            if inspecting {
                JarvisRowButton(identifier: "synapse.close", isCompact: true, action: onClose) {
                    JarvisSynapseSummary(turn: turn, closing: true).frame(maxWidth: .infinity)
                }.accessibilityLabel("Close steps")
            } else if busy && !turn.steps.isEmpty {
                TimelineView(.periodic(from: .now, by: 0.1)) { context in
                    runSummary(at: context.date)
                        .font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
                        .foregroundStyle(design.palette.ink)
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                }
            }
        }
        .contentTransition(.identity)
        .transaction { $0.animation = nil }
    }

    /// One string for the step count, time and current action, so no part can be left behind another.
    private func runSummary(at date: Date) -> Text {
        var line = turn.countLabel
        if let started = turn.started { line += " · \(seconds(date.timeIntervalSince(started)))" }
        guard let current = turn.current else { return Text(line) }
        return Text(line) + Text(" · \(current.action)").foregroundStyle(design.palette.inkMuted)
    }

    /// Only the call draws its orb here; Chat's header draws Chat's.
    @ViewBuilder private func orb(diameter: CGFloat) -> some View {
        if let call {
            VoiceOrbView(model: call, diameter: diameter, isPaused: paused || theme.motion.scale == 0)
                .accessibilityLabel("Jarvis")
                .jarvisCarryOver(.orb)
        }
    }

    private func wires(_ layout: SynapseLayout) -> some View {
        let duration = theme.motion.duration(SynapseDesign.flow, reduceMotion: reduceMotion)
        let animate = duration != nil && phase == .active && !paused && !ProcessInfo.processInfo.isLowPowerModeEnabled &&
            (turn.steps.contains { $0.status == .running && $0.writing != nil && $0.source != nil } ||
             actions.contains(where: \.active))
        let centre = CGPoint(x: layout.orb.midX, y: layout.orb.midY)
        let folded = SynapseCurve(start: centre, control1: centre, control2: centre, end: centre)
        let sources = SynapseSource.allCases.map { source -> SynapseWire in
            let use = turn.uses(source)
            return SynapseWire(curve: fanned ? layout.sourceWire(source) : folded,
                               opacity: fanned && (cards.isEmpty || cards.contains(source)) ? 1 : 0,
                               active: use.current != nil, used: !use.steps.isEmpty,
                               reverse: use.current?.writing, port: true)
        }
        let reach = actions.enumerated().map { index, item -> SynapseWire in
            let rect = layout.action(index)
            return SynapseWire(curve: layout.curve(to: CGPoint(x: rect.midX, y: rect.minY), below: true),
                               active: item.active, reverse: item.id != "PC")
        }
        return SynapseWires(wires: sources + reach, animate: animate, duration: duration ?? 1)
    }
}

/// The wires as one animatable view, so they move with their sources while the stage resizes; a Canvas on its own
/// draws them at the new places at once.
private struct SynapseWires: View, Animatable {
    var wires: [SynapseWire]
    let animate: Bool
    let duration: TimeInterval
    @Environment(\.jarvisDesign) private var design

    nonisolated var animatableData: SynapseVector {
        get { wires.geometry }
        set { wires.geometry = newValue }
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30.0, paused: !animate)) { tick in
            let time = animate ? tick.date.timeIntervalSinceReferenceDate / duration : 0
            Canvas { context, _ in
                for wire in wires where wire.opacity > 0 {
                    var layer = context
                    layer.opacity = wire.opacity
                    draw(wire, in: &layer, time: time)
                }
            }
        }
    }

    private func draw(_ wire: SynapseWire, in context: inout GraphicsContext, time: TimeInterval) {
        let palette = design.palette
        let path = wire.curve.path
        let color = wire.active ? palette.accent : (wire.used ? palette.lineStrong : palette.line)
        context.stroke(path, with: .color(color.opacity(wire.active ? 0.55 : 1)), lineWidth: 1)
        if wire.active, let reverse = wire.reverse {
            let offset = CGFloat(time.truncatingRemainder(dividingBy: 1)) * (reverse ? 14.5 : -14.5)
            context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 2.6, lineCap: .round,
                                                                        dash: [1.5, 13], dashPhase: offset))
        } else if wire.active {
            // Grocery operations can be reads or edits. A steady highlight promises neither.
            context.stroke(path, with: .color(color), lineWidth: 2)
        }
        if wire.port {
            let d = SynapseDesign.port
            let port = wire.curve.start
            let dot = Path(ellipseIn: CGRect(x: port.x - d / 2, y: port.y - d / 2, width: d, height: d))
            context.fill(dot, with: .color(wire.used ? (wire.active ? palette.accent : palette.inkFaint) : palette.page))
            context.stroke(dot, with: .color(color), lineWidth: 1)
        }
    }
}

/// One source beside the orb, or one row of the large-text list. A named view, so its layout is not part of the
/// stage's view type (#2454).
struct JarvisSynapseNode: View {
    let source: SynapseSource
    let turn: SynapseTurn
    let side: Bool
    let limit: Int?
    let lineHeight: CGFloat
    /// Chat marks the active source beside the orb as it marks an active card.
    var chat = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let use = turn.uses(source)
        let isRight = side && SynapseSource.right.contains(source)
        let isTop = side && SynapseSource.top.contains(source)
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        let info = use.details
        let marked = !side || ((chat || isTop) && use.current != nil)
        return VStack(alignment: isRight ? .trailing : .leading, spacing: 0) {
            HStack(spacing: theme.spacing.compact) {
                if isRight || isTop { Spacer(minLength: 0) }
                if !isRight { icon(running: use.current != nil) }
                Text(source.rawValue).font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
                    .minimumScaleFactor(0.85)
                    .layoutPriority(1)
                if isRight { icon(running: use.current != nil) }
                if !isRight { Spacer(minLength: 0) }
                if !side, let duration = use.duration {
                    ViewThatFits(in: .horizontal) {
                        Text(seconds(duration)).font(JarvisFont.font(size: SynapseDesign.line)).monospacedDigit()
                            .foregroundStyle(palette.inkFaint)
                            .fixedSize()
                        EmptyView()
                    }
                }
            }
            .frame(minHeight: lineHeight + 5)
            .foregroundStyle(use.steps.isEmpty ? palette.inkMuted : palette.ink)
            ForEach(Array(info.prefix(limit ?? info.count).enumerated()), id: \.offset) { _, line in
                Text(verbatim: line)
                    .font(JarvisFont.font(size: SynapseDesign.line))
                    .foregroundStyle(use.notes.contains(line) ? palette.caution : palette.inkMuted)
                    .contentTransition(.identity)
                    .transition(.identity)
            }
        }
        .lineLimit(limit == nil ? nil : 1)
        .padding(.horizontal, side ? theme.spacing.compact : theme.spacing.small)
        .padding(.vertical, side ? 0 : theme.spacing.compact)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: isRight ? .topTrailing : .topLeading)
        .background {
            if marked {
                JarvisPanelBackground(shape: shape, showsGlow: false)
                    .overlay { shape.strokeBorder(use.current == nil ? palette.line : palette.accent, lineWidth: 1) }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(([source.rawValue] + info).joined(separator: ", "))
        .accessibilityValue(use.current == nil ? "" : "Active")
    }

    private func icon(running: Bool) -> some View {
        JarvisIcon(systemName: source.symbol)
            .font(JarvisFont.font(.bodySmall))
            .foregroundStyle(running ? design.palette.accentInk : (turn.sources.contains(source) ? design.palette.ink : design.palette.inkMuted))
    }
}

/// One reach control under the orb, or one button of the large-text list.
struct JarvisSynapseActionTile: View {
    let item: SynapseAction
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        return JarvisRowButton(identifier: "voice.reach.\(item.id)", action: { item.action?() }) {
            HStack(spacing: theme.spacing.compact) {
                JarvisIcon(systemName: item.symbol)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: theme.spacing.compact) {
                        Text(item.id)
                        Text(item.status).foregroundStyle(design.palette.inkMuted)
                    }.fixedSize()
                    VStack(spacing: 0) {
                        Text(item.id)
                        Text(item.status).foregroundStyle(design.palette.inkMuted)
                    }
                }
            }
            .font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
            .foregroundStyle(item.active ? design.palette.accentInk : design.palette.ink)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { JarvisPanelBackground(shape: shape, showsGlow: false) }
            .overlay { shape.strokeBorder(item.active ? design.palette.accent : design.palette.line, lineWidth: 1) }
        }
        .disabled(item.action == nil)
        .accessibilityLabel("\(item.id), \(item.status)")
    }
}
