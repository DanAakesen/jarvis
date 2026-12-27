import JarvisCore
import SwiftUI

/// The reference measures in points at the default text size. Narrow screens shrink the orb first.
enum SynapseDesign {
    static let motion = Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.55)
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
    static let chatHeight: CGFloat = 262
    /// Above the software keyboard: the run line, then four source names a side around a smaller orb (#2858).
    static let compactHeight: CGFloat = 126
    static let compactOrb: CGFloat = 80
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
    let onClose: () -> Void
    let onVoice: () -> Void
    @Environment(\.jarvisHeaderSlot) private var slot

    var body: some View {
        VStack(spacing: 0) {
            JarvisChatHeader(title: title, language: language, state: state, active: active)
            if slot != .bottom && showStage {
                JarvisSynapseStage(turn: turn, busy: active && !inspecting, inspecting: inspecting,
                                   onClose: onClose, onVoice: onVoice, compact: compact)
                    .transition(.opacity.combined(with: .scale(scale: 0.3, anchor: .topLeading)))
            }
        }
        .background { if slot != .bottom { JarvisSynapseHeaderGround() } }
        .jarvisAnimation(SynapseDesign.motion, value: showStage)
        .jarvisAnimation(SynapseDesign.motion, value: compact)
    }
}

/// The page itself behind Chat's floating header, so the transcript never shows through the title or the sources.
private struct JarvisSynapseHeaderGround: View {
    var body: some View {
        GeometryReader { proxy in
            JarvisBackdropLayer(isMoving: true, windowOrigin: proxy.frame(in: .global).origin)
        }
        .ignoresSafeArea(edges: .top)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

struct SynapseAction: Identifiable {
    let id: String
    let symbol: String
    let status: String
    let active: Bool
    let action: (() -> Void)?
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
    var scale: CGFloat { max(1, lineHeight / 15) }
    var cardHeight: CGFloat { 14 + (20 + CGFloat(lines) * 15) * scale }
    var columns: Int { cards.count == 4 || width < 360 ? min(2, cards.count) : min(3, cards.count) }
    var cardWidth: CGFloat {
        if cards.count == 1 { return min(width - 24, 228) }
        return max(1, (width - 24 - CGFloat(columns - 1) * 8) / CGFloat(max(1, columns)))
    }
    var orb: CGRect {
        let focused = !cards.isEmpty
        let diameter: CGFloat = compact ? SynapseDesign.compactOrb : (focused ? 112 : (tall ? 236 : (call ? 184 : 160)))
        let limit = focused || tall ? width - 32 : width - 208
        let size = max(60, min(diameter, limit))
        let center: CGFloat = compact ? 75 : (focused ? 82 : (tall ? 262 : (call ? 130 : 126)))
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
            : (tall ? [26, 100, 408, 482] : (call ? [10, 70, 140, 198] : [12, 72, 160, 220]))
        let y = levels[i % 4]
        if let n = cards.firstIndex(of: SynapseSource.allCases[i]) {
            let x = cards.count == 1 ? (width - cardWidth) / 2 : 12 + CGFloat(n % columns) * (cardWidth + 8)
            return CGRect(x: x, y: 158 + CGFloat(n / columns) * (cardHeight + 8), width: cardWidth, height: cardHeight)
        }
        let x: CGFloat = cards.isEmpty ? (left ? 12 : width - 104) : (left ? -120 : width + 28)
        return CGRect(x: x, y: y, width: 92, height: compact ? 22 : (call ? 56 : 32))
    }

    func path(to point: CGPoint, below: Bool) -> Path {
        let origin = CGPoint(x: orb.midX, y: orb.midY)
        let angle = atan2(point.y - origin.y, point.x - origin.x)
        let delta = CGPoint(x: cos(angle), y: sin(angle))
        let edge = orb.width * 0.45
        var path = Path()
        if below {
            let y = origin.y + edge
            let bend = min(40, max(12, (point.y - y) * 0.6))
            path.move(to: CGPoint(x: origin.x, y: y))
            path.addCurve(to: point, control1: CGPoint(x: origin.x, y: y + bend),
                          control2: CGPoint(x: point.x, y: point.y - bend))
        } else {
            let end = CGPoint(x: origin.x + edge * delta.x, y: origin.y + edge * delta.y)
            let bend = max(14, abs(end.x - point.x) * 0.6) * (point.x < origin.x ? 1 : -1)
            path.move(to: point)
            path.addCurve(to: end, control1: CGPoint(x: point.x + bend, y: point.y),
                          control2: CGPoint(x: end.x + delta.x * 18, y: end.y + delta.y * 18))
        }
        return path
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

    private var cards: [SynapseSource] { call == nil && !compact ? turn.sources : [] }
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
            if typeSize.isAccessibilitySize || typeSize >= .xxLarge {
                accessibleStage.jarvisTypeBoundary()
            } else if call == nil && height > SynapseDesign.maximumChatHeight {
                ScrollView { stage.jarvisTypeBoundary() }.frame(height: SynapseDesign.maximumChatHeight)
            } else {
                stage.jarvisTypeBoundary()
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .jarvisAnimation(SynapseDesign.motion, value: cards)
        .jarvisAnimation(SynapseDesign.motion, value: lines)
        .jarvisAnimation(SynapseDesign.motion, value: tall)
        .jarvisAnimation(SynapseDesign.motion, value: compact)
    }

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
                                      limit: compact ? 0 : (cards.isEmpty ? 2 : lines), lineHeight: lineHeight)
                        .frame(width: rect.width, height: rect.height, alignment: .top)
                        .position(x: rect.midX, y: rect.midY)
                        .opacity(away ? 0 : 1)
                        .accessibilityHidden(away)
                }
                ForEach(Array(actions.enumerated()), id: \.element.id) { index, item in
                    let rect = layout.action(index)
                    JarvisSynapseActionTile(item: item).frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                }
                runLine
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
                orb(diameter: compact ? SynapseDesign.compactOrb : SynapseDesign.preview)
                ForEach(turn.sources.isEmpty ? SynapseSource.allCases : turn.sources, id: \.self) { source in
                    JarvisSynapseNode(source: source, turn: turn, side: false, right: false, limit: nil,
                                      lineHeight: lineHeight)
                }
                ForEach(actions) { JarvisSynapseActionTile(item: $0) }
            }
            .padding(.horizontal, theme.spacing.large)
        }
        .frame(height: call != nil ? SynapseDesign.callHeight
               : (compact ? SynapseDesign.compactHeight : SynapseDesign.chatHeight))
    }

    @ViewBuilder private var runLine: some View {
        if inspecting {
            JarvisRowButton(identifier: "synapse.close", isCompact: true, action: onClose) {
                JarvisSynapseSummary(turn: turn, closing: true).frame(maxWidth: .infinity)
            }.accessibilityLabel("Close steps")
        } else if busy && !turn.steps.isEmpty {
            TimelineView(.periodic(from: .now, by: 0.1)) { context in
                HStack(spacing: theme.spacing.compact) {
                    Text(turn.countLabel)
                    if let started = turn.started { Text("· \(seconds(context.date.timeIntervalSince(started)))") }
                    if let current = turn.current {
                        Text("· \(current.action)").foregroundStyle(design.palette.inkMuted)
                    }
                }
                .font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
                .foregroundStyle(design.palette.ink)
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.85)
                .accessibilityElement(children: .combine)
            }
        }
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
        return TimelineView(.animation(minimumInterval: 1 / 30.0, paused: !animate)) { tick in
            let time = animate ? tick.date.timeIntervalSinceReferenceDate / (duration ?? 1) : 0
            Canvas { context, _ in
                for (i, source) in SynapseSource.allCases.enumerated() {
                    guard layout.cards.isEmpty || layout.cards.contains(source) else { continue }
                    let node = layout.node(i)
                    let below = !layout.cards.isEmpty
                    let point = below ? CGPoint(x: node.midX, y: node.minY) :
                        CGPoint(x: i < 4 ? node.maxX : node.minX, y: node.minY + 10)
                    let use = turn.uses(source)
                    wire(&context, path: layout.path(to: point, below: below), port: point,
                         active: use.current != nil, used: !use.steps.isEmpty,
                         reverse: below != (use.current?.writing == true), time: time)
                }
                for (i, item) in actions.enumerated() {
                    let rect = layout.action(i)
                    let point = CGPoint(x: rect.midX, y: rect.minY)
                    wire(&context, path: layout.path(to: point, below: true), port: nil,
                         active: item.active, used: false, reverse: item.id != "PC", time: time)
                }
            }
        }
    }

    private func wire(_ context: inout GraphicsContext, path: Path, port: CGPoint?, active: Bool,
                      used: Bool, reverse: Bool, time: TimeInterval) {
        let palette = design.palette
        let color = active ? palette.accent : (used ? palette.lineStrong : palette.line)
        context.stroke(path, with: .color(color.opacity(active ? 0.55 : 1)), lineWidth: 1)
        if active {
            let offset = CGFloat(time.truncatingRemainder(dividingBy: 1)) * (reverse ? 14.5 : -14.5)
            context.stroke(path, with: .color(color), style: StrokeStyle(lineWidth: 2.6, lineCap: .round,
                                                                        dash: [1.5, 13], dashPhase: offset))
        }
        if let port {
            let d = SynapseDesign.port
            let dot = Path(ellipseIn: CGRect(x: port.x - d / 2, y: port.y - d / 2, width: d, height: d))
            context.fill(dot, with: .color(used ? (active ? palette.accent : palette.inkFaint) : palette.page))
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
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let use = turn.uses(source)
        let isRight = side && right
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        let info = use.details
        return VStack(alignment: isRight ? .trailing : .leading, spacing: 0) {
            HStack(spacing: theme.spacing.compact) {
                if isRight { Spacer(minLength: 0) }
                if !isRight { icon(running: use.current != nil) }
                Text(source.rawValue).font(JarvisFont.font(size: SynapseDesign.title, weight: .medium))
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
            }
        }
        .lineLimit(limit == nil ? nil : 1)
        .padding(.horizontal, side ? theme.spacing.compact : theme.spacing.small)
        .padding(.vertical, side ? 0 : theme.spacing.compact)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: isRight ? .topTrailing : .topLeading)
        .background {
            if !side {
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
