import JarvisCore
import SwiftUI
import UIKit

// The swipe of a task row as ScreenPhoneTasks draws it (`.jv-pswipe`): small label pills under the row, and a swipe
// all the way across does the action nearest the edge. The shared `jarvisSwipeRow` draws glass circles and cannot
// swipe through, so the Tasks page has its own until the shared row grows both.

struct JarvisTaskSwipeAction: Identifiable {
    enum Tone { case plain, positive, critical }

    let id: String
    let title: String
    let systemImage: String
    var tone = Tone.plain
    let perform: () -> Void
}

extension View {
    /// `leading` opens from the left edge with its first action at the edge; `trailing` opens from the right edge
    /// with its last action at the edge. A full swipe does the one at the edge. With `commitsAt` nothing rests open:
    /// releasing past that distance, or a fling, does the edge action and anything less springs back.
    func jarvisTaskSwipe(
        leading: [JarvisTaskSwipeAction], trailing: [JarvisTaskSwipeAction], isEnabled: Bool = true,
        commitsAt: CGFloat? = nil
    ) -> some View {
        modifier(JarvisTaskSwipe(leading: leading, trailing: trailing, isEnabled: isEnabled, commitsAt: commitsAt))
    }
}

private struct JarvisTaskSwipe: ViewModifier {
    let leading: [JarvisTaskSwipeAction]
    let trailing: [JarvisTaskSwipeAction]
    let isEnabled: Bool
    let commitsAt: CGFloat?

    @Environment(\.jarvisOpenSwipeRow) private var openRow
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @State private var id = UUID()
    @State private var localReveal = JarvisSwipeReveal.closed
    @State private var dragOrigin: JarvisSwipeReveal?
    @State private var translation: CGFloat = 0
    @State private var rowWidth: CGFloat = 0

    private var direction: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    private var reveal: JarvisSwipeReveal {
        guard let openRow else { return localReveal }
        guard let open = openRow.wrappedValue, open.id == id else { return .closed }
        return open.reveal
    }
    private var leadingWidth: CGFloat { trayWidth(leading.count) }
    private var trailingWidth: CGFloat { trayWidth(trailing.count) }

    /// Where the row is: held at a tray's width, or dragged as far across as the row is wide.
    private var position: CGFloat {
        let origin: CGFloat
        switch dragOrigin ?? reveal {
        case .closed: origin = 0
        case .leading: origin = leadingWidth
        case .trailing: origin = -trailingWidth
        }
        let furthest = commitsAt == nil ? rowWidth : rowWidth * JarvisTaskMetrics.commitReach
        let furthestRight = leading.isEmpty ? 0 : furthest
        let furthestLeft = trailing.isEmpty ? 0 : -furthest
        return min(furthestRight, max(furthestLeft, origin + translation))
    }

    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self, of: { $0.size.width }, action: { rowWidth = $0 })
            .overlay {
                if reveal != .closed {
                    Color.clear.contentShape(Rectangle()).onTapGesture { close() }.accessibilityHidden(true)
                }
            }
            .offset(x: position * direction)
            .overlay(alignment: .leading) {
                tray(leading, width: max(0, position), side: .leading, revealed: .leading)
            }
            .overlay(alignment: .trailing) {
                tray(trailing, width: max(0, -position), side: .trailing, revealed: .trailing)
            }
            .clipped()
            .contentShape(Rectangle())
            .gesture(JarvisTaskSwipePan(
                isEnabled: isEnabled, opensRight: direction > 0 ? !leading.isEmpty : !trailing.isEmpty,
                opensLeft: direction > 0 ? !trailing.isEmpty : !leading.isEmpty, canClose: reveal != .closed,
                onBegin: begin, onMove: { translation = $0 * direction }, onEnd: finish, onCancel: cancel
            ))
            .accessibilityElement(children: .contain)
            .accessibilityActions {
                if isEnabled && reveal == .closed {
                    ForEach(leading + trailing) { action in
                        Button(action.title) { activate(action) }
                    }
                }
            }
            .onChange(of: isEnabled) { _, enabled in if !enabled { close() } }
            .onDisappear {
                if reveal != .closed || dragOrigin != nil { close() }
            }
    }

    private func trayWidth(_ count: Int) -> CGFloat {
        count == 0 ? 0 : CGFloat(count) * JarvisTaskMetrics.swipeButtonWidth + 2 * JarvisTaskMetrics.swipeTrayPadding
    }

    // MARK: Tray

    @ViewBuilder private func tray(
        _ actions: [JarvisTaskSwipeAction], width: CGFloat, side: Alignment, revealed: JarvisSwipeReveal
    ) -> some View {
        if width > 0 {
            let interactive = isEnabled && reveal == revealed && dragOrigin == nil
            HStack(spacing: 0) {
                ForEach(actions) { action in
                    button(action)
                }
            }
            .padding(.horizontal, JarvisTaskMetrics.swipeTrayPadding)
            .fixedSize(horizontal: true, vertical: false)
            .frame(width: width, alignment: commitsAt == nil ? side : .center)
            .frame(maxHeight: .infinity)
            .clipped()
            .allowsHitTesting(interactive)
            .accessibilityHidden(!interactive)
        }
    }

    @ViewBuilder private func button(_ action: JarvisTaskSwipeAction) -> some View {
        if let commitsAt {
            commitPill(action, progress: min(abs(position) / (commitsAt * 0.8), 1), isArmed: abs(position) >= commitsAt)
        } else {
            trayButton(action)
        }
    }

    /// The pill of a commit swipe grows with the drag and fills once releasing would act.
    private func commitPill(_ action: JarvisTaskSwipeAction, progress: CGFloat, isArmed: Bool) -> some View {
        let palette = design.palette
        let tint = action.tone == .critical ? palette.critical : palette.positive
        return VStack(spacing: JarvisTaskMetrics.swipeCaptionGap) {
            Image(systemName: action.systemImage)
                .font(JarvisFont.font(size: JarvisTaskMetrics.commitIcon, weight: .semibold))
                .foregroundStyle(isArmed ? palette.page : palette.ink)
                .frame(width: isArmed ? JarvisTaskMetrics.commitArmedWidth : JarvisTaskMetrics.commitPillWidth,
                       height: JarvisTaskMetrics.commitPillHeight)
                .background { Capsule().fill(isArmed ? tint : palette.surfaceRaised) }
                .overlay { Capsule().strokeBorder(isArmed ? tint : palette.lineStrong, lineWidth: 1) }
                .scaleEffect(0.55 + 0.45 * progress)
            Text(action.title)
                .font(JarvisFont.font(size: JarvisTaskMetrics.swipeCaption, weight: .medium))
                .foregroundStyle(isArmed ? tint : palette.inkFaint)
                .lineLimit(1)
        }
        .opacity(progress)
        .jarvisMotion(.fast, value: isArmed)
    }

    private func trayButton(_ action: JarvisTaskSwipeAction) -> some View {
        let palette = design.palette
        let tint: Color? = switch action.tone {
        case .plain: nil
        case .positive: palette.positive
        case .critical: palette.critical
        }
        let fill: Color = tint?.opacity(0.22) ?? palette.surfaceRaised
        let stroke: Color = tint?.opacity(0.45) ?? palette.lineStrong
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        return Button { activate(action) } label: {
            VStack(spacing: JarvisTaskMetrics.swipeCaptionGap) {
                Image(systemName: action.systemImage)
                    .font(JarvisFont.font(size: JarvisTaskMetrics.swipeIcon, weight: .semibold))
                    .foregroundStyle(tint ?? palette.ink)
                    .frame(width: JarvisTaskMetrics.swipePillWidth, height: JarvisTaskMetrics.swipePillHeight)
                    .background { shape.fill(JarvisSurfaceStyle(color: fill, isSolid: tint != nil)) }
                    .overlay { shape.strokeBorder(stroke, lineWidth: 1) }
                Text(action.title)
                    .font(JarvisFont.font(size: JarvisTaskMetrics.swipeCaption, weight: .medium))
                    .foregroundStyle(palette.inkMuted)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(width: JarvisTaskMetrics.swipeButtonWidth)
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(action.id)
    }

    // MARK: Gesture

    private func begin() {
        dragOrigin = reveal
        if let openRow, let open = openRow.wrappedValue, open.id != id {
            openRow.wrappedValue = nil
        }
    }

    private func finish(_ delta: CGFloat, velocity: CGFloat) {
        guard let origin = dragOrigin, isEnabled else { cancel(); return }
        translation = delta * direction
        let moved = position
        if let commitsAt {
            let fling = velocity * direction
            settle(.closed)
            if moved >= commitsAt || (moved > 40 && fling > JarvisTaskMetrics.flingSpeed), let action = leading.first {
                action.perform()
            } else if -moved >= commitsAt || (moved < -40 && fling < -JarvisTaskMetrics.flingSpeed),
                      let action = trailing.last {
                action.perform()
            }
            return
        }
        let full = rowWidth * JarvisTaskMetrics.fullSwipeShare
        if rowWidth > 0, moved >= full, let action = leading.first {
            activate(action)
        } else if rowWidth > 0, -moved >= full, let action = trailing.last {
            activate(action)
        } else {
            settle(origin.settled(leadingWidth: Double(leadingWidth), trailingWidth: Double(trailingWidth),
                                  translation: Double(translation)))
        }
    }

    private func cancel() { settle(reveal) }
    private func close() { settle(.closed) }

    private func settle(_ target: JarvisSwipeReveal) {
        JarvisMotion.animate(.snappy, profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
            if let openRow {
                if target != .closed {
                    openRow.wrappedValue = JarvisOpenSwipeRow(id: id, reveal: target)
                } else if openRow.wrappedValue?.id == id {
                    openRow.wrappedValue = nil
                }
            } else {
                localReveal = target
            }
            dragOrigin = nil
            translation = 0
        }
    }

    private func activate(_ action: JarvisTaskSwipeAction) {
        guard isEnabled else { return }
        close()
        action.perform()
    }
}

/// Reject vertical pans before recognition so the surrounding ScrollView owns scrolling.
private struct JarvisTaskSwipePan: UIGestureRecognizerRepresentable {
    let isEnabled: Bool
    let opensRight: Bool
    let opensLeft: Bool
    let canClose: Bool
    let onBegin: () -> Void
    let onMove: (CGFloat) -> Void
    let onEnd: (_ delta: CGFloat, _ velocity: CGFloat) -> Void
    let onCancel: () -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.cancelsTouchesInView = true
        pan.delegate = context.coordinator
        updateUIGestureRecognizer(pan, context: context)
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        context.coordinator.opensRight = opensRight || canClose
        context.coordinator.opensLeft = opensLeft || canClose
        pan.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        let delta = pan.translation(in: pan.view?.window).x
        switch pan.state {
        case .began:
            onBegin()
            onMove(delta)
        case .changed: onMove(delta)
        case .ended: onEnd(delta, pan.velocity(in: pan.view?.window).x)
        case .cancelled, .failed: onCancel()
        default: break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var opensRight = false
        var opensLeft = false

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view?.window)
            return abs(velocity.x) > abs(velocity.y) * 1.2 && (velocity.x > 0 ? opensRight : opensLeft)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard let window = touch.window else { return true }
            let x = touch.location(in: window).x
            let inset = CGFloat(JarvisSidebarGesturePolicy.edgeWidth)
            return x > inset && x < window.bounds.width - inset
        }
    }
}
