import JarvisCore
import SwiftUI

/// Holds the sphere's state between frames. The timeline and the touch layer drive it from the main thread only. It
/// publishes nothing by itself: after a change that must show while no timeline runs, the view calls `invalidate()`.
@MainActor
final class JarvisGraphSphereDriver: ObservableObject {
    /// 4,600 specks as in `graph2.js`; half in Low Power Mode.
    static let dustCount = 4_600

    private(set) var sphere = JarvisGraphSphere.empty
    private(set) var dust: [JarvisGraphSphere.Dust] = []
    var state = JarvisGraphSphereState(sphere: .empty)
    /// The points as last drawn, so a tap tests what the owner sees.
    private(set) var lastFrame: JarvisGraphSphereFrame?
    private var lastDate: Date?
    private var wasAnimating = false

    func invalidate() { objectWillChange.send() }

    func load(_ sphere: JarvisGraphSphere, lowPower: Bool) {
        let continuing = self.sphere.nodes.isEmpty ? nil : state
        self.sphere = sphere
        state = JarvisGraphSphereState(sphere: sphere, continuing: continuing)
        dust = JarvisGraphSphere.dust(count: lowPower ? Self.dustCount / 2 : Self.dustCount, folders: sphere.folders.count)
        lastFrame = nil
        invalidate()
    }

    /// Advances to `date` (nil for a still picture) and returns what to draw.
    func frame(at date: Date?, size: CGSize, motion: JarvisGraphSphereMotion, hiddenFolders: Set<Int>,
               selected: Int?, titles: [String]) -> JarvisGraphSphereFrame {
        let delta = date.flatMap { now in lastDate.map { now.timeIntervalSince($0) } } ?? 0
        lastDate = date
        state.advance(by: delta, motion: motion)
        let animating = state.needsFrames(motion)
        if wasAnimating && !animating {
            // A cross-fade has ended: let the view stop its timeline.
            Task { @MainActor [weak self] in self?.invalidate() }
        }
        wasAnimating = animating

        let projection = JarvisGraphSphereProjection(width: Double(size.width), height: Double(size.height), state: state)
        let points = state.positions.map { projection.project($0) }
        let hits = state.hits
        let radii = sphere.nodes.indices.map { index in
            projection.nodeRadius(degree: sphere.nodes[index].degree, depth: points[index].depth,
                                  isHit: hits[index] || index == selected)
        }
        let visible = sphere.nodes.map { !hiddenFolders.contains($0.folder) }
        let labels = JarvisGraphSphereLabels.pick(
            points: points, visible: visible, hits: hits, degrees: sphere.nodes.map(\.degree), titles: titles,
            state: state, width: projection.width, height: projection.height
        )
        let frame = JarvisGraphSphereFrame(
            sphere: sphere, state: state, dust: dust, projection: projection, points: points, radii: radii,
            visible: visible, hiddenFolders: hiddenFolders, selected: selected, labels: labels
        )
        lastFrame = frame
        return frame
    }

    /// The point under a tap, among the points drawn last.
    func hit(at point: CGPoint) -> Int? {
        guard let frame = lastFrame else { return nil }
        let candidates = frame.points.indices.filter { frame.visible[$0] }.map {
            JarvisGraphSphereHitTest.Candidate(index: $0, point: frame.points[$0], radius: frame.radii[$0])
        }
        return JarvisGraphSphereHitTest.index(atX: Double(point.x), y: Double(point.y), in: candidates)
    }
}

/// The drawn sphere with its touch layer. Runs a `TimelineView` only while something moves and the page is seen:
/// never while the app is in the background, the page is covered or off screen, or the picture is still.
struct JarvisNotesGraphScene: View {
    @ObservedObject var driver: JarvisGraphSphereDriver
    let motion: JarvisGraphSphereMotion
    let hiddenFolders: Set<Int>
    let selected: Int?
    let titles: [String]
    let isVisible: Bool
    let lowPower: Bool
    let onTap: (Int?) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let paused = !isVisible || scenePhase != .active || !driver.state.needsFrames(motion)
        ZStack {
            TimelineView(.animation(minimumInterval: lowPower ? 1.0 / 30 : 1.0 / 60, paused: paused)) { timeline in
                canvas(date: paused ? nil : timeline.date)
            }
            JarvisGraphGestureLayer(
                onTouchDown: {
                    driver.state.touchBegan()
                    driver.invalidate()
                },
                onDrag: { delta in
                    driver.state.drag(dx: Double(delta.width), dy: Double(delta.height))
                    driver.invalidate()
                },
                onPinch: { scale in
                    driver.state.pinch(by: Double(scale))
                    driver.invalidate()
                },
                onEnded: { velocity in
                    driver.state.touchEnded(velocityX: Double(velocity), motion: motion)
                    driver.invalidate()
                },
                onTap: { point in onTap(driver.hit(at: point)) }
            )
            .accessibilityHidden(true)
        }
    }

    private func canvas(date: Date?) -> some View {
        let colors = JarvisGraphSphereColors(palette: design.palette, scheme: colorScheme)
        let font = JarvisFont.font(size: CGFloat(JarvisDesignTokens.typeStyle(.caption).size), weight: .semibold)
        return GeometryReader { geometry in
            let frame = driver.frame(at: date, size: geometry.size, motion: motion, hiddenFolders: hiddenFolders,
                                     selected: selected, titles: titles)
            Canvas { context, _ in
                JarvisNotesGraphPainter.paint(&context, frame: frame, colors: colors, labelFont: font, titles: titles)
            }
        }
    }
}
