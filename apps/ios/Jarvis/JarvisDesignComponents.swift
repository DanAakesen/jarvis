import JarvisCore
import SwiftUI

// The approved design's shared components for iPhone (`.agents/skills/jarvis-design`, the Component cards). Screens
// build from these and the controls in JarvisControls.swift; they never draw their own chrome. Sizes are the
// design's; anything you press keeps a 44 pt touch target around what is drawn.

// MARK: - Lines and counts

/// The page's own ground behind a heading that stays while the list scrolls under it, with the same crop of a
/// personal backdrop, so rows do not show through.
extension View {
    func jarvisPinnedGround() -> some View {
        background {
            GeometryReader { proxy in
                JarvisBackdropLayer(windowOrigin: proxy.frame(in: .global).origin)
                    .clipped()
            }
            .accessibilityHidden(true)
        }
    }
}

/// A hairline in the `line` colour.
struct JarvisDivider: View {
    var isStrong = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Rectangle()
            .fill(isStrong ? design.palette.lineStrong : design.palette.line)
            .frame(height: 1)
            .accessibilityHidden(true)
    }
}

/// A small count beside a heading or tab (`.jv-count`): the tag type in semibold on fill-selected, tabular figures.
struct JarvisCount: View {
    let value: Int
    /// The real number can be higher, as when the server cut the list behind it: reads "12+".
    var isMinimum = false
    @Environment(\.jarvisDesign) private var design
    @ScaledMetric(relativeTo: .caption) private var side: CGFloat = 20

    init(_ value: Int, isMinimum: Bool = false) {
        self.value = value
        self.isMinimum = isMinimum
    }

    var body: some View {
        Text(isMinimum ? "\(value.formatted())+" : value.formatted())
            .font(JarvisFont.font(.tag, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(design.palette.inkMuted)
            .padding(.horizontal, 6)
            .frame(minWidth: side, minHeight: side)
            .background(design.palette.fillSelected, in: Capsule())
    }
}

/// The one section heading style (#2436): the title above a list, a group of cards or a block inside an opened card
/// (`JarvisGroupHeading`, `JarvisSectionHeadline`, `FactorySectionTitle`, Settings groups). The `section` role in ink,
/// so it reads above the row labels under it; a late group is critical. A VoiceOver heading.
struct JarvisSectionTitle: View {
    let title: String
    var isLate = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Text(title)
            .jarvisType(.section)
            .foregroundStyle(isLate ? design.palette.critical : design.palette.ink)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }
}

// MARK: - Chip, status, delta, freshness

/// A filter or choice chip (`.jv-chip`). Pressed is accent-soft. Drawn 22 pt high (28 pt in phone filter rows with
/// `isLarge`), inside a 44 pt touch target.
struct JarvisChip: View {
    let title: String
    var systemImage: String?
    var isOn = false
    var isLarge = true
    var identifier = ""
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        Button(action: action) {
            HStack(spacing: 4) {
                if let systemImage {
                    Image(systemName: systemImage).font(JarvisFont.font(size: isLarge ? 13 : 11, weight: .medium))
                }
                Text(title).jarvisType(.tag)
            }
            .foregroundStyle(isOn ? palette.ink : palette.inkMuted)
            .padding(.horizontal, isLarge ? 12 : JarvisTagMetrics.horizontal)
            .padding(.vertical, JarvisTagMetrics.vertical)
            .frame(minHeight: isLarge ? 32 : 26)
            .background {
                shape.fill(isOn ? palette.accentSoft : Color.clear)
                    .overlay { shape.strokeBorder(isOn ? Color.clear : palette.line, lineWidth: 1) }
            }
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

/// The meaning of a status mark: never colour alone, always with its icon and word.
enum JarvisStatusKind: Sendable {
    case positive, caution, critical, running, neutral

    var systemImage: String {
        switch self {
        case .positive: "checkmark.circle.fill"
        case .caution: "exclamationmark.triangle.fill"
        case .critical: "xmark.octagon.fill"
        case .running: "circle.dotted"
        case .neutral: "circle"
        }
    }
}

/// A status (`.jv-status`): a 14 pt icon in the status colour and the word in ink.
struct JarvisStatusMark: View {
    let kind: JarvisStatusKind
    let title: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: kind.systemImage)
                .font(JarvisFont.font(size: 12, weight: .semibold))
                .foregroundStyle(color)
                .accessibilityHidden(true)
            Text(title).font(JarvisFont.font(size: 12, weight: .medium)).foregroundStyle(design.palette.ink)
        }
        .accessibilityElement(children: .combine)
    }

    private var color: Color {
        let palette = design.palette
        switch kind {
        case .positive: return palette.positive
        case .caution: return palette.caution
        case .critical: return palette.critical
        case .running: return palette.accent
        case .neutral: return palette.inkFaint
        }
    }
}

/// A change against an earlier value (`.jv-delta`): ▲ or ▼ and the value. `isGood` picks positive or critical.
struct JarvisDelta: View {
    let text: String
    let isUp: Bool
    var isGood: Bool?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let color = isGood.map { $0 ? palette.positive : palette.critical } ?? palette.inkMuted
        HStack(spacing: 3) {
            Text(isUp ? "▲" : "▼").font(JarvisFont.glyph(size: 9, weight: .medium)).foregroundStyle(color)
            Text(text).font(JarvisFont.font(size: 12, weight: .medium)).monospacedDigit().foregroundStyle(color)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel((isUp ? "Up " : "Down ") + text)
    }
}

/// How fresh data is (`.jv-fresh`): a 6 pt dot and an "as of" word in ink-faint.
enum JarvisFreshnessState: Sendable {
    case live, partial, stale, failed
}

struct JarvisFreshness: View {
    let state: JarvisFreshnessState
    let text: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 5) {
            Group {
                switch state {
                case .live: Circle().fill(palette.positive)
                case .partial: Circle().fill(palette.caution)
                case .stale: Circle().strokeBorder(palette.inkFaint, lineWidth: 1.5)
                case .failed: Circle().fill(palette.critical)
                }
            }
            .frame(width: 6, height: 6)
            .accessibilityHidden(true)
            Text(text).font(JarvisFont.font(size: 12)).monospacedDigit().foregroundStyle(palette.inkFaint)
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Field, toggle, checkbox, slider

/// A text field (`.jv-field`): label above, 32 pt fill-field box with a hairline, the focus ring while editing and a
/// critical border with the error below when `error` is set.
struct JarvisField: View {
    let label: String
    @Binding var text: String
    var placeholder = ""
    var error: String?
    var identifier = ""
    var isMultiline = false
    @FocusState private var isFocused: Bool
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        VStack(alignment: .leading, spacing: 6) {
            if !label.isEmpty {
                Text(label).jarvisType(.caption).foregroundStyle(palette.inkMuted)
            }
            TextField(label.isEmpty ? placeholder : label, text: $text,
                      prompt: Text(placeholder).foregroundStyle(palette.inkFaint),
                      axis: isMultiline ? .vertical : .horizontal)
                .lineLimit(isMultiline ? 3...6 : 1...1)
                .font(JarvisFont.font(size: isMultiline ? 15 : 14))
                .foregroundStyle(palette.ink)
                .focused($isFocused)
                .padding(.horizontal, isMultiline ? 11 : 8)
                .padding(.vertical, isMultiline ? 9 : 0)
                .frame(minHeight: 32)
                .background {
                    shape.fill(palette.fillField)
                        .overlay {
                            shape.strokeBorder(error != nil ? palette.critical : isFocused ? palette.focus : palette.line,
                                               lineWidth: isFocused ? 1.5 : 1)
                        }
                }
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .accessibilityIdentifier(identifier)
            if let error {
                Text(error).jarvisType(.caption).foregroundStyle(palette.critical)
            }
        }
    }
}

/// The switch (`.jv-toggle`): 34 by 20, fill-control with a strong inset ring and a muted knob; on is the accent
/// with an on-accent knob. Use with `Toggle(...).toggleStyle(JarvisToggleStyle())`.
struct JarvisToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        JarvisToggleBody(configuration: configuration)
    }
}

private struct JarvisToggleBody: View {
    let configuration: ToggleStyleConfiguration
    @Environment(\.jarvisDesign) private var design
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let palette = design.palette
        let isOn = configuration.isOn
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 12) {
                configuration.label
                    .font(JarvisFont.font(size: 14))
                    .foregroundStyle(palette.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ZStack(alignment: isOn ? .trailing : .leading) {
                    Capsule().fill(isOn ? palette.accent : palette.fillControl)
                        .overlay { if !isOn { Capsule().strokeBorder(palette.lineStrong, lineWidth: 1.5) } }
                    Circle().fill(isOn ? palette.onAccent : palette.inkMuted)
                        .frame(width: 12, height: 12)
                        .padding(.horizontal, 4)
                }
                .frame(width: 34, height: 20)
                .jarvisMotion(.fast, value: isOn)
            }
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(isEnabled ? 1 : 0.45)
        .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
    }
}

/// A slider (`.jv-range`): a 4 pt track with the accent filled up to a 14 pt ink thumb with a surface ring.
/// It only moves for a real horizontal drag, so a touch while scrolling never changes the value. `onEnded` is
/// called once, with the final value, when such a drag is released (or after a VoiceOver adjustment). A drag that is\n/// cancelled (the system or a scroll view takes the touch) puts the old value back and calls onCancelled.
/// The colour picker passes `trackColors` (a spectrum in place of the accent fill) and `setsOnTap` (one tap on the
/// track sets the value and calls `onEnded`).
struct JarvisSlider: View {
    let title: String
    @Binding var value: Double
    var range: ClosedRange<Double> = 0...1
    var step: Double?
    var identifier = ""
    var onEnded: ((Double) -> Void)?
    var onCancelled: (() -> Void)?
    var trackColors: [Color]?
    var setsOnTap = false
    var valueText: String?
    var adjustmentStep: Double?
    @Environment(\.jarvisDesign) private var design
    @GestureState private var isDragging = false
    @State private var intent = DragIntent.undecided
    @State private var startValue = 0.0
    @State private var isSliding = false

    private enum DragIntent { case undecided, slide, scroll }

    private var fraction: Double {
        guard range.upperBound > range.lowerBound else { return 0 }
        return min(1, max(0, (value - range.lowerBound) / (range.upperBound - range.lowerBound)))
    }

    var body: some View {
        let palette = design.palette
        let thumb: CGFloat = trackColors == nil ? 14 : 20
        GeometryReader { proxy in
            let width = proxy.size.width
            ZStack(alignment: .leading) {
                if let trackColors {
                    Capsule()
                        .fill(LinearGradient(colors: trackColors, startPoint: .leading, endPoint: .trailing))
                        .overlay { Capsule().strokeBorder(palette.lineStrong, lineWidth: 1) }
                        .frame(height: 10)
                } else {
                    Capsule().fill(palette.track).frame(height: 4)
                    Capsule().fill(palette.accent).frame(width: max(4, width * fraction), height: 4)
                }
                Circle()
                    .fill(palette.ink)
                    .frame(width: thumb, height: thumb)
                    .overlay { Circle().strokeBorder(palette.surface, lineWidth: 3) }
                    .offset(x: max(0, min(width - thumb, width * fraction - thumb / 2)))
            }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 8)
                    .updating($isDragging) { _, state, _ in state = true }
                    .onChanged { drag in
                        if intent == .undecided {
                            intent = abs(drag.translation.width) > abs(drag.translation.height) ? .slide : .scroll
                        }
                        guard intent == .slide, width > 0 else { return }
                        if !isSliding {
                            isSliding = true
                            startValue = value
                        }
                        set(position(drag.location.x, width))
                    }
                    .onEnded { drag in
                        // The one real release: the only place a drag commits.
                        guard intent == .slide, width > 0 else {
                            intent = .undecided
                            return
                        }
                        intent = .undecided
                        isSliding = false
                        onEnded?(set(position(drag.location.x, width)))
                    }
            )
            // A scroll is a drag, never a tap, so a tap can only mean this value.
            .onTapGesture { location in
                guard setsOnTap, width > 0 else { return }
                onEnded?(set(position(location.x, width)))
            }
        }
        .frame(height: JarvisSwiftUITheme.baseline.size.touchTarget)
        // The gesture state also resets when the touch is cancelled, and then .onEnded never runs. Wait one turn so a
        // real release has finished; a drag that is still sliding then was cancelled.
        .onChange(of: isDragging) { _, dragging in
            guard !dragging else { return }
            Task { @MainActor in
                if isSliding {
                    value = startValue
                    onCancelled?()
                }
                isSliding = false
                intent = .undecided
            }
        }
        .accessibilityElement()
        .accessibilityLabel(title)
        .accessibilityValue(valueText.map { Text($0) } ?? Text(fraction, format: .percent.precision(.fractionLength(0))))
        .accessibilityAdjustableAction { direction in
            let delta = adjustmentStep ?? step ?? (range.upperBound - range.lowerBound) / 20
            switch direction {
            case .increment: onEnded?(set(value + delta))
            case .decrement: onEnded?(set(value - delta))
            @unknown default: break
            }
        }
        .accessibilityIdentifier(identifier)
    }

    private func position(_ x: CGFloat, _ width: CGFloat) -> Double {
        range.lowerBound + Double(min(1, max(0, x / width))) * (range.upperBound - range.lowerBound)
    }

    @discardableResult
    private func set(_ next: Double) -> Double {
        var clamped = min(range.upperBound, max(range.lowerBound, next))
        if let step, step > 0 { clamped = (clamped / step).rounded() * step }
        value = clamped
        return clamped
    }
}

/// Underlined tabs (`.jv-tabs`): 34 pt, 13 pt medium, the selected one in ink with a 2 pt accent underline.
struct JarvisUnderlineTabs<Tag: Hashable>: View {
    let title: String
    let items: [JarvisTabItem<Tag>]
    @Binding var selection: Tag
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 16) {
            ForEach(Array(items.enumerated()), id: \.element.tag) { index, item in
                let isSelected = item.tag == selection
                Button { selection = item.tag } label: {
                    Text(item.title)
                        .font(JarvisFont.font(size: 13, weight: .medium))
                        .foregroundStyle(isSelected ? palette.ink : palette.inkMuted)
                        .frame(minHeight: 34)
                        .overlay(alignment: .bottom) {
                            if isSelected { Rectangle().fill(palette.accent).frame(height: 2) }
                        }
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .bottom)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier(item.identifier ?? "tabs.\(index)")
            }
            Spacer(minLength: 0)
        }
        .overlay(alignment: .bottom) { JarvisDivider() }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }
}

// MARK: - Button style

/// The design's button (`.jv-btn`) as a ButtonStyle for a plain `Button`: `.buttonStyle(JarvisDesignButtonStyle(.primary))`.
/// `JarvisLabelledButton` is the same button with a title, icon and busy state.
struct JarvisDesignButtonStyle: ButtonStyle {
    var role: JarvisButtonRole = .standard
    var isSmall = false

    init(_ role: JarvisButtonRole = .standard, isSmall: Bool = false) {
        self.role = role
        self.isSmall = isSmall
    }

    func makeBody(configuration: Configuration) -> some View {
        JarvisDesignButtonBody(configuration: configuration, role: role, isSmall: isSmall)
    }
}

private struct JarvisDesignButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let role: JarvisButtonRole
    let isSmall: Bool
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        configuration.label
            .font(JarvisFont.font(size: isSmall ? 12 : 13, weight: .medium))
            .foregroundStyle(ink)
            .padding(.horizontal, isSmall ? 8 : 12)
            .frame(minHeight: isSmall ? 26 : 32)
            .background {
                switch role {
                case .primary:
                    shape.fill(LinearGradient(colors: [palette.accent.mix(with: .white, by: design.gradient * 0.14), palette.accent],
                                              startPoint: .top, endPoint: .bottom))
                case .ghost:
                    shape.fill(configuration.isPressed ? palette.fillControl : Color.clear)
                case .positive:
                    shape.fill(palette.positive)
                case .standard, .danger:
                    shape.fill(configuration.isPressed ? palette.fillSelected : palette.fillControl)
                        .overlay { shape.strokeBorder(palette.line, lineWidth: 1) }
                }
            }
            .offset(y: configuration.isPressed ? 0.5 : 0)
            .opacity(isEnabled ? 1 : 0.45)
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
    }

    private var ink: Color {
        let palette = design.palette
        switch role {
        case .primary, .positive: return palette.onAccent
        case .ghost: return configuration.isPressed ? palette.ink : palette.inkMuted
        case .danger: return palette.critical
        case .standard: return palette.ink
        }
    }
}

// MARK: - Panel

/// The panel surface (`.jv-panel`): surface, a hairline, the card shadow, and the corner glow of Appearance (a
/// radial wash at the top left and a short accent line along the top edge, both scaled by Gradient and Glow).
struct JarvisPanelBackground<S: Shape>: View {
    let shape: S
    var showsGlow = true
    /// The panel floats over scrolling content, so it takes the opaque floating ground.
    var isFloating = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        Group {
            if isFloating {
                JarvisFloatingFill(shape: shape, color: palette.surface)
            } else {
                shape.fill(JarvisSurfaceStyle(color: palette.surface))
            }
        }
            .overlay {
                if showsGlow && design.gradient > 0 && design.glowStrength > 0 {
                    Canvas { context, size in
                        var glowContext = context
                        glowContext.scaleBy(x: 1, y: 144.0 / 360.0)
                        let glow = Gradient(colors: [
                            design.glowColor.opacity(design.gradient * 0.16 * design.glowStrength),
                            .clear
                        ])
                        glowContext.fill(
                            Path(ellipseIn: CGRect(x: -180, y: -180, width: 360, height: 360)),
                            with: .radialGradient(glow, center: .zero, startRadius: 0, endRadius: 180)
                        )
                        let lineWidth = min(120, size.width)
                        let lineStart = theme.radius.card
                        let line = Gradient(colors: [design.glowColor, .clear])
                        context.opacity = (0.25 + design.gradient * 0.6) * design.glowStrength
                        context.fill(
                            Path(CGRect(x: lineStart, y: 0, width: lineWidth, height: 1)),
                            with: .linearGradient(
                                line,
                                startPoint: CGPoint(x: lineStart, y: 0),
                                endPoint: CGPoint(x: lineStart + lineWidth, y: 0)
                            )
                        )
                    }
                    .clipShape(shape)
                    .allowsHitTesting(false)
                }
            }
            .overlay { shape.stroke(palette.line, lineWidth: 1) }
            .shadow(color: palette.shadowCard, radius: 1, y: 1)
            .accessibilityHidden(true)
    }
}

/// A panel (`.jv-panel`): an optional head (title 13 semibold, a subtitle, trailing passive info such as a
/// freshness mark), the body and an optional foot.
struct JarvisPanel<Accessory: View, Content: View, Foot: View>: View {
    let title: String?
    var subtitle: String?
    var isFlush = false
    let accessory: Accessory
    let content: Content
    let foot: Foot
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    init(title: String? = nil, subtitle: String? = nil, isFlush: Bool = false,
         @ViewBuilder accessory: () -> Accessory, @ViewBuilder content: () -> Content,
         @ViewBuilder foot: () -> Foot) {
        self.title = title
        self.subtitle = subtitle
        self.isFlush = isFlush
        self.accessory = accessory()
        self.content = content()
        self.foot = foot()
    }

    var body: some View {
        let palette = design.palette
        let pad = theme.spacing.large
        VStack(alignment: .leading, spacing: 0) {
            if let title {
                HStack(spacing: 8) {
                    Text(title).jarvisType(.subheading).foregroundStyle(palette.ink).lineLimit(1)
                        .accessibilityAddTraits(.isHeader)
                    if let subtitle {
                        Text(subtitle).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    accessory
                }
                .padding(.leading, pad)
                .padding(.trailing, 8)
                .frame(minHeight: 40)
                .overlay(alignment: .bottom) { JarvisDivider() }
            }
            VStack(alignment: .leading, spacing: isFlush ? 0 : theme.spacing.medium) { content }
                .padding(isFlush ? 0 : pad)
                .frame(maxWidth: .infinity, alignment: .leading)
            if Foot.self != EmptyView.self {
                HStack(spacing: 12) { foot }
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkFaint)
                    .padding(.horizontal, pad)
                    .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                    .overlay(alignment: .top) { JarvisDivider() }
            }
        }
        .background { JarvisPanelBackground(shape: RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)) }
        .clipShape(RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}

extension JarvisPanel where Foot == EmptyView {
    init(title: String? = nil, subtitle: String? = nil, isFlush: Bool = false,
         @ViewBuilder accessory: () -> Accessory, @ViewBuilder content: () -> Content) {
        self.init(title: title, subtitle: subtitle, isFlush: isFlush, accessory: accessory, content: content,
                  foot: { EmptyView() })
    }
}

extension JarvisPanel where Foot == EmptyView, Accessory == EmptyView {
    init(title: String? = nil, subtitle: String? = nil, isFlush: Bool = false, @ViewBuilder content: () -> Content) {
        self.init(title: title, subtitle: subtitle, isFlush: isFlush, accessory: { EmptyView() }, content: content,
                  foot: { EmptyView() })
    }
}

/// A group heading over a list on a phone page (`.jv-pgroup`): the shared section title with a count.
struct JarvisGroupHeading: View {
    let title: String
    var count: Int?
    var isLate = false
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .center, spacing: theme.spacing.small) {
            JarvisSectionTitle(title: title, isLate: isLate)
            if let count { JarvisCount(count) }
        }
        .padding(.horizontal, theme.spacing.xSmall)
        .padding(.top, theme.spacing.small)
        .padding(.bottom, theme.spacing.xxSmall)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - KPI tile

/// One number with its label (`.jv-kpi`): the label 12 medium with a 14 pt icon, the value in tabular figures with
/// its unit, a foot line (a delta or a note) and an optional progress bar on the track.
struct JarvisKpiTile<Foot: View>: View {
    let label: String
    var systemImage: String?
    let value: String
    var unit: String?
    var progress: Double?
    var valueRole: JarvisDesignTokens.TypeRole = .numLG
    let foot: Foot
    @Environment(\.jarvisDesign) private var design

    init(label: String, systemImage: String? = nil, value: String, unit: String? = nil, progress: Double? = nil,
         valueRole: JarvisDesignTokens.TypeRole = .numLG, @ViewBuilder foot: () -> Foot) {
        self.label = label
        self.systemImage = systemImage
        self.value = value
        self.unit = unit
        self.progress = progress
        self.valueRole = valueRole
        self.foot = foot()
    }

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if let systemImage {
                    Image(systemName: systemImage).font(JarvisFont.font(size: 12, weight: .medium))
                        .foregroundStyle(palette.inkFaint).accessibilityHidden(true)
                }
                Text(label).jarvisType(.caption).foregroundStyle(palette.inkMuted).lineLimit(1)
            }
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(value).jarvisType(valueRole).foregroundStyle(palette.ink).lineLimit(1).minimumScaleFactor(0.7)
                if let unit {
                    Text(unit).font(JarvisFont.font(size: 12, weight: .medium)).foregroundStyle(palette.inkFaint)
                }
            }
            if let progress {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule().fill(palette.track)
                        Capsule().fill(palette.data1).frame(width: proxy.size.width * min(1, max(0, progress)))
                    }
                }
                .frame(height: 4)
            }
            if Foot.self != EmptyView.self {
                HStack(spacing: 6) { foot }.font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

extension JarvisKpiTile where Foot == EmptyView {
    init(label: String, systemImage: String? = nil, value: String, unit: String? = nil, progress: Double? = nil,
         valueRole: JarvisDesignTokens.TypeRole = .numLG) {
        self.init(label: label, systemImage: systemImage, value: value, unit: unit, progress: progress,
                  valueRole: valueRole, foot: { EmptyView() })
    }
}

// MARK: - Toast, empty, loading, failed, offline

private enum JarvisToastMetrics {
    /// The most a stacked notice's message takes before it scrolls.
    static let stackedMessageLimit: CGFloat = 96
}

/// A short confirmation with an optional action (`.jv-ptoast`): surface-raised, a strong ring and the float shadow.
/// `onDismiss` adds a small close button for a toast that stays until it is dealt with. A stacked toast is such a
/// notice: its whole text beside the close button, and the action below.
struct JarvisToast: View {
    let text: String
    var systemImage: String?
    var actionTitle: String?
    var action: (() -> Void)?
    var dismissLabel: String?
    var onDismiss: (() -> Void)?
    /// Seconds left to act, drawn as a line that runs out under the toast.
    var countdown: TimeInterval?
    var isStacked = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var remaining: CGFloat = 1
    /// A stacked message's own height, bounded below; it starts at the bound so its text is always laid out.
    @State private var messageHeight = JarvisToastMetrics.stackedMessageLimit

    @ViewBuilder private var message: some View {
        if let systemImage {
            Image(systemName: systemImage).font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(design.palette.inkMuted).accessibilityHidden(true)
        }
        let label = Text(text).font(JarvisFont.font(size: 13)).foregroundStyle(design.palette.ink)
        if isStacked {
            // A long reason scrolls within its bound, so close and the action stay in reach with large text or a
            // keyboard.
            ScrollView {
                label
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }, action: { messageHeight = $0 })
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(messageHeight, JarvisToastMetrics.stackedMessageLimit))
        } else {
            label.lineLimit(2)
            Spacer(minLength: 0)
        }
    }

    @ViewBuilder private var actionButton: some View {
        if let actionTitle, let action {
            Button(action: action) {
                Text(actionTitle).font(JarvisFont.font(size: 13, weight: .semibold)).foregroundStyle(design.palette.accentInk)
                    .padding(.horizontal, 10)
                    .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget,
                           minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private var closeButton: some View {
        if let dismissLabel, let onDismiss {
            Button(action: onDismiss) {
                Image(systemName: "xmark").font(JarvisFont.font(size: 12, weight: .semibold))
                    .foregroundStyle(design.palette.inkMuted)
                    .frame(minWidth: JarvisSwiftUITheme.baseline.size.touchTarget,
                           minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(dismissLabel)
        }
    }

    @ViewBuilder private var content: some View {
        if isStacked {
            VStack(alignment: .trailing, spacing: 0) {
                HStack(spacing: 8) {
                    message
                    closeButton
                }
                actionButton
            }
        } else {
            HStack(spacing: 8) {
                message
                actionButton
                closeButton
            }
        }
    }

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(14), style: .continuous)
        content.jarvisTypeBoundary()
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .frame(minHeight: 44)
        .overlay(alignment: .bottomLeading) {
            if let countdown {
                Rectangle().fill(palette.accent)
                    .frame(height: 2)
                    .scaleEffect(x: reduceMotion ? 1 : remaining, anchor: .leading)
                    .task {
                        remaining = 1
                        JarvisMotion.animate(.linear(duration: countdown), profileScale: 1,
                                             reduceMotion: reduceMotion) { remaining = 0 }
                    }
                    .accessibilityHidden(true)
            }
        }
        .clipShape(shape)
        .background {
            JarvisFloatingFill(shape: shape)
                .overlay { shape.strokeBorder(palette.lineStrong, lineWidth: 1) }
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.6 : 0.16), radius: 15, y: 14)
        }
        .accessibilityElement(children: isStacked ? .contain : .combine)
    }
}

/// The empty state (ScreenPhoneStates, `.jv-pfempty`): one true sentence in bold, what comes next, and one small
/// action. No illustration and no big icon. It brings its own inset for a flush panel body; `isPadded: false` is for a
/// body that already pads its content, so the text is not inset twice.
struct JarvisEmptyState: View {
    let title: String
    var message: String?
    var actionTitle: String?
    var actionImage: String?
    var action: (() -> Void)?
    var isActionDisabled = false
    var isPadded = true
    /// A drawn page (Mail) centres a small symbol over the sentence.
    var symbol: String?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        if let symbol {
            VStack(spacing: 10) {
                Image(systemName: symbol).font(JarvisFont.glyph(size: 28)).accessibilityHidden(true)
                Text(title).font(JarvisFont.font(size: 14)).multilineTextAlignment(.center)
            }
            .foregroundStyle(palette.inkFaint)
            .padding(.horizontal, 40)
            .frame(maxWidth: .infinity)
            .accessibilityElement(children: .combine)
        } else {
            sentence(palette)
        }
    }

    private func sentence(_ palette: JarvisDesignPalette) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(JarvisFont.font(size: 14.5, weight: .semibold)).foregroundStyle(palette.ink)
            if let message {
                Text(message).font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let actionTitle, let action {
                Button(action: action) {
                    Label {
                        Text(actionTitle)
                    } icon: {
                        if let actionImage { Image(systemName: actionImage) }
                    }
                }
                .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                .disabled(isActionDisabled)
                .padding(.top, 3)
            }
        }
        .padding(.horizontal, isPadded ? 14 : 0)
        .padding(.top, isPadded ? 14 : 0)
        .padding(.bottom, isPadded ? 13 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }
}

/// Something failed (ScreenPhoneStates, `.jv-pffail`): only the part that failed says so, in its place: what failed
/// and since when, what can be done, and one button that does it. `isPadded: false` is for a body that already pads
/// its content (see `JarvisEmptyState`).
struct JarvisFailureNotice: View {
    let title: String
    var message: String?
    var actionTitle: String?
    var action: (() -> Void)?
    var isActionDisabled = false
    var isPadded = true
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.circle").font(JarvisFont.font(size: 13, weight: .semibold))
                    .foregroundStyle(palette.critical).accessibilityHidden(true)
                Text(title).font(JarvisFont.font(size: 13.5, weight: .semibold)).foregroundStyle(palette.ink)
            }
            if let message {
                Text(message).font(JarvisFont.font(size: 12.5)).foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .disabled(isActionDisabled)
                    .padding(.top, 3)
            }
        }
        .padding(.horizontal, isPadded ? 14 : 0)
        .padding(.vertical, isPadded ? 12 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
    }
}

/// The offline line under the title (ScreenPhoneStates, `.jv-pfban`): offline, since when, and that changes are
/// kept. `isBad` is the failed variant with a critical ring and icon.
struct JarvisStatusBanner: View {
    let systemImage: String
    let title: String
    var message: String?
    var isBad = false
    /// The banner floats over scrolling content instead of sitting in the page.
    var isFloating = false
    var actionTitle: String?
    var action: (() -> Void)?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        HStack(spacing: 8) {
            Image(systemName: systemImage).font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(isBad ? palette.critical : palette.inkMuted).accessibilityHidden(true)
            (Text(title).foregroundStyle(palette.ink).font(JarvisFont.font(size: 12.5, weight: .semibold))
                + Text(message.map { " " + $0 } ?? "").foregroundStyle(palette.inkMuted).font(JarvisFont.font(size: 12.5)))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if let actionTitle, let action {
                Button(action: action) {
                    Text(actionTitle).font(JarvisFont.font(size: 12, weight: .medium)).foregroundStyle(palette.ink)
                        .padding(.horizontal, 9).frame(height: 26)
                        .background(palette.fillControl, in: RoundedRectangle(cornerRadius: theme.radius.scaled(8), style: .continuous))
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 36)
        .background {
            Group {
                if isFloating {
                    JarvisFloatingFill(shape: shape)
                } else {
                    shape.fill(JarvisSurfaceStyle(color: palette.surfaceRaised))
                }
            }
            .overlay { shape.strokeBorder(isBad ? palette.critical.opacity(0.45) : palette.lineStrong, lineWidth: 1) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// "Not sent" on a row whose change waits for the connection (`.jv-pfpend`).
struct JarvisNotSentMark: View {
    var title = "Not sent"
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "arrow.up.circle").font(JarvisFont.font(size: 10, weight: .medium)).accessibilityHidden(true)
            Text(title).font(JarvisFont.font(size: 11))
        }
        .foregroundStyle(design.palette.inkFaint)
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// Old numbers stay visible after a failure, dimmed, with their date (`.jv-pfstale`).
    func jarvisStale(_ isStale: Bool) -> some View {
        opacity(isStale ? 0.55 : 1)
    }
}

/// A skeleton line (`.jv-skel`) in the track colour.
struct JarvisSkeletonLine: View {
    var width: CGFloat?
    var height: CGFloat = 12
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous)
        // The loading rule (#2424): a quiet opacity pulse, never a sweep; still with Reduce Motion.
        shape.fill(palette.track)
        .jarvisBreathing()
        .frame(width: width, height: height)
        .frame(maxWidth: width == nil ? .infinity : nil, alignment: .leading)
        .accessibilityHidden(true)
    }
}

// MARK: - Task row

/// How urgent a task is: the 3 by 14 mark at the row's start (`.jv-prio`).
enum JarvisTaskPriority: Sendable {
    case high, medium, normal
}

/// The pin of an open task row (#2904). The pin is shared with every device.
struct JarvisTaskPinControl {
    let isPinned: Bool
    /// "Pin task" or "Unpin task".
    let title: String
    let identifier: String
    var isDisabled = false
    let action: () -> Void
}

/// Pin or unpin at the end of a task row: a quiet outline until pinned, then filled in the accent.
struct JarvisTaskPinButton: View {
    let pin: JarvisTaskPinControl
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: pin.action) {
            Image(systemName: pin.isPinned ? "pin.fill" : "pin")
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(pin.isPinned ? design.palette.accent : design.palette.inkFaint)
                .frame(width: 32, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(pin.isDisabled)
        .accessibilityLabel(pin.title)
        .accessibilityIdentifier(pin.identifier)
    }
}

/// A task row (`.jv-task`, phone size 46 pt): priority mark, checkbox, title (500) with an optional second line,
/// meta in ink-faint, critical when late, and the pin. Done rows strike the title through. With accessibility text
/// sizes the title wraps and the meta moves under it.
struct JarvisTaskRow: View {
    let title: String
    var detail: String?
    var meta: String?
    var priority: JarvisTaskPriority = .normal
    var isDone = false
    var isLate = false
    var isNotSent = false
    var identifier = ""
    let onToggle: () -> Void
    /// Makes the text a button that opens the task.
    var onOpen: (() -> Void)?
    var openIdentifier = ""
    var pin: JarvisTaskPinControl?
    /// A title that wraps over as many lines as it needs, its date on its own line and more air around both
    /// (Home's Tasks card).
    var isRoomy = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let palette = design.palette
        HStack(spacing: 8) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(priority == .high ? palette.critical : priority == .medium ? palette.caution : palette.track)
                .frame(width: 3, height: 14)
                .accessibilityHidden(true)
            Button(action: onToggle) {
                JarvisCheckMark(isChecked: isDone)
                    .frame(width: 32, height: JarvisSwiftUITheme.baseline.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
            .accessibilityAddTraits(isDone ? .isSelected : [])
            .accessibilityIdentifier(identifier)
            if let onOpen {
                Button(action: onOpen) { summary.contentShape(Rectangle()) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(openIdentifier)
            } else {
                summary
            }
            if let pin { JarvisTaskPinButton(pin: pin) }
        }
        .padding(.leading, 12)
        .padding(.trailing, pin == nil ? 12 : 4)
        .frame(minHeight: isRoomy ? 56 : 46)
    }

    private var summary: some View {
        let palette = design.palette
        let wraps = isRoomy || typeSize.isAccessibilitySize
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: isRoomy ? theme.spacing.xSmall : 1) {
                Text(title)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(isDone ? palette.inkFaint : palette.ink)
                    .strikethrough(isDone, color: palette.inkFaint)
                    .lineLimit(wraps ? nil : 1)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: wraps)
                if let detail {
                    Text(detail).font(JarvisFont.font(size: 11.5)).foregroundStyle(palette.inkFaint).lineLimit(1)
                }
                if wraps { metaText }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if isNotSent { JarvisNotSentMark() }
            if !wraps { metaText }
        }
        .padding(.vertical, isRoomy ? theme.spacing.medium : 0)
    }

    @ViewBuilder private var metaText: some View {
        if let meta {
            Text(meta).font(JarvisFont.font(size: 12)).monospacedDigit()
                .foregroundStyle(isLate ? design.palette.critical : design.palette.inkFaint)
        }
    }
}

// MARK: - Messages

/// The user's message (`.jv-msg--user`): fill-selected bubble, radius card, at most 78 % of the width, trailing.
struct JarvisMessageBubble: View {
    let text: String
    var meta: String?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        VStack(alignment: .trailing, spacing: 4) {
            Text(text)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(palette.ink)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(palette.fillSelected, in: RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
                .modifier(JarvisMaxWidthFraction(fraction: 0.78))
            if let meta {
                Text(meta).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
    }
}

/// Lays its content out at most `fraction` of the offered width, against the trailing edge.
private struct JarvisFractionLayout: Layout {
    let fraction: CGFloat

    private func childProposal(_ width: CGFloat?) -> ProposedViewSize {
        ProposedViewSize(width: width.map { $0.isFinite ? $0 * fraction : $0 }, height: nil)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let child = subviews.first else { return .zero }
        let size = child.sizeThatFits(childProposal(proposal.width))
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? size.width
        return CGSize(width: width, height: size.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let child = subviews.first else { return }
        child.place(at: CGPoint(x: bounds.maxX, y: bounds.minY), anchor: .topTrailing,
                    proposal: childProposal(bounds.width))
    }
}

private struct JarvisMaxWidthFraction: ViewModifier {
    let fraction: CGFloat

    func body(content: Content) -> some View {
        JarvisFractionLayout(fraction: fraction) { content }
    }
}

/// Jarvis's reply (`.jv-msg`): plain text on the page, no bubble, with its meta line.
struct JarvisReply: View {
    let text: String
    var meta: String?
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 4) {
            Text(text).font(JarvisFont.font(size: 14)).foregroundStyle(palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let meta {
                Text(meta).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Composer

/// The composer dock (`.jv-dock`): a plus menu, the 15 pt field and one trailing ring button that is Voice while the
/// field is empty, Send once there is text and Stop while Jarvis works. Two lights run on its edge
/// (`JarvisComposerLights`). Home and Chat use the full composer, `JarvisComposerBar`, built on the same pieces.
struct JarvisComposer<MenuContent: View>: View {
    let placeholder: String
    @Binding var text: String
    var isBusy = false
    var isAnimated = true
    let onSend: () -> Void
    var onVoice: (() -> Void)?
    var onStop: (() -> Void)?
    /// Set where the field is not at the screen's foot to scroll clear of the keyboard: while the field is focused a
    /// button with this label puts the keyboard away and leaves the draft as it is.
    var hideKeyboardTitle: String?
    let menu: MenuContent
    @FocusState private var isFocused: Bool
    @State private var lights = JarvisComposerLightsDriver()
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(placeholder: String, text: Binding<String>, isBusy: Bool = false, isAnimated: Bool = true,
         onSend: @escaping () -> Void, onVoice: (() -> Void)? = nil, onStop: (() -> Void)? = nil,
         hideKeyboardTitle: String? = nil, @ViewBuilder menu: () -> MenuContent) {
        self.placeholder = placeholder
        _text = text
        self.isBusy = isBusy
        self.isAnimated = isAnimated
        self.onSend = onSend
        self.onVoice = onVoice
        self.onStop = onStop
        self.hideKeyboardTitle = hideKeyboardTitle
        self.menu = menu()
    }

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        let palette = design.palette
        let state: JarvisRimState = isBusy ? .thinking : hasText ? .typing : .idle
        let lightsStill = reduceMotion || !isAnimated || theme.motion.scale <= 0
        HStack(spacing: 4) {
            if MenuContent.self != EmptyView.self {
                JarvisComposerMenuButton(title: "Add", systemImage: "plus", identifier: "composer.plus") { menu }
            }
            TextField(placeholder, text: $text, prompt: Text(placeholder).foregroundStyle(palette.inkFaint),
                      axis: .vertical)
                .font(JarvisFont.font(size: 15))
                .foregroundStyle(palette.ink)
                .lineLimit(1...5)
                .focused($isFocused)
                .padding(.horizontal, 4)
                .frame(minHeight: 36)
                .accessibilityIdentifier("composer.field")
            if isFocused, let hideKeyboardTitle {
                JarvisComposerIconButton(
                    title: hideKeyboardTitle, systemImage: "keyboard.chevron.compact.down",
                    identifier: "composer.keyboard.hide", action: { isFocused = false }
                )
            }
            trailing
        }
        .padding(6)
        .jarvisComposerGlassSurface(isFocused: isFocused && lightsStill)
        .overlay {
            JarvisComposerLights(mode: state.lightsMode(isFocused: isFocused), isAnimated: isAnimated, driver: lights)
        }
        .environment(\.jarvisComposerFocused, isFocused)
        .environment(\.jarvisComposerSends, lights.sends)
        .environment(\.jarvisComposerAnimated, isAnimated)
        .onChange(of: isBusy) { wasBusy, busy in
            if busy && !wasBusy { lights.sent() }
        }
    }

    @ViewBuilder private var trailing: some View {
        if isBusy, !hasText, let onStop {
            JarvisComposerTrailingButton(slot: .stop, title: "Stop", identifier: "composer.stop", action: onStop)
        } else if !hasText, let onVoice {
            JarvisComposerTrailingButton(slot: .voice, title: "Voice", identifier: "composer.voice", action: onVoice)
        } else {
            JarvisComposerTrailingButton(slot: .send, title: "Send", identifier: "composer.send",
                                         isDisabled: !hasText, action: onSend)
        }
    }
}

// MARK: - Looping status icons

/// The icon of something in progress (`.jv-live`). Each loops in a way that says what is going on, instead of one
/// icon fading in and out: Replying or Speaking is a five-bar level meter, Thinking a dot with two dots orbiting it,
/// Listening rings going out from a dot, Connecting an arc that grows and shrinks as it turns. Tool calls keep their
/// moving wrench. Durations follow Appearance > Motion; with Reduce Motion, motion 0, off screen or in the background
/// each rests as a plain icon and no frame loop runs.
struct JarvisLiveIcon: View {
    enum Kind: Equatable {
        case wave, think, listen, connect

        /// The icon for a voice state, or nil where a plain dot says it better (muted, stopped, ended).
        static func voice(_ state: VoiceSessionState, isAudioReady: Bool, isMuted: Bool) -> Kind? {
            switch state {
            case .idle, .connecting, .reconnecting: .connect
            case .listening: isMuted ? nil : isAudioReady ? .listen : .connect
            case .thinking: .think
            case .speaking: .wave
            case .failed, .ended: nil
            }
        }
    }

    let kind: Kind
    var size: CGFloat = 16
    var isAnimated = true
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false

    /// The level meter's bars: x, full height, seconds of one loop, delay. The paces differ, so it never repeats exactly.
    private static let bars: [(x: Double, height: Double, period: Double, delay: Double)] = [
        (1.2, 7, 1.15, -0.3), (4.1, 12, 0.95, -0.9), (7.2, 9, 1.3, -0.1), (10.3, 12, 1.05, -0.6), (13.2, 7, 1.2, -1.1),
    ]

    var body: some View {
        let moves = isAnimated && !reduceMotion && theme.motion.scale > 0 && isVisible && scenePhase == .active
        let color = design.palette.accent
        // The loop takes as much longer as a transition does: Full as designed, Calm slower.
        let scale = max(0.05, JarvisDesignTokens.Motion.durationFactor(scale: theme.motion.scale))
        TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !moves)) { timeline in
            let time: Double? = moves ? timeline.date.timeIntervalSinceReferenceDate / scale : nil
            Canvas { context, canvas in
                context.scaleBy(x: canvas.width / 16, y: canvas.height / 16)
                Self.draw(kind, at: time, color: color, in: &context)
            }
        }
        .frame(width: size, height: size)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        .accessibilityHidden(true)
    }

    private static func phase(_ time: Double, _ period: Double) -> Double {
        let x = time.truncatingRemainder(dividingBy: period) / period
        return x < 0 ? x + 1 : x
    }

    private static func dot(_ x: Double, _ y: Double, _ r: Double) -> Path {
        Path(ellipseIn: CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r))
    }

    /// One frame on a 16 × 16 grid; `time` nil draws the resting icon.
    private static func draw(_ kind: Kind, at time: Double?, color: Color, in context: inout GraphicsContext) {
        let fill = GraphicsContext.Shading.color(color)
        switch kind {
        case .wave:
            for bar in bars {
                let level = time.map { JarvisCurve.keyframes(phase($0 - bar.delay, bar.period),
                                                             [(0, 0.38), (0.28, 1), (0.52, 0.55), (0.76, 0.9), (1, 0.38)]) } ?? 1
                let height = bar.height * level
                context.fill(Path(roundedRect: CGRect(x: bar.x, y: 8 - height / 2, width: 1.6, height: height),
                                  cornerRadius: 0.8), with: fill)
            }
        case .think:
            let core = time.map { JarvisCurve.keyframes(phase($0, 1.6), [(0, 1), (0.5, 0.6), (1, 1)]) } ?? 1
            context.fill(dot(8, 8, 1.7 * core), with: fill)
            let near = time.map { 2 * Double.pi * JarvisCurve.cubicBezier(phase($0, 1.6), 0.6, 0.1, 0.4, 0.9) } ?? 0
            let far = time.map { -2 * Double.pi * phase($0, 2.6) } ?? 0
            context.fill(dot(8 + 4.6 * sin(near), 8 - 4.6 * cos(near), 1.25), with: fill)
            var faint = context
            faint.opacity = 0.7
            faint.fill(dot(8 - 6.3 * sin(far), 8 + 6.3 * cos(far), 0.95), with: fill)
        case .listen:
            context.fill(dot(8, 8, 1.7), with: fill)
            var rings: [(scale: Double, opacity: Double)] = [(scale: 1, opacity: 0.45)]
            if let time {
                rings = [0, 0.9].map { offset -> (scale: Double, opacity: Double) in
                    let p = JarvisCurve.cubicBezier(phase(time + offset, 1.8), 0, 0, 0.58, 1)
                    return (scale: 0.28 + 0.72 * p, opacity: 0.95 * (1 - p))
                }
            }
            for ring in rings {
                var layer = context
                layer.opacity = ring.opacity
                layer.stroke(dot(8, 8, 6.5 * ring.scale), with: fill, lineWidth: 1.3 * ring.scale)
            }
        case .connect:
            var track = context
            track.opacity = 0.22
            track.stroke(dot(8, 8, 5.6), with: fill, lineWidth: 1.6)
            let turn = time.map { 2 * Double.pi * phase($0, 1.1) } ?? 0
            let length = time.map { JarvisCurve.keyframes(phase($0, 1.7), [(0, 8), (0.5, 62), (1, 8)]) } ?? 22
            var arc = Path()
            arc.addArc(center: CGPoint(x: 8, y: 8), radius: 5.6, startAngle: .radians(turn),
                       endAngle: .radians(turn + 2 * Double.pi * length / 100), clockwise: false)
            context.stroke(arc, with: fill, style: StrokeStyle(lineWidth: 1.6, lineCap: .round))
        }
    }
}

// MARK: - Theme picker and appearance

/// One swatch of the theme picker: a built-in theme (its id is `orange`, `red`, `teal` or `blue`) or a theme the
/// owner saved. `hex` is the colour the circle shows.
struct JarvisThemeSwatch: Identifiable, Equatable {
    let id: String
    let title: String
    let hex: String?
}

extension JarvisThemeSwatch {
    /// The four built-in themes with their design swatches.
    static let builtIn: [JarvisThemeSwatch] = JarvisThemeLibrary.builtInIDs.map {
        JarvisThemeSwatch(id: $0.rawValue, title: $0.title, hex: $0.swatchHex)
    }
}

/// The theme swatches (ThemePicker card): the built-in themes, then the owner's saved themes, as 28 pt circles, and a
/// "+" at the end that starts a new theme. The selected one has a surface ring and an ink ring. Pressing the selected
/// swatch again calls `onEdit`. The swatches wrap onto more lines when the saved themes do not fit.
struct JarvisThemePicker: View {
    let swatches: [JarvisThemeSwatch]
    let selection: String?
    let onSelect: (String) -> Void
    var onEdit: ((String) -> Void)?
    var onAdd: (() -> Void)?
    var isAdding = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        JarvisFlowChips(spacing: theme.spacing.xSmall) {
            ForEach(swatches) { swatch in
                let isSelected = swatch.id.lowercased() == selection?.lowercased()
                let hint: String = isSelected && onEdit != nil ? "Edit this theme" : ""
                Button {
                    if isSelected, let onEdit { onEdit(swatch.id) } else { onSelect(swatch.id) }
                } label: {
                    circle(isSelected: isSelected) {
                        if let color = swatch.hex.flatMap(JarvisRGBA.init(hex:))?.color {
                            Circle().fill(color)
                        } else {
                            Circle().fill(design.palette.fillControl)
                        }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(swatch.title)
                .accessibilityHint(hint)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("theme.\(swatch.id)")
            }
            if let onAdd {
                Button(action: onAdd) {
                    circle(isSelected: isAdding) {
                        Circle().fill(design.palette.fillControl)
                            .overlay { Circle().strokeBorder(design.palette.lineStrong, lineWidth: 1) }
                            .overlay {
                                Image(systemName: "plus").font(JarvisFont.font(size: 12, weight: .medium))
                                    .foregroundStyle(design.palette.inkMuted)
                            }
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("New theme")
                .accessibilityAddTraits(isAdding ? .isSelected : [])
                .accessibilityIdentifier("theme.add")
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func circle<Fill: View>(isSelected: Bool, @ViewBuilder fill: () -> Fill) -> some View {
        let palette = design.palette
        return fill()
            .frame(width: 28, height: 28)
            .padding(2)
            .overlay {
                if isSelected {
                    Circle().strokeBorder(palette.surface, lineWidth: 2)
                    Circle().strokeBorder(palette.ink, lineWidth: 1.5).padding(-1.5)
                }
            }
            .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                   height: JarvisSwiftUITheme.baseline.size.touchTarget)
            .contentShape(Rectangle())
    }
}

/// One row of Appearance (AppearanceDial card): the name with a note under it, and the control at the right.
struct JarvisAppearanceRow<Control: View>: View {
    let title: String
    var note: String?
    let control: Control
    @Environment(\.jarvisDesign) private var design

    init(title: String, note: String? = nil, @ViewBuilder control: () -> Control) {
        self.title = title
        self.note = note
        self.control = control()
    }

    var body: some View {
        let palette = design.palette
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(palette.ink)
                if let note {
                    Text(note).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            control.frame(maxWidth: 204, alignment: .trailing)
        }
        .frame(minHeight: 52)
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Operational rows, strips, key-values, share bars, open cards and tables

/// A 7 pt status dot (`.jv-po-dot`): filled circle for ok/warn/bad/neutral/accent, hollow 1.5 pt ring for `.off`.
struct JarvisStatusDot: View {
    /// `.factory` takes the Factory state colour chosen under Settings, Appearance, Factory.
    enum Tone: Hashable, Sendable { case ok, warn, bad, neutral, accent, off, info, factory(JarvisFactoryColorRole) }

    let tone: Tone
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Group {
            switch tone {
            case .ok: Circle().fill(palette.positive)
            case .warn: Circle().fill(palette.caution)
            case .bad: Circle().fill(palette.critical)
            case .neutral: Circle().fill(palette.inkFaint)
            case .accent: Circle().fill(palette.accent)
            case .info: Circle().fill(palette.info)
            case .factory(let role): Circle().fill(JarvisPalette.shared.factoryColors.color(role))
            case .off: Circle().strokeBorder(palette.inkFaint, lineWidth: 1.5)
            }
        }
        .frame(width: 7, height: 7)
        .accessibilityHidden(true)
    }
}

/// Full-width 6 pt segmented health strip (`.jv-po-strip` on Status & Smoke checks).
struct JarvisStatusStrip: View {
    let segments: [JarvisStatusDot.Tone]
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 3) {
            ForEach(Array(segments.enumerated()), id: \.offset) { _, tone in
                Capsule()
                    .fill(color(for: tone, palette: palette))
                    .frame(maxWidth: .infinity, minHeight: 6, maxHeight: 6)
            }
        }
        .accessibilityHidden(true)
    }

    private func color(for tone: JarvisStatusDot.Tone, palette: JarvisDesignPalette) -> Color {
        switch tone {
        case .ok: palette.positive
        case .warn: palette.caution
        case .bad: palette.critical
        case .accent: palette.accent
        case .info: palette.info
        case .factory(let role): JarvisPalette.shared.factoryColors.color(role)
        case .neutral, .off: palette.inkFaint.opacity(0.35)
        }
    }
}

/// One key-value row (`.jv-po-kv`): 12.5 pt muted label on the left, tabular or mono ink value on the right.
struct JarvisKeyValueRow: View {
    let label: String
    let value: String
    var isMono = false
    var tone: JarvisStatusDot.Tone?
    var showsTopDivider = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let palette = design.palette
        // At accessibility text sizes the value goes under its label, so neither runs off the screen (#2389).
        let isStacked = dynamicTypeSize.isAccessibilitySize
        let layout = isStacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 10))
        VStack(spacing: 0) {
            if showsTopDivider {
                Rectangle().fill(palette.line).frame(height: 1)
            }
            layout {
                Text(label)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(isStacked ? nil : 1)
                if !isStacked { Spacer(minLength: 8) }
                HStack(spacing: 6) {
                    if let tone { JarvisStatusDot(tone: tone) }
                    Text(value)
                        .font(JarvisFont.font(size: isMono ? 11.5 : 12.5, weight: .medium, mono: isMono))
                        .monospacedDigit()
                        .foregroundStyle(valueColor(palette: palette))
                        .multilineTextAlignment(isStacked ? .leading : .trailing)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, 6)
        }
        .accessibilityElement(children: .combine)
    }

    private func valueColor(palette: JarvisDesignPalette) -> Color {
        switch tone {
        case .bad: palette.critical
        case .warn: palette.caution
        case .factory(let role) where role == .decision || role == .working:
            JarvisPalette.shared.factoryColors.color(role)
        default: palette.ink
        }
    }
}

/// A named proportion row with a 6 pt rounded fill bar (`.jv-po-sbar` on Usage Breakdown).
struct JarvisShareBarRow: View {
    let title: String
    var note: String?
    let value: String
    /// Fraction in `0...1`.
    let share: Double
    var tint: Color?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let palette = design.palette
        let clamped = min(1, max(0, share))
        // At accessibility text sizes the value goes under the name (#2389).
        let isStacked = dynamicTypeSize.isAccessibilitySize
        let layout = isStacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        VStack(alignment: .leading, spacing: 5) {
            layout {
                HStack(spacing: 6) {
                    Text(title)
                        .font(JarvisFont.font(size: 13, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(isStacked ? 2 : 1)
                    if let note {
                        Text(note)
                            .font(JarvisFont.font(size: 11.5))
                            .foregroundStyle(palette.inkFaint)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text(value)
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(palette.ink)
            }
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(palette.track)
                    if clamped > 0 {
                        Capsule()
                            .fill(tint ?? palette.data1)
                            .frame(width: max(4, proxy.size.width * clamped))
                    }
                }
            }
            .frame(height: 6)
        }
        .accessibilityElement(children: .combine)
    }
}

/// The padding of every tag pill (#2436): room around the `tag` type so it never touches the capsule.
enum JarvisTagMetrics {
    static let horizontal: CGFloat = 9
    static let vertical: CGFloat = 4
}

/// The one passive tag pill (`.jv-po-tag`): source names, labels, "In Tasks", "Snoozed to ...". Factory's tags use it.
struct JarvisInlineTag: View {
    let title: String
    var isAccent = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Text(title)
            .jarvisType(.tag)
            .foregroundStyle(isAccent ? palette.accentInk : palette.inkMuted)
            .lineLimit(1)
            .padding(.horizontal, JarvisTagMetrics.horizontal)
            .padding(.vertical, JarvisTagMetrics.vertical)
            .background(isAccent ? palette.accentSoft : palette.fillControl, in: Capsule())
    }
}

/// A passive status pill (Health overview): a status dot and the words in ink, in a capsule outlined by the line
/// colour. The words always say the status, so colour never carries it alone.
struct JarvisStatusTag: View {
    let tone: JarvisStatusDot.Tone
    let title: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 5) {
            JarvisStatusDot(tone: tone)
            Text(title).jarvisType(.tag).foregroundStyle(palette.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, JarvisTagMetrics.horizontal)
        .padding(.vertical, JarvisTagMetrics.vertical)
        .overlay { Capsule().strokeBorder(palette.line, lineWidth: 1) }
        .accessibilityElement(children: .combine)
    }
}

/// A count that opens the work it counts: the state dot, the words and a chevron. Emphasised, it is tinted in its
/// state colour, for the thing to do first.
struct JarvisCountLink: View {
    let title: String
    let role: JarvisFactoryColorRole
    var isEmphasised = false
    var identifier = ""
    var hint = ""
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        Button(action: action) {
            HStack(spacing: 8) {
                JarvisStatusDot(tone: .factory(role))
                Text(title)
                    .font(JarvisFont.font(size: 14, weight: isEmphasised ? .semibold : .medium))
                    .foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkFaint)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
            .background {
                shape.fill(isEmphasised ? JarvisPalette.shared.factoryColors.color(role).opacity(0.16) : palette.fillSelected)
            }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityHint(hint)
        .accessibilityIdentifier(identifier)
    }
}

/// In-place expanded operational detail card (`.jv-po-open` on Proactive & Status): subtle accent tint over surface,
/// crisp 1 pt accent border, bold title + close button, and body content.
struct JarvisOpsOpenCard<Content: View>: View {
    let title: String
    var subtitle: String?
    var leadingDot: JarvisStatusDot.Tone?
    var trailingMeta: String?
    var closeTitle = "Close"
    var closeIdentifier = ""
    let onClose: () -> Void
    @ViewBuilder let content: () -> Content
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 7) {
                        if let leadingDot { JarvisStatusDot(tone: leadingDot) }
                        Text(title)
                            .font(JarvisFont.font(size: 14.5, weight: .semibold))
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if let subtitle {
                        Text(subtitle)
                            .font(JarvisFont.font(size: 11.5))
                            .monospacedDigit()
                            .foregroundStyle(palette.inkFaint)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                if let trailingMeta {
                    Text(trailingMeta)
                        .font(JarvisFont.font(size: 11.5, mono: true))
                        .monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                        .padding(.top, 2)
                }
                JarvisIconButton(
                    title: closeTitle,
                    systemImage: "xmark",
                    identifier: closeIdentifier,
                    showsBackground: false,
                    action: onClose
                )
            }
            content()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            shape.fill(JarvisSurfaceStyle(color: palette.surface))
                .overlay { shape.fill(palette.accent.opacity(0.05)) }
                .overlay { shape.strokeBorder(palette.accent.opacity(0.38), lineWidth: 1) }
        }
        .accessibilityElement(children: .contain)
    }
}

/// Dense operational row inside a flush `JarvisPanel` (`.jv-po-row` on Proactive Checks, Sources, Status Services).
struct JarvisOpsRow: View {
    let title: String
    var note: String?
    var trailing: String?
    var isTrailingMono = true
    var dot: JarvisStatusDot.Tone?
    var showsChevron = false
    var showsTopDivider = false
    var identifier = ""
    var action: (() -> Void)?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(spacing: 0) {
            if showsTopDivider {
                Rectangle().fill(palette.line).frame(height: 1)
            }
            if let action {
                Button(action: action) { rowContent(palette: palette) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(identifier)
            } else {
                rowContent(palette: palette)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier(identifier)
            }
        }
    }

    private func rowContent(palette: JarvisDesignPalette) -> some View {
        // At accessibility text sizes the trailing value goes under the note and lines wrap fully (#2389).
        let isStacked = dynamicTypeSize.isAccessibilitySize
        return HStack(spacing: 9) {
            if let dot { JarvisStatusDot(tone: dot) }
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(JarvisFont.font(size: 13.5, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(isStacked ? nil : 2)
                if let note, !note.isEmpty {
                    Text(note)
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(isStacked ? nil : 2)
                }
                if isStacked, let trailing, !trailing.isEmpty {
                    Text(trailing)
                        .font(JarvisFont.font(size: isTrailingMono ? 11.5 : 12.5, mono: isTrailingMono))
                        .monospacedDigit()
                        .foregroundStyle(palette.inkFaint)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if !isStacked, let trailing, !trailing.isEmpty {
                Text(trailing)
                    .font(JarvisFont.font(size: isTrailingMono ? 11.5 : 12.5, mono: isTrailingMono))
                    .monospacedDigit()
                    .foregroundStyle(palette.inkFaint)
                    .lineLimit(1)
            }
            if showsChevron {
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkFaint)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
}

/// Compact tabular data table (`.jv-po-tbl` on Usage By model & Top tasks).
struct JarvisOpsTableRow: Identifiable, Equatable {
    let id: String
    let leading: String
    var leadingNote: String?
    let columns: [String]
}

struct JarvisOpsTable: View {
    let leadingHeader: String
    let columnHeaders: [String]
    let rows: [JarvisOpsTableRow]
    var isLeadingMono = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(leadingHeader)
                    .font(JarvisFont.font(size: 11, weight: .medium))
                    .foregroundStyle(palette.inkFaint)
                    .frame(maxWidth: .infinity, alignment: .leading)
                ForEach(Array(columnHeaders.enumerated()), id: \.offset) { _, header in
                    Text(header)
                        .font(JarvisFont.font(size: 11, weight: .medium))
                        .foregroundStyle(palette.inkFaint)
                        .frame(minWidth: 46, alignment: .trailing)
                }
            }
            .padding(.bottom, 6)
            ForEach(rows) { row in
                Rectangle().fill(palette.line).frame(height: 1)
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(row.leading)
                            .font(JarvisFont.font(size: isLeadingMono ? 11.5 : 13, weight: .medium, mono: isLeadingMono))
                            .foregroundStyle(palette.ink)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let note = row.leadingNote {
                            Text(note)
                                .font(JarvisFont.font(size: 11.5))
                                .foregroundStyle(palette.inkFaint)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    ForEach(Array(row.columns.enumerated()), id: \.offset) { _, value in
                        Text(value)
                            .font(JarvisFont.font(size: 12))
                            .monospacedDigit()
                            .foregroundStyle(palette.ink)
                            .frame(minWidth: 46, alignment: .trailing)
                            .lineLimit(1)
                    }
                }
                .padding(.vertical, 7)
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// Thumbs-up / thumbs-down feedback buttons (`.jv-po-fb` on Proactive findings).
struct JarvisFeedbackPair: View {
    enum Selection: Equatable { case none, useful, wrong }

    let selection: Selection
    var isDisabled = false
    var usefulLabel = "Useful"
    var wrongLabel = "Not useful"
    var identifierPrefix = "feedback"
    let onUseful: () -> Void
    let onWrong: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 4) {
            button(
                systemImage: selection == .useful ? "hand.thumbsup.fill" : "hand.thumbsup",
                label: usefulLabel,
                tint: selection == .useful ? palette.positive : palette.inkFaint,
                background: selection == .useful ? palette.positive.opacity(0.14) : Color.clear,
                identifier: "\(identifierPrefix).useful",
                isSelected: selection == .useful,
                action: onUseful
            )
            button(
                systemImage: selection == .wrong ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                label: wrongLabel,
                tint: selection == .wrong ? palette.critical : palette.inkFaint,
                background: selection == .wrong ? palette.critical.opacity(0.14) : Color.clear,
                identifier: "\(identifierPrefix).wrong",
                isSelected: selection == .wrong,
                action: onWrong
            )
        }
    }

    private func button(
        systemImage: String,
        label: String,
        tint: Color,
        background: Color,
        identifier: String,
        isSelected: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(background, in: Circle())
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget,
                       height: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier(identifier)
    }
}

// MARK: - First run and the gate (ScreenPhoneFirstRun, ScreenPhoneFirstRunPermissions)

/// The still logo of the gate screens (`.jv-pflogo`): 104 pt (`isSmall`), 190 pt elsewhere.
struct JarvisBrandMark: View {
    var isSmall = false

    var body: some View {
        Image("JarvisMark")
            .resizable()
            .scaledToFit()
            .frame(width: isSmall ? 104 : 190, height: isSmall ? 104 : 190)
            .accessibilityHidden(true)
    }
}

/// A source flying into the opening's orb, or resting in its still list: the line icon and name on a raised chip.
struct JarvisSourceChip: View {
    let icon: JarvisIconName
    let title: String
    var isLit = false
    var isCompact = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: isCompact ? 9 : 11, style: .continuous)
        HStack(spacing: isCompact ? 6 : 8) {
            JarvisIcon(icon)
                .font(JarvisFont.font(size: isCompact ? 13 : 16, weight: .medium))
                .foregroundStyle(palette.accent)
            Text(title)
                .font(JarvisFont.font(size: isCompact ? 14 : 17, weight: .semibold))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
        }
        .padding(.horizontal, isCompact ? 12 : 16)
        .frame(height: isCompact ? 32 : 40)
        .background {
            shape.fill(palette.surfaceRaised)
                .overlay { shape.strokeBorder(palette.accent.opacity(isLit ? 1 : 0.45), lineWidth: 1) }
        }
        .fixedSize()
    }
}

/// A count on an icon's upper trailing corner, such as Mail's unread messages: accent, tabular figures and a thin ring
/// of the page colour, so it stands apart from the glyph and from whatever is behind the row. Like the icon it keeps
/// one size at every text size; whoever draws it says the full number to VoiceOver.
struct JarvisCountBadge: View {
    let count: Int
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        Text(JarvisBadgeCounts.compact(count))
            .font(JarvisFont.font(size: 10, weight: .semibold))
            .monospacedDigit()
            .foregroundStyle(palette.onAccent)
            .padding(.horizontal, 5)
            .frame(minWidth: 18, minHeight: 18)
            .background(palette.accent, in: Capsule())
            .padding(JarvisControlMetrics.countBadgeRing)
            .background(palette.page, in: Capsule())
            .fixedSize()
            .dynamicTypeSize(.large)
            .transaction { $0.animation = nil }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

/// The opening's progress marks: accent for a current answer, critical for a failed read, faint for nothing to read
/// here, the track while waiting. The screen that shows them says the same in words to VoiceOver.
struct JarvisStepTicks: View {
    let statuses: [JarvisOpeningStepStatus]
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(spacing: 7) {
            ForEach(statuses.indices, id: \.self) { index in
                Capsule()
                    .fill(color(statuses[index]))
                    .frame(width: 32, height: 3)
            }
        }
        .accessibilityHidden(true)
    }

    private func color(_ status: JarvisOpeningStepStatus) -> Color {
        let palette = design.palette
        return switch status {
        // 20% ink: the reference's 13% track all but vanishes on a black backdrop.
        case .pending: palette.ink.opacity(0.2)
        case .fresh: palette.accent
        case .unavailable, .disabled: palette.inkFaint
        case .failed: palette.critical
        }
    }
}

enum JarvisGateTextRole {
    /// The opening's Ready line: 38 pt semibold.
    case display
    /// The page title: 30 pt semibold.
    case title
    /// A step heading: 19 pt semibold.
    case heading
    /// The counts under the Ready line: 17 pt medium, muted.
    case lead
    /// Body text: 14 pt, muted.
    case body
    /// The small print under the buttons: 12 pt, faint.
    case small
}

/// Centred text of the opening, gate and first-run pages (`.jv-pf h1`, `h2`, `p`, `small`).
struct JarvisGateText: View {
    let text: String
    var role: JarvisGateTextRole = .body
    @Environment(\.jarvisDesign) private var design

    init(_ text: String, _ role: JarvisGateTextRole = .body) {
        self.text = text
        self.role = role
    }

    var body: some View {
        let palette = design.palette
        Text(text)
            .font(JarvisFont.font(size: size, weight: weight))
            .tracking(role == .title || role == .display ? -0.6 : 0)
            .lineSpacing(role == .small ? 2 : 3)
            .foregroundStyle(color(palette))
            .multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(isHeading ? .isHeader : [])
    }

    private var isHeading: Bool { role == .display || role == .title || role == .heading }

    private var weight: JarvisFontWeight {
        isHeading ? .semibold : role == .lead ? .medium : .regular
    }

    private func color(_ palette: JarvisDesignPalette) -> Color {
        switch role {
        case .display, .title, .heading: palette.ink
        case .lead, .body: palette.inkMuted
        case .small: palette.inkFaint
        }
    }

    private var size: CGFloat {
        switch role {
        case .display: 38
        case .title: 30
        case .heading: 19
        case .lead: 17
        case .body: 14
        case .small: 12
        }
    }
}

enum JarvisLargeButtonRole {
    /// Accent fill, on-accent text.
    case primary
    /// Control fill, ink text.
    case plain
    /// No background, accent text: the skip.
    case text
    /// Critical fill, white text: the sheet's one action that sends work back.
    case destructive
}

/// The full-width button of the gate and first run (`.jv-pfbtn`): 48 pt tall with a 14 pt radius, low on the page.
/// `.text` is the borderless skip under it. `isBusy` shows the progress mark and ignores presses.
/// At accessibility text sizes the title wraps instead of being cut.
struct JarvisLargeButton: View {
    let title: String
    var role: JarvisLargeButtonRole = .primary
    var leading: AnyView?
    var isBusy = false
    var identifier = ""
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button {
            if !isBusy { action() }
        } label: {
            HStack(spacing: 9) {
                if isBusy {
                    JarvisProgressIndicator(controlSize: .small)
                } else if let leading {
                    leading.accessibilityHidden(true)
                }
                Text(title)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                    .minimumScaleFactor(0.8)
                    .multilineTextAlignment(.center)
            }
        }
        .buttonStyle(JarvisLargeButtonStyle(role: role))
        .accessibilityIdentifier(identifier)
        .accessibilityValue(isBusy ? title : "")
    }
}

struct JarvisLargeButtonStyle: ButtonStyle {
    let role: JarvisLargeButtonRole

    func makeBody(configuration: Configuration) -> some View {
        JarvisLargeButtonBody(configuration: configuration, role: role)
    }
}

private struct JarvisLargeButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let role: JarvisLargeButtonRole
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(14), style: .continuous)
        configuration.label
            .font(JarvisFont.font(size: role == .text ? 14.5 : 15.5, weight: role == .text ? .medium : .semibold))
            .foregroundStyle(ink)
            .frame(maxWidth: .infinity)
            .frame(minHeight: role == .text ? JarvisSwiftUITheme.baseline.size.touchTarget : 48)
            .background {
                switch role {
                case .primary:
                    shape.fill(palette.accent.mix(with: .white, by: configuration.isPressed ? 0.14 : 0))
                case .plain:
                    shape.fill(configuration.isPressed ? palette.fillSelected : palette.fillControl)
                case .destructive:
                    shape.fill(isEnabled ? palette.critical : palette.fillControl)
                case .text:
                    Color.clear
                }
            }
            .opacity(isEnabled ? (role == .text && configuration.isPressed ? 0.6 : 1) : 0.45)
            .contentShape(Rectangle())
    }

    private var ink: Color {
        switch role {
        case .primary: design.palette.onAccent
        case .plain: design.palette.ink
        case .text: design.palette.accentInk
        case .destructive: isEnabled ? .white : design.palette.inkFaint
        }
    }
}

/// A note on a gate or first-run page (`.jv-pfnote`): a bold line and a sentence. `isCritical` is the failed variant
/// (critical ring and icon); without it the note is quiet information. It says what went wrong in words; the button
/// under it says what to do.
struct JarvisNote: View {
    let title: String
    var message: String?
    var isCritical = false
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(14), style: .continuous)
        HStack(alignment: .top, spacing: 10) {
            if isCritical {
                Image(systemName: "exclamationmark.circle")
                    .font(JarvisFont.font(size: 17, weight: .medium))
                    .foregroundStyle(palette.critical)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(JarvisFont.font(size: 13, weight: .semibold)).foregroundStyle(palette.ink)
                if let message {
                    Text(message).font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            shape.fill(isCritical
                    ? JarvisSurfaceStyle(color: palette.critical.opacity(0.12), isSolid: true)
                    : JarvisSurfaceStyle(color: palette.surfaceRaised))
                .overlay { shape.strokeBorder(isCritical ? palette.critical.opacity(0.45) : palette.line, lineWidth: 1) }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The Face ID tile of the lock screen (`.jv-pfface`): 76 pt, a 2 pt accent ring and the Face ID glyph.
struct JarvisFaceTile: View {
    var label: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(22), style: .continuous)
        JarvisIcon(.faceID)
            .font(JarvisFont.font(size: 40))
            .foregroundStyle(palette.accentInk)
            .frame(width: 76, height: 76)
            .background { shape.strokeBorder(palette.accent, lineWidth: 2) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
    }
}

/// One line of a first-run list: an icon, a name and what it is for.
struct JarvisPermissionItem: Identifiable {
    let id: String
    let icon: JarvisIconName
    let title: String
    let note: String
}

/// The list of a first-run step (`.jv-pflist`): rows of an icon, a name and a short description in one raised card.
struct JarvisPermissionList: View {
    let items: [JarvisPermissionItem]
    var selection: ((String) -> Binding<Bool>)?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(16), style: .continuous)
        VStack(spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                if index > 0 { JarvisDivider() }
                let label = HStack(spacing: 11) {
                    JarvisIcon(item.icon)
                        .font(JarvisFont.font(size: 18))
                        .foregroundStyle(palette.inkMuted)
                        .frame(width: 24)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(item.title).font(JarvisFont.font(size: 14, weight: .semibold)).foregroundStyle(palette.ink)
                        Text(item.note).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                }
                Group {
                    if let selection {
                        Toggle(isOn: selection(item.id)) { label }
                            .toggleStyle(JarvisToggleStyle())
                            .accessibilityIdentifier("firstRun.notifications." + item.id)
                    } else {
                        label.accessibilityElement(children: .combine)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .frame(minHeight: 52)
            }
        }
        .background {
            shape.fill(JarvisSurfaceStyle(color: palette.surfaceRaised))
                .overlay { shape.strokeBorder(palette.line, lineWidth: 1) }
        }
        .clipShape(shape)
    }
}

/// The page of the gate and first run (`.jv-pf`): the flat page with its backdrop, a centred column of content and
/// the buttons low on the screen, where a thumb rests. Nothing to press sits at the top.
struct JarvisGatePage<Content: View, Actions: View>: View {
    /// Sign-in sits above centre: the spare height splits 0.7 over the content to 1 under it.
    let isRaised: Bool
    let content: Content
    let actions: Actions

    init(isRaised: Bool = false, @ViewBuilder content: () -> Content, @ViewBuilder actions: () -> Actions) {
        self.isRaised = isRaised
        self.content = content()
        self.actions = actions()
    }

    var body: some View {
        ZStack {
            JarvisScreenBackground()
            VStack(spacing: 0) {
                if isRaised {
                    spare(7)
                    content.frame(maxWidth: .infinity)
                    spare(10)
                } else {
                    content.frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                actions
            }
            .padding(.horizontal, 28)
            .padding(.bottom, 34)
            .ignoresSafeArea(edges: .bottom)
        }
    }

    /// Equal shares of the spare height only, so large text and error notes close them up first.
    private func spare(_ shares: Int) -> some View {
        ForEach(0..<shares, id: \.self) { _ in Spacer(minLength: 0) }
    }
}

// MARK: Date and time pickers

/// The one way a date or time picker opens on iPhone (#2436): a sheet from the bottom of the screen, within thumb
/// reach, at the picker's own natural size, so a month grid shows all seven columns and the time wheels show hours
/// and minutes in full. It is never a popover sized by the control that opened it. `content` is the picker and any
/// rows of its own; with `showsDone` a Done button under it closes the sheet (the picker writes as it changes).
struct JarvisPickerPanel<Content: View>: View {
    @Binding var isPresented: Bool
    var showsDone = true
    @ViewBuilder let content: Content

    @Environment(\.jarvisTheme) private var theme
    @State private var height: CGFloat = 0

    var body: some View {
        VStack(spacing: theme.spacing.medium) {
            content
                .frame(maxWidth: .infinity)
            if showsDone {
                HStack {
                    Spacer(minLength: 0)
                    Button("Done") { isPresented = false }
                        .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                        .accessibilityIdentifier("picker.done")
                }
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.top, theme.spacing.large)
        .padding(.bottom, theme.spacing.medium)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
        .frame(maxHeight: .infinity, alignment: .top)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("picker.sheet")
        .jarvisSheetChrome(detents: [height > 0 ? .height(height) : .medium], dragIndicator: .hidden)
    }
}

extension View {
    /// Presents a date or time picker the shared way (`JarvisPickerPanel`).
    func jarvisPickerSheet<Content: View>(
        isPresented: Binding<Bool>, showsDone: Bool = true, @ViewBuilder content: @escaping () -> Content
    ) -> some View {
        sheet(isPresented: isPresented) {
            JarvisPickerPanel(isPresented: isPresented, showsDone: showsDone, content: content)
        }
    }
}

// MARK: - Factory rows (ScreenPhoneFactory)

/// A 26 pt glyph tile at the start of a row.
struct JarvisIconTile: View {
    let systemImage: String
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        Image(systemName: systemImage)
            .font(JarvisFont.font(size: 13, weight: .medium))
            .foregroundStyle(palette.inkMuted)
            .frame(width: 26, height: 26)
            .background { shape.fill(palette.fillControl).overlay { shape.strokeBorder(palette.line, lineWidth: 1) } }
            .accessibilityHidden(true)
    }
}

/// One line of a breakdown that opens its share: glyph, name, a bar against the largest and the count.
struct JarvisBreakdownRow: View {
    let systemImage: String
    let title: String
    let count: Int
    /// The share of the largest line, 0 to 1.
    let share: Double
    let color: Color
    var identifier = ""
    var accessibilityTitle: String?
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @ScaledMetric(relativeTo: .caption) private var nameWidth: CGFloat = 56

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            HStack(spacing: 7) {
                Image(systemName: systemImage).font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkFaint).frame(width: 14)
                    .accessibilityHidden(true)
                Text(title).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkMuted)
                    .lineLimit(1).minimumScaleFactor(0.8)
                    .frame(width: nameWidth, alignment: .leading)
                Capsule().fill(palette.track)
                    .overlay(alignment: .leading) {
                        GeometryReader { proxy in
                            Capsule().fill(color).frame(width: proxy.size.width * min(max(share, 0), 1))
                        }
                    }
                    .frame(height: 5)
                Text(String(count)).font(JarvisFont.font(size: 12, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(palette.ink)
                    .frame(minWidth: 18, alignment: .trailing)
            }
            .padding(.horizontal, 4)
            .frame(minHeight: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityTitle ?? "\(count) \(title)")
        .accessibilityIdentifier(identifier)
    }
}

/// Where work is along its stages: a 5 pt dot each, red on the current one when it fails.
struct JarvisStagePips: View {
    let count: Int
    let current: Int
    var isFailing = false
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 3) {
            ForEach(0..<count, id: \.self) { index in
                if index > current {
                    Circle().fill(palette.track).overlay { Circle().strokeBorder(palette.lineStrong, lineWidth: 1) }
                } else {
                    Circle().fill(index == current && isFailing ? palette.critical : palette.accent)
                }
            }
            .frame(width: 5, height: 5)
        }
        .accessibilityHidden(true)
    }
}

/// A foldable group of a list: state dot, name, count and a chevron, without a panel around it.
struct JarvisListGroupHeader: View {
    let title: String
    let count: Int
    let tone: JarvisStatusDot.Tone
    let isExpanded: Bool
    var isDisabled = false
    var identifier = ""
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let palette = design.palette
        Button(action: action) {
            HStack(spacing: 8) {
                JarvisStatusDot(tone: tone)
                Text(title).jarvisType(.subheading).foregroundStyle(palette.ink)
                    .multilineTextAlignment(.leading)
                JarvisCount(count)
                Spacer(minLength: 0)
                Image(systemName: "chevron.down").font(JarvisFont.font(size: 11, weight: .semibold))
                    .foregroundStyle(palette.inkFaint)
                    .rotationEffect(.degrees(isExpanded ? 0 : -90))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, theme.spacing.xSmall)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .accessibilityIdentifier(identifier)
        .jarvisMotion(.fast, value: isExpanded)
    }
}
