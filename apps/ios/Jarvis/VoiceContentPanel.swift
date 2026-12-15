import JarvisCore
import SwiftUI
import UIKit
import WebKit

struct VoiceContentSlot: View {
    @ObservedObject var runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let maximumHeight: CGFloat
    /// True while real tool work is in flight, allowing windows that pre-dated the run to read as prior output.
    var allowsPreviousResult = false
    /// True while a window is on screen, so the stage can move the orb behind it.
    @Binding var isPresent: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var isExpanded: Bool
    /// The height a compact window needs (its content and the action row), so the stage closes up around it;
    /// nil when the window fills its slot (expanded or content that uses full height, such as an HTML app).
    @Binding var contentHeight: CGFloat?
    @State private var summarySizings: [String: VoiceWindowSizing] = [:]
    @State private var measuredPagerHeight: CGFloat = VoiceDesign.pagerHeight

    private var hasVisuals: Bool { runtime.voiceVisuals?.selectedID != nil }

    private var neededHeight: CGFloat? {
        VoiceWindowSizing.resolvedNeededHeight(
            selectedID: runtime.voiceVisuals?.selectedID,
            isExpanded: isExpanded,
            sizings: summarySizings,
            pagerHeight: Double(measuredPagerHeight)
        ).map { CGFloat($0) }
    }

    var body: some View {
        Group {
            if hasVisuals {
                VoiceVisualCarousel(
                    runtime: runtime,
                    language: language,
                    isExpanded: isExpanded,
                    allowsPreviousResult: allowsPreviousResult,
                    toggleExpanded: { setExpanded(!isExpanded) }
                )
                // A compact visual (such as an hourly chart or short text) fits tightly without a dead gap below it.
                .frame(height: isExpanded ? maximumHeight : min(maximumHeight, neededHeight ?? maximumHeight))
                .onPreferenceChange(VoiceSummarySizing.self) { summarySizings = $0 }
                .onPreferenceChange(VoicePagerHeight.self) { measuredPagerHeight = max(VoiceDesign.pagerHeight, $0) }
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
        }
        .jarvisAnimation(reduceMotion ? nil : VoiceScreenMetrics.panelMotion, value: hasVisuals)
        .onChange(of: neededHeight, initial: true) { _, height in contentHeight = height }
        .onChange(of: hasVisuals, initial: true) { _, visible in
            isPresent = visible
            if !visible {
                summarySizings = [:]
                measuredPagerHeight = VoiceDesign.pagerHeight
                setExpanded(false)
            }
#if DEBUG && targetEnvironment(simulator)
            if visible, ProcessInfo.processInfo.arguments.contains("--screenshot-voice-fullscreen") {
                setExpanded(true)
            }
#endif
        }
    }

    private func setExpanded(_ expanded: Bool) {
        var transaction = Transaction()
        transaction.disablesAnimations = reduceMotion
        withTransaction(transaction) { isExpanded = expanded }
    }
}

private struct VoiceSummarySizing: PreferenceKey {
    static var defaultValue: [String: VoiceWindowSizing] { [:] }
    static func reduce(value: inout [String: VoiceWindowSizing], nextValue: () -> [String: VoiceWindowSizing]) {
        VoiceWindowSizing.merge(&value, with: nextValue())
    }
}

private struct VoicePagerHeight: PreferenceKey {
    static var defaultValue: CGFloat { VoiceDesign.pagerHeight }
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

struct VoiceWindowBand: PreferenceKey {
    static let coordinateSpace = "sidebarReveal"
    static var defaultValue: ClosedRange<CGFloat>? { nil }
    static func reduce(value: inout ClosedRange<CGFloat>?, nextValue: () -> ClosedRange<CGFloat>?) {
        value = nextValue() ?? value
    }
}

private struct VoiceVisualCarousel: View {
    @ObservedObject var runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let isExpanded: Bool
    let allowsPreviousResult: Bool
    let toggleExpanded: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @State private var horizontalDrag: CGFloat = 0
    @State private var expandedChartValues: Set<String> = []

    private var entries: [PresentedWorkspaceView] { runtime.voiceVisuals?.entries ?? [] }
    private var selectedID: String? { runtime.voiceVisuals?.selectedID }
    private var selectedEntry: PresentedWorkspaceView? { entries.first { $0.id == selectedID } }
    private var inset: CGFloat { theme.spacing.large }

    private var showsValuesToggle: Bool {
        guard let selectedEntry, case .chart(let envelope) = selectedEntry.view else { return false }
        return !envelope.data.series.flatMap(\.points).isEmpty
    }

    private var selectedValuesExpanded: Bool {
        guard let selectedID else { return false }
        return expandedChartValues.contains(selectedID)
    }

    var body: some View {
        VStack(spacing: 0) {
            pages
            VoiceWindowPager(
                count: entries.count,
                selectedIndex: entries.firstIndex { $0.id == selectedID } ?? 0,
                secondaryTitle: showsValuesToggle ? text(selectedValuesExpanded ? .hideValues : .showValues) : nil,
                secondarySystemImage: selectedValuesExpanded ? "chevron.up" : "chevron.down",
                secondaryIdentifier: "voice.window.values",
                onSecondary: showsValuesToggle ? toggleSelectedValues : nil,
                closeTitle: text(.voicePanelClose),
                onClose: { runtime.closeSelectedVoiceVisual() }
            )
            .fixedSize(horizontal: false, vertical: true)
            .layoutPriority(1)
            .background {
                GeometryReader { proxy in
                    Color.clear.preference(key: VoicePagerHeight.self, value: ceil(proxy.size.height))
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAdjustableAction { direction in
            guard let index = entries.firstIndex(where: { $0.id == selectedID }) else { return }
            let next = index + (direction == .increment ? 1 : -1)
            if entries.indices.contains(next) { runtime.selectVoiceVisual(entries[next].id) }
        }
        .accessibilityAction(named: Text(text(isExpanded ? .voicePanelCollapse : .voicePanelExpand)), toggleExpanded)
        .accessibilityIdentifier("voice.panel")
    }

    private func toggleSelectedValues() {
        guard let selectedID else { return }
        if expandedChartValues.contains(selectedID) {
            expandedChartValues.remove(selectedID)
        } else {
            expandedChartValues.insert(selectedID)
        }
    }

    private func valuesBinding(for id: String) -> Binding<Bool> {
        Binding(
            get: { expandedChartValues.contains(id) },
            set: { expanded in
                if expanded { expandedChartValues.insert(id) }
                else { expandedChartValues.remove(id) }
            }
        )
    }

    /// The windows are frameless (no card, no border): content on the page, one in view, the others fading out as
    /// they pass. Swiping sideways pages; swiping up or down resizes.
    private var pages: some View {
        GeometryReader { geometry in
            let width = max(1, geometry.size.width)
            let stride = width
            let index = entries.firstIndex { $0.id == selectedID } ?? 0
            let frame = geometry.frame(in: .named(VoiceWindowBand.coordinateSpace))
            let drag = max(index == entries.count - 1 ? 0 : -stride,
                           min(index == 0 ? 0 : stride, horizontalDrag))

            ZStack(alignment: .leading) {
                ForEach(Array(entries.enumerated()), id: \.element.id) { position, visual in
                    if abs(position - index) <= 1 {
                        let distance = CGFloat(position - index) + drag / stride
                        let fraction = reduceMotion ? 0 : min(1, abs(distance))
                        page(visual, selected: position == index)
                            .frame(width: width, height: geometry.size.height)
                            .opacity(1 - Double(fraction))
                            .offset(x: distance * stride)
                    }
                }
            }
            .frame(width: geometry.size.width, height: geometry.size.height, alignment: .leading)
            .contentShape(Rectangle())
            .clipped()
            .jarvisAnimation(reduceMotion ? nil : VoiceScreenMetrics.panelMotion, value: selectedID)
            .gesture(VoiceWindowPan(
                canPage: entries.count > 1, isExpanded: isExpanded,
                drag: { horizontalDrag = $0 },
                finish: { projected in
                    let next = index + (projected < 0 ? 1 : -1)
                    JarvisMotion.animate(VoiceScreenMetrics.panelMotion, profileScale: theme.motion.scale,
                                         reduceMotion: reduceMotion) {
                        horizontalDrag = 0
                        if abs(projected) > stride * 0.2, entries.indices.contains(next) {
                            runtime.selectVoiceVisual(entries[next].id)
                        }
                    }
                },
                resize: toggleExpanded
            ))
            .preference(key: VoiceWindowBand.self, value: frame.minY...frame.maxY)
            .onChange(of: selectedID, initial: true) { _, id in
                guard let visual = entries.first(where: { $0.id == id }) else { return }
                AccessibilityNotification.Announcement(visual.view.workspaceTitle(language: language)).post()
            }
        }
    }

    private func page(_ visual: PresentedWorkspaceView, selected: Bool) -> some View {
        VoiceVisualPage(
            presented: visual,
            runtime: runtime,
            language: language,
            inset: inset,
            measuresSummary: !isExpanded && selected,
            isPreviousResult: allowsPreviousResult && (runtime.voiceVisuals?.isPreviousResult(visual) ?? false),
            chartValuesExpanded: valuesBinding(for: visual.id)
        )
        .overlay {
            if !selected {
                Color.clear.contentShape(Rectangle()).onTapGesture { runtime.selectVoiceVisual(visual.id) }
            }
        }
        .accessibilityHidden(!selected)
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}

/// Observe the same touch as the embedded scroll view, including WebKit and native charts.
private struct VoiceWindowPan: UIGestureRecognizerRepresentable {
    let canPage: Bool
    let isExpanded: Bool
    let drag: (CGFloat) -> Void
    let finish: (CGFloat) -> Void
    let resize: () -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = false
        pan.delegate = context.coordinator
        return pan
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let delta = pan.translation(in: pan.view?.window)
        let coordinator = context.coordinator
        switch pan.state {
        case .began:
            let velocity = pan.velocity(in: pan.view?.window)
            coordinator.horizontal = abs(velocity.x) > abs(velocity.y)
        case .changed where coordinator.horizontal && canPage:
            coordinator.whenWindowOwnsDrag { drag(delta.x) }
        case .ended where coordinator.horizontal && canPage:
            let projected = delta.x + pan.velocity(in: pan.view?.window).x * 0.15
            coordinator.whenWindowOwnsDrag { finish(projected) }
        case .ended where !coordinator.horizontal:
            let direction = VoiceVerticalSwipe(translation: CGSize(width: delta.x, height: delta.y),
                                               minimumDistance: VoiceScreenMetrics.voiceVerticalSwipeDistance)
            if (!isExpanded && coordinator.startedAtBottom && direction == .up)
                || (isExpanded && coordinator.startedAtTop && direction == .down) {
                coordinator.whenWindowOwnsDrag { resize() }
            }
        case .cancelled, .failed:
            coordinator.reset()
            finish(0)
        default:
            break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var horizontal = false
        var startedAtTop = true
        var startedAtBottom = true
        private var touchSequence = 0
        private var windowOwnsDrag: Bool? = true
        private var pendingAction: (() -> Void)?

        func reset() {
            touchSequence += 1
            windowOwnsDrag = true
            pendingAction = nil
        }

        func whenWindowOwnsDrag(_ action: @escaping () -> Void) {
            // A quick flick can end before WebKit answers. Keep only the latest update.
            if windowOwnsDrag == nil { pendingAction = action }
            else if windowOwnsDrag == true { action() }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            reset()
            startedAtTop = true
            startedAtBottom = true
            var view = touch.view
            while let child = view, child !== gestureRecognizer.view {
                if child is UIControl { return false }
                if let scroll = child as? UIScrollView {
                    if scroll.contentOffset.y > -scroll.adjustedContentInset.top + 1 { startedAtTop = false }
                    if scroll.isScrollEnabled {
                        let visibleHeight = scroll.bounds.height
                            - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom
                        let maxOffsetY = scroll.contentSize.height
                            + scroll.adjustedContentInset.bottom - scroll.bounds.height
                        if scroll.contentSize.height > visibleHeight + 1, scroll.contentOffset.y < maxOffsetY - 1 {
                            startedAtBottom = false
                        }
                    }
                    if scroll.isScrollEnabled && scroll.contentSize.width >
                        scroll.bounds.width - scroll.adjustedContentInset.left - scroll.adjustedContentInset.right + 1 {
                        return false
                    }
                }
                if let web = child as? WKWebView {
                    let point = touch.location(in: web)
                    let width = max(web.bounds.width, 1)
                    let topInset = max(0, -web.scrollView.contentOffset.y)
                    let sequence = touchSequence
                    windowOwnsDrag = nil
                    web.callAsyncJavaScript(Self.hitTest, arguments: [
                        "xFraction": point.x / width, "yFraction": (point.y - topInset) / width
                    ], in: nil, in: .defaultClient) { [weak self] result in
                        guard let self, sequence == self.touchSequence else { return }
                        self.windowOwnsDrag = (try? result.get()) as? Bool ?? false
                        let action = self.pendingAction
                        self.pendingAction = nil
                        if self.windowOwnsDrag == true { action?() }
                    }
                    return true
                }
                view = child.superview
            }
            return true
        }

        // Inspect only the starting point. Crossing a control boundary never transfers a drag.
        static let hitTest = """
        const width = window.visualViewport?.width ?? window.innerWidth;
        const x = xFraction * width, y = yFraction * width;
        let element = document.elementFromPoint(x, y);
        if (!element) return false;
        while (element.shadowRoot) {
            const inner = element.shadowRoot.elementFromPoint(x, y);
            if (!inner || inner === element) break;
            element = inner;
        }
        for (; element; element = element.parentElement ?? element.getRootNode().host) {
            if (element.matches('input,button,select,textarea,label,a[href],canvas,video,audio,summary,[draggable="true"],[role="slider"],[role="scrollbar"],[role="spinbutton"],[role="switch"],[role="button"],[role="tab"],[role="listbox"]') || element.isContentEditable) return false;
            const style = getComputedStyle(element);
            if (element.scrollWidth > element.clientWidth + 1 && /^(auto|scroll|overlay)$/.test(style.overflowX)) return false;
            if (style.touchAction === 'none' || /^(grab|grabbing|ew-resize|col-resize)$/.test(style.cursor)) return false;
        }
        return true;
        """

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            true
        }
    }
}

private struct VoiceVisualPage: View {
    let presented: PresentedWorkspaceView
    let runtime: WorkspaceRuntime
    let language: JarvisAppLanguage
    let inset: CGFloat
    let measuresSummary: Bool
    let isPreviousResult: Bool
    let chartValuesExpanded: Binding<Bool>

    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.openURL) private var openURL
    @State private var notice: String?

    private var fitsSummary: Bool {
        measuresSummary && VoiceWindowSizing.fitsCompactSummary(for: presented.view)
    }

    private var verticalInset: CGFloat {
        guard !usesWebScrolling else { return 0 }
        return dynamicTypeSize.isAccessibilitySize
            ? CGFloat(JarvisDesignTokens.Space.s2)
            : VoiceScreenMetrics.voicePanelEdgeInset
    }

    private var showsPreviousResultNote: Bool {
        isPreviousResult && presented.view.workspaceSource?.status != .running
    }

    private var title: String? {
        switch presented.view {
        case .htmlApp, .unknown, .unsupportedVersion: nil
        default: presented.view.workspaceTitle(language: language)
        }
    }

    var body: some View {
        GeometryReader { geometry in
            let height = max(JarvisSwiftUITheme.baseline.size.touchTarget, geometry.size.height)
            if usesWebScrolling {
                content(htmlHeight: height)
            } else {
                ScrollView { content(htmlHeight: height) }
                    .scrollBounceBehavior(.basedOnSize)
                    .accessibilityIdentifier("voice.panel.scroll")
            }
        }
        .onChange(of: presented.view) { _, _ in notice = nil }
    }

    private func content(htmlHeight: CGFloat) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: dynamicTypeSize.isAccessibilitySize ? .small : .medium) {
            if let title, !title.isEmpty {
                Text(title)
                    .font(JarvisFont.font(.heading, weight: .semibold))
                    .foregroundStyle(design.palette.ink)
                    .accessibilityAddTraits(.isHeader)
            }
            sourceNote
            GeneratedViewContent(
                view: presented.view,
                runtime: runtime,
                language: language,
                previewImage: nil,
                voiceHTMLHeight: htmlHeight,
                chartValuesExpanded: chartValuesExpanded,
                onAction: { notice = performGeneratedViewAction($0, runtime: runtime, language: language, openURL: openURL) }
            )
            .opacity(showsPreviousResultNote ? VoiceDesign.previousWindowOpacity : 1)
            .jarvisMotion(.fast, value: showsPreviousResultNote)
            if let notice {
                Text(notice)
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(design.palette.inkMuted)
                    .accessibilityAddTraits(.updatesFrequently)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, inset)
        .padding(.vertical, verticalInset)
        .background {
            if fitsSummary {
                GeometryReader { proxy in
                    Color.clear.preference(
                        key: VoiceSummarySizing.self,
                        value: [presented.id: .fit(Double(ceil(proxy.size.height)))]
                    )
                }
            } else if measuresSummary {
                Color.clear.preference(key: VoiceSummarySizing.self, value: [presented.id: .fill])
            }
        }
    }

    private var usesWebScrolling: Bool {
        if case .htmlApp = presented.view { return true }
        return false
    }

    @ViewBuilder
    private var sourceNote: some View {
        let source = presented.view.workspaceSource
        switch source?.status {
        case .running:
            JarvisProgressIndicator(title: Text(text(.voicePanelUpdating)), controlSize: .small)
        case .partial:
            Label(source?.reason ?? text(.voicePanelPartial), systemImage: "exclamationmark.triangle")
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(design.palette.inkMuted)
        case .unavailable:
            Label(source?.reason ?? text(.voicePanelUnavailable), systemImage: "exclamationmark.circle")
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(design.palette.inkMuted)
        case .complete, nil:
            if showsPreviousResultNote {
                Text(text(.voicePanelPreviousResult))
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityIdentifier("voice.panel.previous")
            }
        }
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }
}
