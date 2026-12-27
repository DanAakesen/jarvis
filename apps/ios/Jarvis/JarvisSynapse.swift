import JarvisCore
import SwiftUI

/// The reference measures in points at the default text size. Narrow screens shrink the orb first.
enum SynapseDesign {
    static let motion = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.55)
    /// A saved turn's sources opening from its summary: the same curve, a little slower.
    static let reveal = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.75)
    static let flow = 0.7
    static let inset: CGFloat = 12
    static let gap: CGFloat = 8
    static let port: CGFloat = 7
    static let title: CGFloat = 12
    static let line: CGFloat = 11
    static let cameraGap: CGFloat = 12
    static let preview: CGFloat = 156
    static let largePreview: CGFloat = 246
    static let callHeight: CGFloat = 324
    static let tallCallHeight: CGFloat = 622
    /// Chat at rest: the run line, then four source names a side around the orb (#2858).
    static let chatHeight: CGFloat = 176
    static let chatOrb: CGFloat = 120
    /// Above the software keyboard: the same layout around a smaller orb.
    static let compactHeight: CGFloat = 126
    static let compactOrb: CGFloat = 80
    /// The large-text list of sources in Chat.
    static let accessibleChatHeight: CGFloat = 262
    /// A source name beside the orb in Chat, wide enough for Calendar and Memory.
    static let chatSideWidth: CGFloat = 100
    static let headerFade: CGFloat = 48
    /// How far the header's fade runs past the stage: less than the transcript's top padding and spacing, so
    /// messages at rest stay clear.
    static let headerOverhang: CGFloat = 24
    static let collapsedScale: CGFloat = 0.3
    static let runHeight: CGFloat = 24
    static let maximumChatHeight: CGFloat = 328
    static let tallActions: CGFloat = 56
    static let actionHeight: CGFloat = 44
    static let cameraCaptionHeight: CGFloat = 72
    static let captionHeight: CGFloat = 132
}

private extension SynapseSource {
    var symbol: String {
        switch self {
        case .calendar: "calendar"
        case .mail: "envelope"
        case .notes: "square.and.pencil"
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
    static func liveHeight(compact: Bool, typeSize: DynamicTypeSize) -> CGFloat {
        compact ? compactHeight : (usesList(typeSize) ? accessibleChatHeight : chatHeight)
    }
}

struct JarvisSynapseSummary: View {
    let turn: SynapseTurn
    var expanded = false
    var closing = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(spacing: theme.spacing.compact) {
            ForEach(turn.sources, id: \.self) { source in
                JarvisIcon(systemName: source.symbol).accessibilityLabel(source.rawValue)
            }
            Text(turn.countLabel)
            if let duration = turn.duration { Text("· \(seconds(duration))") }
            if !turn.notes.isEmpty && !closing {
                Text(turn.notes.joined(separator: " · ")).foregroundStyle(design.palette.caution)
            }
            if !turn.sources.isEmpty {
                JarvisIcon(systemName: closing ? "xmark" : (expanded ? "chevron.up" : "chevron.down"))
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

struct JarvisSynapseHeader: View {
    let title: String
    let language: JarvisAppLanguage
    let state: String
    let active: Bool
    let turn: SynapseTurn
    let inspecting: Bool
    let showStage: Bool
    var compact = false
    /// Earlier messages are being read: the stage shrinks out of the way but keeps its place, so nothing moves.
    var reading = false
    /// Reading the very first messages, where that place would otherwise stay empty.
    var atTop = false
    let onClose: () -> Void
    let onVoice: () -> Void
    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var rowHeight: CGFloat = 0
    @State private var stageHeight: CGFloat = 0
    @State private var heldHeight: CGFloat?

    private var collapsed: Bool { reading && !atTop && !inspecting }
    private var resize: Animation { inspecting ? SynapseDesign.reveal : SynapseDesign.motion }
    /// The live stage at the keyboard's size now, worked out rather than measured so it is never unknown.
    private var liveHeight: CGFloat { SynapseDesign.liveHeight(compact: compact, typeSize: typeSize) }
    /// The place the stage takes. Reading keeps what a live stage took when it began, and a saved turn's cards lie
    /// over the transcript, so neither they nor the keyboard move it.
    private var place: CGFloat { reading ? heldHeight ?? liveHeight : liveHeight }
    /// A live stage never outgrows its place over the first messages: a keyboard put away while reading leaves it
    /// compact until the latest is back.
    private var shownCompact: Bool { compact || (!inspecting && place < liveHeight) }
    /// Where the backdrop's fade begins: just above the stage's end, or under the title while it is shrunk away.
    private var groundSolid: CGFloat {
        guard showStage && !collapsed else { return rowHeight }
        return rowHeight + stageHeight + SynapseDesign.headerOverhang - SynapseDesign.headerFade
    }

    var body: some View {
        VStack(spacing: 0) {
            JarvisChatHeader(title: title, language: language, state: state, active: active, centersStatus: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { rowHeight = $0 }
            if slot != .bottom && showStage {
                JarvisSynapseStage(turn: turn, busy: active && !inspecting, inspecting: inspecting,
                                   onClose: onClose, onVoice: onVoice, paused: collapsed, compact: shownCompact)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { stageHeight = $0 }
                    .frame(height: place, alignment: .top)
                    .opacity(collapsed ? 0 : 1)
                    .scaleEffect(collapsed ? SynapseDesign.collapsedScale : 1, anchor: .topLeading)
                    .allowsHitTesting(!collapsed)
                    .accessibilityHidden(collapsed)
                    .transition(.opacity.combined(with: .scale(scale: SynapseDesign.collapsedScale, anchor: .topLeading)))
            }
        }
        .background(alignment: .top) {
            if slot != .bottom {
                JarvisTopBackdrop(height: groundSolid, fade: SynapseDesign.headerFade)
            }
        }
        .onChange(of: reading) { _, reading in heldHeight = reading ? liveHeight : nil }
        .jarvisAnimation(resize, value: showStage)
        .jarvisAnimation(resize, value: compact)
        .jarvisAnimation(resize, value: place)
        .jarvisAnimation(resize, value: collapsed)
        .jarvisAnimation(resize, value: stageHeight)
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
    var reverse = false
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

private struct SynapseLayout {
    let width: CGFloat
    let height: CGFloat
    let call: Bool
    let tall: Bool
    let cards: [SynapseSource]
    let lineHeight: CGFloat
    let lines: Int
    var compact = false
    var sideWidth: CGFloat { call ? 92 : SynapseDesign.chatSideWidth }
    var scale: CGFloat { max(1, lineHeight / 15) }
    var cardHeight: CGFloat { 14 + (20 + CGFloat(lines) * 15) * scale }
    var columns: Int { cards.count == 4 || width < 360 ? min(2, cards.count) : min(3, cards.count) }
    var cardWidth: CGFloat {
        if cards.count == 1 { return min(width - 24, 228) }
        return max(1, (width - 24 - CGFloat(columns - 1) * 8) / CGFloat(max(1, columns)))
    }
    var orb: CGRect {
        let focused = !cards.isEmpty
        let diameter: CGFloat = compact ? SynapseDesign.compactOrb
            : (focused ? 112 : (tall ? 236 : (call ? 184 : SynapseDesign.chatOrb)))
        let limit = focused || tall ? width - 32 : width - 24 - 2 * sideWidth
        let size = max(60, min(diameter, limit))
        let center: CGFloat = compact ? 75 : (focused ? 82 : (tall ? 262 : (call ? 130 : 100)))
        return CGRect(x: (width - size) / 2, y: center - size / 2, width: size, height: size)
    }
    var actionsHeight: CGFloat { tall ? SynapseDesign.tallActions : SynapseDesign.actionHeight }

    func action(_ i: Int) -> CGRect {
        let w = max(1, (width - 40) / 3)
        return CGRect(x: 12 + CGFloat(i) * (w + 8), y: height - actionsHeight, width: w, height: actionsHeight)
    }

    func node(_ i: Int) -> CGRect {
        let left = i < 4
        let levels: [CGFloat] = compact ? [28, 52, 76, 100]
            : (tall ? [26, 100, 408, 482] : (call ? [10, 70, 140, 198] : [34, 70, 106, 142]))
        let y = levels[i % 4]
        if let n = cards.firstIndex(of: SynapseSource.allCases[i]) {
            let x = cards.count == 1 ? (width - cardWidth) / 2 : 12 + CGFloat(n % columns) * (cardWidth + 8)
            return CGRect(x: x, y: 158 + CGFloat(n / columns) * (cardHeight + 8), width: cardWidth, height: cardHeight)
        }
        let x: CGFloat = cards.isEmpty ? (left ? 12 : width - 12 - sideWidth) : (left ? -120 : width + 28)
        return CGRect(x: x, y: y, width: sideWidth, height: compact ? 22 : (call ? 56 : 24))
    }

    /// A source's wire runs from its node to the orb in both arrangements, so it can travel between them.
    func sourceWire(_ i: Int) -> SynapseCurve {
        let node = node(i)
        if cards.contains(SynapseSource.allCases[i]) {
            return curve(to: CGPoint(x: node.midX, y: node.minY), below: true).reversed
        }
        return curve(to: CGPoint(x: i < 4 ? node.maxX : node.minX, y: node.minY + 10), below: false)
    }

    /// Below the orb the cubic runs from the orb to `point`; beside it, from `point` to the orb.
    func curve(to point: CGPoint, below: Bool) -> SynapseCurve {
        let origin = CGPoint(x: orb.midX, y: orb.midY)
        let angle = atan2(point.y - origin.y, point.x - origin.x)
        let delta = CGPoint(x: cos(angle), y: sin(angle))
        let edge = orb.width * 0.45
        if below {
            let y = origin.y + edge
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
    var onVoice: () -> Void = {}
    var call: VoiceScreenModel?
    var actions: [SynapseAction] = []
    var tall = false
    var paused = false
    /// Chat with the software keyboard up: the orb, every source and the run line in less than half the height.
    var compact = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @ScaledMetric(relativeTo: .caption) private var lineHeight: CGFloat = 15
    @State private var width: CGFloat = 393

    /// Cards with item names belong to inspecting a saved turn. Live, the eight sources keep their places at either
    /// size, so the keyboard only changes how big the stage is.
    private var cards: [SynapseSource] { call == nil && inspecting && !compact ? turn.sources : [] }
    private var listsEveryName: Bool { call == nil && !inspecting }
    private var lines: Int { max(1, min(3, cards.map { turn.uses($0).details.count }.max() ?? 1)) }
    private var height: CGFloat {
        if call != nil { return tall ? SynapseDesign.tallCallHeight : SynapseDesign.callHeight }
        if compact { return SynapseDesign.compactHeight }
        if cards.isEmpty { return SynapseDesign.chatHeight }
        let cols = cards.count == 4 || width < 360 ? min(2, cards.count) : min(3, cards.count)
        let rows = (cards.count + cols - 1) / cols
        return 158 + CGFloat(rows) * (22 + (20 + CGFloat(lines) * 15) * max(1, lineHeight / 15))
    }

    var body: some View {
        // Each layout is its own view type (#2454): inside one type they made it too large to build on the phone.
        Group {
            if SynapseDesign.usesList(typeSize) {
                accessibleStage.jarvisTypeBoundary()
            } else if call == nil {
                // One scroll view at every height, so opening cards never rebuilds the orb and the sources.
                ScrollView { stage.jarvisTypeBoundary() }
                    .frame(height: min(height, SynapseDesign.maximumChatHeight))
                    .scrollDisabled(height <= SynapseDesign.maximumChatHeight)
                    .scrollEdgeEffectHidden(true, for: .all)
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
            let layout = SynapseLayout(width: proxy.size.width, height: height, call: call != nil, tall: tall,
                                        cards: cards, lineHeight: lineHeight, lines: lines, compact: compact)
            ZStack(alignment: .topLeading) {
                wires(layout).allowsHitTesting(false)
                orb(diameter: layout.orb.width)
                    .position(x: layout.orb.midX, y: layout.orb.midY)
                ForEach(Array(SynapseSource.allCases.enumerated()), id: \.element) { index, source in
                    let rect = layout.node(index)
                    let away = !cards.isEmpty && !cards.contains(source)
                    JarvisSynapseNode(source: source, turn: turn, side: cards.isEmpty, right: index >= 4,
                                      limit: call != nil ? 2 : (cards.isEmpty ? 0 : lines), lineHeight: lineHeight,
                                      chat: call == nil)
                        .frame(width: rect.width, height: rect.height, alignment: .top)
                        // Chat draws nothing outside a name or a card, also while it grows or shrinks.
                        .clipShape(Rectangle().inset(by: call == nil ? 0 : -rect.height))
                        .position(x: rect.midX, y: rect.midY)
                        .opacity(away ? 0 : 1)
                        .accessibilityHidden(away)
                }
                ForEach(Array(actions.enumerated()), id: \.element.id) { index, item in
                    let rect = layout.action(index)
                    JarvisSynapseActionTile(item: item).frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                }
                runLine.jarvisTypeBoundary()
                    .frame(width: max(1, proxy.size.width - (call == nil ? 24 : 208)), height: SynapseDesign.runHeight)
                    .position(x: proxy.size.width / 2, y: SynapseDesign.runHeight / 2)
            }
            .frame(width: proxy.size.width, height: height)
        }
        .frame(height: height)
        .clipped()
    }

    private var accessibleStage: some View {
        ScrollView {
            VStack(spacing: theme.spacing.small) {
                runLine
                orb(diameter: call != nil ? SynapseDesign.preview
                    : (compact ? SynapseDesign.compactOrb : SynapseDesign.chatOrb))
                ForEach(listsEveryName || turn.sources.isEmpty ? SynapseSource.allCases : turn.sources, id: \.self) { source in
                    JarvisSynapseNode(source: source, turn: turn, side: false, right: false,
                                      limit: listsEveryName ? 0 : nil, lineHeight: lineHeight)
                }
                ForEach(actions) { JarvisSynapseActionTile(item: $0) }
            }
            .padding(.horizontal, theme.spacing.large)
        }
        .frame(height: call != nil ? SynapseDesign.callHeight
               : (compact ? SynapseDesign.compactHeight : SynapseDesign.accessibleChatHeight))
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

    @ViewBuilder private func orb(diameter: CGFloat) -> some View {
        if let call {
            VoiceOrbView(model: call, diameter: diameter, isPaused: paused || theme.motion.scale == 0)
                .accessibilityLabel("Jarvis")
                .jarvisCarryOver(.orb)
        } else {
            JarvisRowButton(identifier: "chat.orb", isCompact: true, action: onVoice) {
                JarvisFilamentOrb(state: busy ? (turn.current == nil ? .thinking : .acting) : .idle,
                                  colors: JarvisFilamentOrbColors(tokens: design.palette.tokens(scheme)),
                                  isPaused: paused, maximumFramesPerSecond: compact ? 30 : 60)
                    .frame(width: diameter, height: diameter)
                    .jarvisCarryOver(.orb)
            }
            .frame(width: diameter, height: diameter)
            .accessibilityLabel("Start voice")
        }
    }

    private func wires(_ layout: SynapseLayout) -> some View {
        let duration = theme.motion.duration(SynapseDesign.flow, reduceMotion: reduceMotion)
        let animate = duration != nil && phase == .active && !paused && !ProcessInfo.processInfo.isLowPowerModeEnabled &&
            (turn.current != nil || actions.contains(where: \.active))
        let sources = SynapseSource.allCases.enumerated().map { index, source -> SynapseWire in
            let use = turn.uses(source)
            return SynapseWire(curve: layout.sourceWire(index),
                               opacity: cards.isEmpty || cards.contains(source) ? 1 : 0,
                               active: use.current != nil, used: !use.steps.isEmpty,
                               reverse: use.current?.writing == true, port: true)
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
        if wire.active {
            let offset = CGFloat(time.truncatingRemainder(dividingBy: 1)) * (wire.reverse ? 14.5 : -14.5)
            context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 2.6, lineCap: .round,
                                                                        dash: [1.5, 13], dashPhase: offset))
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
    let right: Bool
    let limit: Int?
    let lineHeight: CGFloat
    /// Chat marks the active source beside the orb as it marks an active card.
    var chat = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let use = turn.uses(source)
        let isRight = side && right
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        let info = use.details
        let marked = !side || (chat && use.current != nil)
        return VStack(alignment: isRight ? .trailing : .leading, spacing: 0) {
            HStack(spacing: theme.spacing.compact) {
                if isRight { Spacer(minLength: 0) }
                if !isRight { icon(running: use.current != nil) }
                Text(source.rawValue).font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
                    .minimumScaleFactor(chat ? 0.85 : 1)
                if isRight { icon(running: use.current != nil) }
                if !isRight { Spacer(minLength: 0) }
                if !side, let duration = use.duration {
                    Text(seconds(duration)).font(JarvisFont.font(size: SynapseDesign.line)).monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                }
            }
            .frame(minHeight: lineHeight + 5)
            .foregroundStyle(use.steps.isEmpty ? palette.inkFaint : palette.ink)
            ForEach(Array(info.prefix(limit ?? info.count).enumerated()), id: \.offset) { _, line in
                Text(verbatim: line)
                    .font(JarvisFont.font(size: SynapseDesign.line))
                    .foregroundStyle(use.notes.contains(line) ? palette.caution : palette.inkMuted)
                    .lineLimit(limit == nil ? nil : 1)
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
    }

    private func icon(running: Bool) -> some View {
        JarvisIcon(systemName: source.symbol)
            .font(JarvisFont.font(.bodySmall))
            .foregroundStyle(running ? design.palette.accentInk : (turn.sources.contains(source) ? design.palette.ink : design.palette.inkFaint))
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
