import JarvisCore
import SwiftUI
import UIKit

struct JarvisSwipeAction: Identifiable {
    let id: String
    let title: String
    let systemImage: String
    var isDestructive = false
    var accessibilityTitle: String?
    let perform: () -> Void

    var spokenTitle: String { accessibilityTitle ?? title }
}

struct JarvisOpenSwipeRow: Equatable {
    let id: UUID
    let reveal: JarvisSwipeReveal
}

extension EnvironmentValues {
    @Entry var jarvisOpenSwipeRow: Binding<JarvisOpenSwipeRow?>? = nil
}

extension View {
    @ViewBuilder func jarvisSwipeRow(
        leading: [JarvisSwipeAction] = [], trailing: [JarvisSwipeAction] = [], isEnabled: Bool = true
    ) -> some View {
        if leading.isEmpty && trailing.isEmpty {
            self
        } else {
            modifier(JarvisSwipeRow(leading: leading, trailing: trailing, isEnabled: isEnabled))
        }
    }
}

private struct JarvisSwipeRow: ViewModifier {
    let leading: [JarvisSwipeAction]
    let trailing: [JarvisSwipeAction]
    let isEnabled: Bool

    @Environment(\.jarvisOpenSwipeRow) private var openRow
    @Environment(\.layoutDirection) private var layoutDirection
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .caption2) private var actionWidth: CGFloat = 66
    @ScaledMetric(relativeTo: .caption2) private var labelHeight: CGFloat = 14
    @State private var id = UUID()
    @State private var localReveal = JarvisSwipeReveal.closed
    @State private var dragOrigin: JarvisSwipeReveal?
    @State private var translation: CGFloat = 0

    private let iconDiameter: CGFloat = 32
    private let actionSpacing: CGFloat = 6
    private let captionSpacing: CGFloat = 2
    private var buttonWidth: CGFloat { min(actionWidth, 100) }
    private var direction: CGFloat { layoutDirection == .rightToLeft ? -1 : 1 }
    private var reveal: JarvisSwipeReveal {
        guard let openRow else { return localReveal }
        guard let open = openRow.wrappedValue, open.id == id else { return .closed }
        return open.reveal
    }
    private var leadingWidth: Double { trayWidth(leading.count) }
    private var trailingWidth: Double { trayWidth(trailing.count) }
    private var position: CGFloat {
        CGFloat((dragOrigin ?? reveal).offset(leadingWidth: leadingWidth, trailingWidth: trailingWidth,
                                              translation: Double(translation)))
    }

    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, minHeight: minimumRowHeight, alignment: .leading)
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
            .gesture(JarvisSwipePan(
                isEnabled: isEnabled, opensRight: direction > 0 ? leadingWidth > 0 : trailingWidth > 0,
                opensLeft: direction > 0 ? trailingWidth > 0 : leadingWidth > 0, canClose: reveal != .closed,
                onBegin: begin, onMove: { translation = $0 * direction }, onEnd: finish, onCancel: cancel
            ))
            .accessibilityElement(children: .contain)
            .accessibilityActions {
                if isEnabled && reveal == .closed {
                    ForEach(leading + trailing) { action in
                        Button(action.spokenTitle) { activate(action) }
                    }
                }
            }
            .onChange(of: isEnabled) { _, enabled in if !enabled { close() } }
            .onDisappear {
                if reveal != .closed || dragOrigin != nil { close() }
            }
    }

    private var minimumRowHeight: CGFloat {
        iconDiameter + captionSpacing + labelHeight * (dynamicTypeSize.isAccessibilitySize ? 2 : 1) + 6
    }

    private func trayWidth(_ count: Int) -> Double {
        Double(CGFloat(count) * buttonWidth + CGFloat(max(count - 1, 0)) * actionSpacing)
    }

    @ViewBuilder private func tray(
        _ actions: [JarvisSwipeAction], width: CGFloat, side: Alignment, revealed: JarvisSwipeReveal
    ) -> some View {
        if width > 0 {
            let interactive = isEnabled && reveal == revealed && dragOrigin == nil
            HStack(spacing: actionSpacing) {
                ForEach(actions) { action in
                    Button(role: action.isDestructive ? .destructive : nil) { activate(action) } label: {
                        VStack(spacing: captionSpacing) {
                            Image(systemName: action.systemImage)
                                .font(.subheadline.weight(.semibold))
                            .foregroundStyle(action.isDestructive ? JarvisStatusRole.destructive.color : JarvisPalette.shared.primaryColor)
                                .frame(width: iconDiameter, height: iconDiameter)
                                .jarvisGlassSurface(in: Circle())
                            Text(action.title)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Color.primary)
                                .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                                .minimumScaleFactor(0.8)
                                .multilineTextAlignment(.center)
                        }
                        .frame(width: buttonWidth, height: minimumRowHeight)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(action.id)
                    .accessibilityLabel(action.spokenTitle)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .frame(width: width, alignment: side)
            .clipped()
            .allowsHitTesting(interactive)
            .accessibilityHidden(!interactive)
        }
    }

    private func begin() {
        dragOrigin = reveal
        if let openRow, let open = openRow.wrappedValue, open.id != id {
            openRow.wrappedValue = nil
        }
    }

    private func finish(_ delta: CGFloat) {
        guard let origin = dragOrigin, isEnabled else { cancel(); return }
        let target = origin.settled(leadingWidth: leadingWidth, trailingWidth: trailingWidth,
                                    translation: Double(delta * direction))
        settle(target)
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

    private func activate(_ action: JarvisSwipeAction) {
        guard isEnabled else { return }
        close()
        action.perform()
    }
}

/// Reject vertical pans before recognition so the surrounding ScrollView or List owns scrolling.
private struct JarvisSwipePan: UIGestureRecognizerRepresentable {
    let isEnabled: Bool
    let opensRight: Bool
    let opensLeft: Bool
    let canClose: Bool
    let onBegin: () -> Void
    let onMove: (CGFloat) -> Void
    let onEnd: (CGFloat) -> Void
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
        case .ended: onEnd(delta)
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
            let inset = JarvisDesignTokens.sidebarEdgeGestureWidth
            return x > inset && x < window.bounds.width - inset
        }
    }
}
