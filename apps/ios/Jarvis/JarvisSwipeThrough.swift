import JarvisCore
import SwiftUI
import UIKit

// The swipe-through row of the approved Mail design: a round pill with its label under, nothing drawn around it, that
// changes as the finger passes each distance and lets the row fly out when the action removes it. Also the
// finger-following swipe back from the left edge for a page drawn over its list.

private enum JarvisSwipeThroughMetrics {
    static let pillWidth: CGFloat = 46
    static let pillHeight: CGFloat = 36
    /// The stretched pill keeps this much of the revealed space free.
    static let stretchInset: CGFloat = 24
    static let glyph: CGFloat = 18
    static let caption: CGFloat = 11
    static let spacing: CGFloat = 3
    /// The pill grows in between these amounts of travel.
    static let appearFrom: CGFloat = 18
    static let appearOver: CGFloat = 50
    static let smallest: CGFloat = 0.55
    static let flyDuration: TimeInterval = 0.22
    static let popScale: CGFloat = 1.2
    static let popDuration: TimeInterval = 0.14
    static let restingFill: Double = 0.8
}

/// What the swipe draws at one offset.
struct JarvisSwipeStage: Equatable {
    enum Tone: Equatable { case plain, accent, ink, critical }
    let title: String
    let systemImage: String
    /// Not `plain` once letting go would act.
    var tone: Tone = .plain
    /// The long stage stretches the pill across the row.
    var isStretched = false
}

enum JarvisSwipeRelease {
    case stay
    /// Act and spring back.
    case perform(() -> Void)
    /// Fly out, then act.
    case flyOut(() -> Void)
}

extension View {
    /// A horizontal swipe-through. `offset` shapes the finger's travel, `stage` draws it and `release` decides it.
    func jarvisSwipeThrough(
        isEnabled: Bool,
        offset: @escaping (CGFloat) -> CGFloat,
        stage: @escaping (CGFloat) -> JarvisSwipeStage?,
        release: @escaping (_ offset: CGFloat, _ velocity: CGFloat) -> JarvisSwipeRelease
    ) -> some View {
        modifier(JarvisSwipeThrough(isEnabled: isEnabled, shape: offset, stage: stage, release: release))
    }

    /// Follows a swipe from the left edge and says how far it went when the finger lifts.
    func jarvisEdgeDrag(isEnabled: Bool, onChange: @escaping (CGFloat) -> Void,
                        onEnd: @escaping (_ offset: CGFloat, _ velocity: CGFloat) -> Void) -> some View {
        gesture(JarvisEdgePan(isEnabled: isEnabled, onChange: onChange, onEnd: onEnd))
    }
}

private struct JarvisSwipeThrough: ViewModifier {
    let isEnabled: Bool
    let shape: (CGFloat) -> CGFloat
    let stage: (CGFloat) -> JarvisSwipeStage?
    let release: (CGFloat, CGFloat) -> JarvisSwipeRelease

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var offset: CGFloat = 0
    @State private var width: CGFloat = 0
    @State private var armed: JarvisSwipeStage.Tone = .plain

    func body(content: Content) -> some View {
        content
            .offset(x: offset)
            .onGeometryChange(for: CGFloat.self, of: { $0.size.width }, action: { width = $0 })
            .overlay(alignment: offset > 0 ? .leading : .trailing) {
                if offset != 0, let current = stage(offset) { pill(current) }
            }
            .clipped()
            .gesture(JarvisSwipeThroughPan(isEnabled: isEnabled, onMove: move, onEnd: finish, onCancel: { settle() }))
            .jarvisHaptics(.impact(weight: .medium), trigger: armed) { old, new in new != .plain && new != old }
            .onChange(of: isEnabled) { _, enabled in if !enabled { settle() } }
    }

    private func pill(_ current: JarvisSwipeStage) -> some View {
        let travel = abs(offset)
        let progress = min(1, max(0, (travel - JarvisSwipeThroughMetrics.appearFrom) / JarvisSwipeThroughMetrics.appearOver))
        let scale = JarvisSwipeThroughMetrics.smallest + (1 - JarvisSwipeThroughMetrics.smallest) * progress
        let pillWidth = current.isStretched
            ? max(JarvisSwipeThroughMetrics.pillWidth, travel - JarvisSwipeThroughMetrics.stretchInset)
            : JarvisSwipeThroughMetrics.pillWidth
        let palette = design.palette
        let fill: Color = switch current.tone {
        case .plain: palette.surfaceRaised.opacity(JarvisSwipeThroughMetrics.restingFill)
        case .accent: palette.accent
        case .ink: palette.ink
        case .critical: palette.critical
        }
        let icon: Color = switch current.tone {
        case .plain: palette.ink
        case .accent: palette.onAccent
        case .ink: palette.page
        case .critical: .white
        }
        let label: Color = switch current.tone {
        case .plain: palette.inkFaint
        case .accent: palette.accentInk
        case .ink: palette.ink
        case .critical: palette.critical
        }
        return VStack(spacing: JarvisSwipeThroughMetrics.spacing) {
            Image(systemName: current.systemImage)
                .font(JarvisFont.glyph(size: JarvisSwipeThroughMetrics.glyph, weight: .medium))
                .foregroundStyle(icon)
                .contentTransition(.symbolEffect(.replace))
                .frame(width: pillWidth, height: JarvisSwipeThroughMetrics.pillHeight)
                .background(fill, in: Capsule())
                .overlay { if current.tone == .plain { Capsule().strokeBorder(palette.lineStrong, lineWidth: 1) } }
                .keyframeAnimator(initialValue: CGFloat(1), trigger: reduceMotion ? .plain : armed) { view, value in
                    view.scaleEffect(value)
                } keyframes: { _ in
                    KeyframeTrack {
                        CubicKeyframe(JarvisSwipeThroughMetrics.popScale, duration: JarvisSwipeThroughMetrics.popDuration)
                        CubicKeyframe(1, duration: JarvisSwipeThroughMetrics.popDuration)
                    }
                }
            Text(current.title)
                .font(JarvisFont.font(size: JarvisSwipeThroughMetrics.caption, weight: .medium))
                .foregroundStyle(label)
                .lineLimit(1)
                .fixedSize()
        }
        .scaleEffect(scale)
        .opacity(progress)
        .frame(width: travel)
        .frame(maxHeight: .infinity)
        .clipped()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func move(_ translation: CGFloat) {
        offset = shape(translation)
        armed = stage(offset)?.tone ?? .plain
    }

    private func finish(_ translation: CGFloat, _ velocity: CGFloat) {
        offset = shape(translation)
        switch release(offset, velocity) {
        case .stay:
            settle()
        case .perform(let action):
            settle()
            action()
        case .flyOut(let action):
            let duration = JarvisMotion.duration(JarvisSwipeThroughMetrics.flyDuration,
                                                 profileScale: theme.motion.scale, reduceMotion: reduceMotion)
            guard let duration else {
                action()
                offset = 0
                armed = .plain
                return
            }
            JarvisMotion.animate(.easeIn(duration: JarvisSwipeThroughMetrics.flyDuration),
                                 profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
                offset = offset < 0 ? -width : width
            }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(duration))
                action()
                // A row that stays (starred, labelled) slides back; one that left is already gone.
                settle()
            }
        }
    }

    private func settle() {
        JarvisMotion.animate(.snappy, profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
            offset = 0
        }
        armed = .plain
    }
}

/// Only clearly horizontal pans away from the screen edges start, so the list still scrolls and edge swipes work.
/// Swipe rows and the Home briefing card page with it.
struct JarvisSwipeThroughPan: UIGestureRecognizerRepresentable {
    let isEnabled: Bool
    let onMove: (CGFloat) -> Void
    let onEnd: (CGFloat, CGFloat) -> Void
    let onCancel: () -> Void
    /// Any finger that lands, also one that never swipes.
    var onTouch: () -> Void = {}

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        updateUIGestureRecognizer(pan, context: context)
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        context.coordinator.onTouch = onTouch
        pan.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let delta = pan.translation(in: pan.view?.window).x
        switch pan.state {
        case .began, .changed: onMove(delta)
        case .ended: onEnd(delta, pan.velocity(in: pan.view?.window).x)
        case .cancelled, .failed: onCancel()
        default: break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var onTouch: () -> Void = {}

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view?.window)
            return abs(velocity.x) > abs(velocity.y) * 1.2
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            onTouch()
            guard let window = touch.window else { return true }
            let x = touch.location(in: window).x
            let inset = CGFloat(JarvisSidebarGesturePolicy.edgeWidth)
            return x > inset && x < window.bounds.width - inset
        }
    }
}

private struct JarvisEdgePan: UIGestureRecognizerRepresentable {
    let isEnabled: Bool
    let onChange: (CGFloat) -> Void
    let onEnd: (CGFloat, CGFloat) -> Void

    func makeUIGestureRecognizer(context: Context) -> UIScreenEdgePanGestureRecognizer {
        let pan = UIScreenEdgePanGestureRecognizer()
        pan.edges = .left
        pan.isEnabled = isEnabled
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIScreenEdgePanGestureRecognizer, context: Context) {
        pan.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ pan: UIScreenEdgePanGestureRecognizer, context: Context) {
        let delta = max(0, pan.translation(in: pan.view?.window).x)
        switch pan.state {
        case .began, .changed: onChange(delta)
        case .ended: onEnd(delta, pan.velocity(in: pan.view?.window).x)
        case .cancelled, .failed: onEnd(0, 0)
        default: break
        }
    }
}
