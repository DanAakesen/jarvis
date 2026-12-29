import JarvisCore
import SwiftUI

/// The one sideways swipe of the Calendar (#2436): Agenda, the day view and Month page by their period (`model.shift`:
/// a week in Agenda, the five days shown in the day view (#2455), a month in Month). The view follows the finger, then settles on the next or previous
/// period or springs back. Reduce Motion: nothing follows the finger and the period changes on release.
///
/// It decides its direction on the first movement and only a mostly sideways drag pages, so vertical scrolling is left
/// alone; it stands aside while an event is moved, a slot is held or the editor is open
/// (`model.isHandlingEvent`, `model.editor`). The navigation wheel and dock sit outside it. The previous and next
/// controls in the header stay.
///
/// A swipe that is cut off without ending (an event drag taking over, a call, the app leaving the foreground, a sheet)
/// never leaves the view shifted: `isDragging` is gesture state, so it falls back by itself when the gesture stops for
/// any reason, and the view then springs back unless `onEnded` already handled the release (#2449). Becoming blocked
/// and leaving the active scene phase spring it back as well.
struct JarvisCalendarPaging: ViewModifier {
    let model: JarvisCalendarModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @GestureState private var isDragging = false
    @State private var offset: CGFloat = 0
    @State private var width: CGFloat = 0
    @State private var isSideways: Bool?
    /// Changes when the view settles, so only the settle is animated and the drag follows the finger exactly.
    @State private var settle = 0

    private var isBlocked: Bool { model.isHandlingEvent || model.editor != nil }

    func body(content: Content) -> some View {
        content
            .offset(x: offset)
            .jarvisMotion(.base, value: settle)
            // Clipped at the sides only (#2455): the views' scroll content reaches the bottom of the screen and
            // scrolls on under the floating bar and the navigation, behind the shared bottom backdrop, like every
            // page. A full clip cut it at the bar and left a solid band of page colour behind the bar and the dock.
            .clipShape(JarvisSidewaysClip())
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .simultaneousGesture(drag, including: isBlocked ? .subviews : .all)
            .onChange(of: isDragging) { _, dragging in
                // On the next turn, so a normal release has certainly run `onEnded` and paged first.
                if !dragging { Task { @MainActor in cancel() } }
            }
            .onChange(of: isBlocked) { _, blocked in
                if blocked { cancel() }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { cancel() }
            }
    }

    private var drag: some Gesture {
        DragGesture(minimumDistance: theme.spacing.large)
            .updating($isDragging) { _, dragging, _ in dragging = true }
            .onChanged { value in
                let move = value.translation
                if isSideways == nil {
                    isSideways = abs(move.width) > abs(move.height) * JarvisCalendarMetrics.pagingAxisRatio
                }
                guard isSideways == true, !isBlocked, !reduceMotion else { return }
                offset = move.width
            }
            .onEnded { value in
                defer { isSideways = nil }
                guard isSideways == true, !isBlocked else { return settleBack() }
                let move = value.translation.width
                let flung = value.predictedEndTranslation.width
                let reach = max(1, width) * JarvisCalendarMetrics.pagingCommitShare
                guard abs(move) > reach || abs(flung) > reach * 2 else { return settleBack() }
                let step = (abs(move) > reach ? move : flung) < 0 ? 1 : -1
                page(by: step, from: move)
            }
    }

    /// Shows the next (`step` 1) or previous period: it enters from the side the finger pushed toward and settles.
    private func page(by step: Int, from move: CGFloat) {
        model.shift(by: step)
        guard !reduceMotion else { return settleBack() }
        // The new period starts where the neighbour would have been under the finger, then slides into place.
        offset = move + CGFloat(step) * width
        Task { @MainActor in
            // One frame later, so the jump to the side is drawn without animation before the settle.
            try? await Task.sleep(for: .milliseconds(JarvisCalendarMetrics.pagingEntryDelayMilliseconds))
            settleBack()
        }
    }

    /// A swipe that stopped without `onEnded` (which clears `isSideways` before this runs): forget its direction and
    /// spring back, without paging.
    private func cancel() {
        guard isSideways != nil else { return }
        isSideways = nil
        settleBack()
    }

    private func settleBack() {
        settle &+= 1
        offset = 0
    }
}

/// The view's own width and far past its top and bottom, so only what slides off a side is cut.
private struct JarvisSidewaysClip: Shape {
    func path(in rect: CGRect) -> Path {
        Path(rect.insetBy(dx: 0, dy: -max(rect.height, 1_000)))
    }
}

/// Keeps a view's vertical place in the session model, so coming back to Calendar shows it where it was left. Nothing
/// is recorded until the kept place is back, so the first layout cannot overwrite it.
private struct JarvisCalendarScrollMemory: ViewModifier {
    let model: JarvisCalendarModel
    let mode: JarvisCalendarMode
    @State private var position = ScrollPosition()
    @State private var isRestored = false

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .onScrollGeometryChange(for: CGFloat.self) { $0.contentOffset.y + $0.contentInsets.top } action: { _, offset in
                if isRestored { model.scrollOffsets[mode] = offset }
            }
            .task {
                if let kept = model.scrollOffsets[mode] { position.scrollTo(y: kept) }
                isRestored = true
            }
    }
}

extension View {
    /// The Calendar's sideways paging by period; see `JarvisCalendarPaging`.
    func jarvisCalendarPaging(_ model: JarvisCalendarModel) -> some View {
        modifier(JarvisCalendarPaging(model: model))
    }

    func jarvisCalendarScrollMemory(_ model: JarvisCalendarModel, _ mode: JarvisCalendarMode) -> some View {
        modifier(JarvisCalendarScrollMemory(model: model, mode: mode))
    }
}
