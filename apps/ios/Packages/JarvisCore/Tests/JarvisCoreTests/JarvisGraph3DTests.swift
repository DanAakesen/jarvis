import XCTest
@testable import JarvisCore

final class JarvisGraph3DTests: XCTestCase {
    private func node(_ id: String, _ folder: String, degree: Int = 0, tasks: Int? = nil) -> KnowledgeGraphNode {
        KnowledgeGraphNode(
            id: id, path: "\(folder)/\(id).md", title: id, folder: folder, directory: folder, updatedAt: "2026-11-16T10:00:00Z",
            degree: degree, openTaskCount: tasks
        )
    }

    private func edge(_ a: String, _ b: String, _ kind: KnowledgeGraphEdge.Kind = .link) -> KnowledgeGraphEdge {
        KnowledgeGraphEdge(source: a, target: b, type: kind, score: kind == .similar ? 0.8 : nil)
    }

    private func graph(_ nodes: [KnowledgeGraphNode], _ edges: [KnowledgeGraphEdge] = []) -> KnowledgeGraph {
        KnowledgeGraph(nodes: nodes, edges: edges, updatedAt: "2026-11-16T10:00:00Z", openTaskNoteCount: nil, taskCountsPartial: nil)
    }

    /// A vault-shaped graph: three folders, about three links per note.
    private func synthetic(_ count: Int) -> KnowledgeGraph {
        let folders = ["Work", "Personal", "General", "Work/Projects"]
        let nodes = (0..<count).map { node("note-\($0)", folders[$0 % folders.count], degree: 3, tasks: $0 % 7 == 0 ? 2 : 0) }
        let edges = (0..<count * 3).map { edge("note-\($0 % count)", "note-\(($0 * 7 + 3) % count)") }
        return graph(nodes, edges)
    }

    private let viewport = JarvisGraphViewport(width: 390, height: 520)

    // MARK: Layout

    func testLayoutGroupsRealNotesByTopLevelFolder() {
        let layout = JarvisGraphLayout.make(graph([
            node("a", "Work/Projects"), node("b", "Work"), node("c", "Personal"), node("d", "General"), node("e", ""),
        ]))
        XCTAssertEqual(layout.clusters.map(\.key), ["", "General", "Personal", "Work"])
        XCTAssertEqual(layout.clusters.map(\.scope), [.other, .general, .personal, .work])
        XCTAssertEqual(layout.clusters.first { $0.key == "Work" }?.count, 2)
        XCTAssertEqual(layout.nodes.count, 5)
        XCTAssertEqual(Set(layout.nodes.map(\.id)), ["a", "b", "c", "d", "e"])
    }

    func testLayoutIsRepeatableAndIgnoresTheOrderOfTheService() {
        let source = synthetic(120)
        let shuffled = graph(source.nodes.reversed(), source.edges.reversed())
        XCTAssertEqual(JarvisGraphLayout.make(source), JarvisGraphLayout.make(source))
        XCTAssertEqual(JarvisGraphLayout.make(source), JarvisGraphLayout.make(shuffled))
    }

    func testNotesStayInsideTheirCluster() {
        let layout = JarvisGraphLayout.make(synthetic(300))
        for node in layout.nodes {
            let cluster = layout.clusters[node.cluster]
            XCTAssertLessThanOrEqual((node.position - cluster.center).length, cluster.radius * 1.2)
            XCTAssertTrue(node.position.length.isFinite)
        }
        XCTAssertGreaterThan(layout.radius, 1)
    }

    func testEmptyOneAndTwoNoteGraphsHaveALayout() {
        XCTAssertEqual(JarvisGraphLayout.make(graph([])), .empty)
        let one = JarvisGraphLayout.make(graph([node("a", "Work")]))
        XCTAssertEqual(one.nodes.count, 1)
        XCTAssertEqual(one.clusters.count, 1)
        let two = JarvisGraphLayout.make(graph([node("a", "Work"), node("b", "Personal")], [edge("a", "b")]))
        XCTAssertEqual(two.edges.count, 1)
        XCTAssertGreaterThan((two.clusters[0].center - two.clusters[1].center).length, 1)
    }

    func testOnlyRealLinksSurvive() {
        let layout = JarvisGraphLayout.make(graph(
            [node("a", "Work"), node("b", "Work"), node("c", "Work")],
            [edge("a", "b", .similar), edge("b", "a", .link), edge("a", "a"), edge("a", "missing"), edge("b", "c", .similar)]
        ))
        XCTAssertEqual(layout.edges.count, 2)
        XCTAssertEqual(layout.edges.first { $0.source == 0 && $0.target == 1 }?.kind, .link)
        XCTAssertEqual(layout.edges.first { $0.source == 1 && $0.target == 2 }?.kind, .similar)
    }

    func testLayoutScalesToTheBackendLimit() {
        let start = Date()
        let layout = JarvisGraphLayout.make(synthetic(2_000))
        XCTAssertEqual(layout.nodes.count, 2_000)
        XCTAssertGreaterThan(layout.edges.count, 1_000)
        // Generous for an unoptimised test build; the release build is many times faster.
        XCTAssertLessThan(Date().timeIntervalSince(start), 8)
        let projector = JarvisGraphProjector(layoutRadius: layout.radius, camera: .home, viewport: viewport)
        let frameStart = Date()
        for step in 0..<20 { _ = projector.project(layout, time: Double(step) * 0.05, mode: .calm) }
        XCTAssertLessThan(Date().timeIntervalSince(frameStart) / 20, 0.1)
    }

    // MARK: Camera

    func testTiltCannotFlipTheGraphOver() {
        let tilted = JarvisGraphCamera.home.orbited(yaw: 0, pitch: 9)
        XCTAssertEqual(tilted.pitch, JarvisGraphCamera.maximumPitch, accuracy: 1e-12)
        XCTAssertEqual(JarvisGraphCamera.home.orbited(yaw: 0, pitch: -9).pitch, -JarvisGraphCamera.maximumPitch, accuracy: 1e-12)
    }

    func testZoomKeepsThePointUnderTheFingers() {
        let camera = JarvisGraphCamera.home.panned(dx: 30, dy: -12)
        let projector = JarvisGraphProjector(layoutRadius: 5, camera: camera, viewport: viewport)
        let point = JarvisVec3(1, 0.5, -0.5)
        let before = projector.project(point)
        let zoomed = camera.zoomed(by: 2, anchorX: before.x, anchorY: before.y, in: viewport)
        let after = JarvisGraphProjector(layoutRadius: 5, camera: zoomed, viewport: viewport).project(point)
        XCTAssertEqual(zoomed.zoom, 2 * camera.zoom, accuracy: 1e-12)
        XCTAssertEqual(after.x, before.x, accuracy: 1e-9)
        XCTAssertEqual(after.y, before.y, accuracy: 1e-9)
        XCTAssertEqual(camera.zoomed(by: 100, anchorX: 0, anchorY: 0, in: viewport).zoom, JarvisGraphCamera.maximumZoom)
    }

    func testFramingBringsMatchesIntoView() {
        let layout = JarvisGraphLayout.make(synthetic(200))
        let wanted = [3, 40, 77]
        let camera = JarvisGraphCamera.home.framing(wanted, in: layout, viewport: viewport)
        let projector = JarvisGraphProjector(layoutRadius: layout.radius, camera: camera, viewport: viewport)
        XCTAssertGreaterThan(camera.zoom, 1)
        for index in wanted {
            let p = projector.project(layout.nodes[index].position)
            XCTAssertTrue((0...viewport.width).contains(p.x) && (0...viewport.height).contains(p.y))
        }
        XCTAssertEqual(JarvisGraphCamera.home.framing([], in: layout, viewport: viewport), .home)
    }

    func testReduceMotionDoesNotGlide() {
        var still = JarvisGraphCameraController()
        still.release(yawVelocity: 2, pitchVelocity: 1, allowsInertia: false)
        XCTAssertFalse(still.isMoving)
    }

    func testATouchDownStopsAGlideWhereItIs() {
        var controller = JarvisGraphCameraController()
        controller.release(yawVelocity: 3, pitchVelocity: 1, allowsInertia: true)
        controller.advance(by: 0.05)
        XCTAssertTrue(controller.isMoving)
        controller.beginInteraction()
        let held = controller.camera
        XCTAssertFalse(controller.isMoving)
        controller.advance(by: 0.5)
        XCTAssertEqual(controller.camera, held)
    }

    func testAFlightCutsWhenNotAnimatedAndATouchCancelsOneInProgress() {
        let target = JarvisGraphCamera(yaw: 1.2, pitch: 0.1, zoom: 2, panX: 40, panY: 10)
        var controller = JarvisGraphCameraController()
        controller.fly(to: target, animated: true)
        controller.advance(by: 0.1)
        XCTAssertTrue(controller.isMoving)
        controller.beginInteraction()
        let held = controller.camera
        controller.advance(by: 0.3)
        XCTAssertEqual(controller.camera, held)

        var cut = JarvisGraphCameraController()
        cut.fly(to: target, animated: false)
        XCTAssertEqual(cut.camera, target)
        XCTAssertFalse(cut.isMoving)
    }

    // MARK: Life

    func testMotionModeFollowsReduceMotionSettingAndLowPower() {
        XCTAssertEqual(JarvisGraphMotionMode(reduceMotion: false, motionEnabled: true, lowPower: false), .calm)
        XCTAssertEqual(JarvisGraphMotionMode(reduceMotion: false, motionEnabled: true, lowPower: true), .cheap)
        XCTAssertEqual(JarvisGraphMotionMode(reduceMotion: true, motionEnabled: true, lowPower: false), .still)
        XCTAssertEqual(JarvisGraphMotionMode(reduceMotion: false, motionEnabled: false, lowPower: true), .still)
        XCTAssertNil(JarvisGraphMotionMode.still.idleFrameInterval)
    }

    func testStillModeDrawsNothingAndNeverMoves() {
        let layout = JarvisGraphLayout.make(synthetic(60))
        let amplitude = JarvisGraphLife.driftAmplitude(layoutRadius: layout.radius)
        for node in layout.nodes {
            XCTAssertEqual(JarvisGraphLife.drift(of: node, time: 5, amplitude: amplitude, mode: .still), .zero)
            XCTAssertEqual(JarvisGraphLife.breath(of: node, time: 5, mode: .still), 1)
        }
        let projector = JarvisGraphProjector(layoutRadius: layout.radius, camera: .home, viewport: viewport)
        XCTAssertEqual(projector.project(layout, time: 3, mode: .still), projector.project(layout, time: 90, mode: .still))
        let schedule = JarvisGraphPulseSchedule(layout: layout, mode: .still)
        XCTAssertTrue(stride(from: 0.0, to: 30, by: 0.5).allSatisfy { schedule.pulses(at: $0).isEmpty && schedule.glows(at: $0).isEmpty })
        XCTAssertTrue(JarvisGraphPulseSchedule.selectionPulses(layout: layout, selected: 0, elapsed: 0.5, mode: .still).isEmpty)
    }

    func testPulsesNeedLinksAndSimilarityDoesNotPulse() {
        let lonely = JarvisGraphLayout.make(graph([node("a", "Work"), node("b", "Work")]))
        XCTAssertTrue(JarvisGraphPulseSchedule(layout: lonely, mode: .calm).pulses(at: 10).isEmpty)
        let similar = JarvisGraphLayout.make(graph([node("a", "Work"), node("b", "Work")], [edge("a", "b", .similar)]))
        let schedule = JarvisGraphPulseSchedule(layout: similar, mode: .calm)
        XCTAssertTrue(stride(from: 0.0, to: 30, by: 0.25).allSatisfy { schedule.pulses(at: $0).isEmpty })
    }

    func testSelectingSendsOnePulseToEachLinkedNeighbourOnce() {
        let layout = JarvisGraphLayout.make(graph(
            [node("a", "Work"), node("b", "Work"), node("c", "Work"), node("d", "Work")],
            [edge("a", "b"), edge("c", "a"), edge("b", "d"), edge("a", "d", .similar)]
        ))
        let pulses = JarvisGraphPulseSchedule.selectionPulses(layout: layout, selected: layout.indexByID["a"]!, elapsed: 0.5, mode: .calm)
        XCTAssertEqual(Set(pulses.map { layout.nodes[$0.to].id }), ["b", "c"])
        XCTAssertTrue(pulses.allSatisfy { layout.nodes[$0.from].id == "a" })
        XCTAssertTrue(JarvisGraphPulseSchedule.selectionPulses(layout: layout, selected: 0, elapsed: 5, mode: .calm).isEmpty)
    }

    // MARK: Selection

    func testOverlappingNotesAreAllSelectableByTappingAgain() {
        func projected(_ index: Int, x: Double, y: Double, depth: Double) -> JarvisGraphProjectedNode {
            JarvisGraphProjectedNode(index: index, x: x, y: y, depth: depth, radius: 4, opacity: 1)
        }
        let nodes = [
            projected(0, x: 100, y: 100, depth: 0.8), projected(1, x: 102, y: 101, depth: 0.1),
            projected(2, x: 99, y: 100, depth: 0.5), projected(3, x: 300, y: 300, depth: 0.1),
        ]
        let candidates = JarvisGraphHitTest.candidates(atX: 100, y: 100, in: nodes)
        XCTAssertEqual(candidates, [1, 2, 0])
        var selected = JarvisGraphHitTest.selection(afterTapWith: candidates, current: nil)
        XCTAssertEqual(selected, 1)
        selected = JarvisGraphHitTest.selection(afterTapWith: candidates, current: selected)
        XCTAssertEqual(selected, 2)
        selected = JarvisGraphHitTest.selection(afterTapWith: candidates, current: selected)
        XCTAssertEqual(selected, 0)
        XCTAssertEqual(JarvisGraphHitTest.selection(afterTapWith: candidates, current: selected), 1)
    }

    func testTapOnEmptySpaceClearsAndASingleNoteToggles() {
        let nodes = [JarvisGraphProjectedNode(index: 0, x: 50, y: 50, depth: 0.2, radius: 5, opacity: 1)]
        XCTAssertTrue(JarvisGraphHitTest.candidates(atX: 200, y: 200, in: nodes).isEmpty)
        XCTAssertNil(JarvisGraphHitTest.selection(afterTapWith: [], current: 0))
        let single = JarvisGraphHitTest.candidates(atX: 60, y: 55, in: nodes)
        XCTAssertEqual(single, [0])
        XCTAssertEqual(JarvisGraphHitTest.selection(afterTapWith: single, current: nil), 0)
        XCTAssertNil(JarvisGraphHitTest.selection(afterTapWith: single, current: 0))
    }

    func testSelectionAndSearchDecideWhatStandsOut() {
        let layout = JarvisGraphLayout.make(graph(
            [node("a", "Work"), node("b", "Work"), node("c", "Work"), node("d", "Work")], [edge("a", "b"), edge("c", "d")]
        ))
        let plain = JarvisGraphFocus(layout: layout, selected: nil, matches: [])
        XCTAssertFalse(plain.isFocused)
        XCTAssertTrue(plain.nodes.allSatisfy { $0 == .normal } && plain.edges.allSatisfy { $0 })

        let selected = JarvisGraphFocus(layout: layout, selected: layout.indexByID["a"], matches: [])
        XCTAssertEqual(selected.nodes[layout.indexByID["a"]!], .selected)
        XCTAssertEqual(selected.nodes[layout.indexByID["b"]!], .neighbour)
        XCTAssertEqual(selected.nodes[layout.indexByID["c"]!], .dimmed)
        XCTAssertEqual(selected.edges, [true, false])

        let searched = JarvisGraphFocus(layout: layout, selected: nil, matches: ["c", "unknown"])
        XCTAssertEqual(searched.nodes[layout.indexByID["c"]!], .matched)
        XCTAssertEqual(searched.nodes[layout.indexByID["a"]!], .dimmed)
        XCTAssertEqual(searched.edges, [false, true])
    }

    func testTaskSummaryNeverInventsACount() {
        XCTAssertEqual(JarvisGraphTaskSummary(openTaskCount: 2), .open(2))
        XCTAssertEqual(JarvisGraphTaskSummary(openTaskCount: 0), .none)
        XCTAssertEqual(JarvisGraphTaskSummary(openTaskCount: nil), .unavailable)
    }

    // MARK: Sphere (ScreenPhoneGraph, graph2.js)

    func testSphereLayoutIsDeterministicAndColoursFoldersLargestFirst() {
        let folders = ["A", "B", "C", "D", "E", "F", "G", "H"]
        var nodes: [KnowledgeGraphNode] = []
        for (rank, folder) in folders.enumerated() {
            nodes += (0..<(10 - rank)).map { node("\(folder)-\($0)", folder + "/Sub") }
        }
        let source = graph(nodes, [edge("A-0", "A-1"), edge("A-0", "B-0"), edge("A-0", "B-0", .similar), edge("A-1", "missing")])
        let sphere = JarvisGraphSphere.make(source)
        let shuffled = JarvisGraphSphere.make(graph(nodes.reversed(), source.edges.reversed()))

        XCTAssertEqual(sphere, shuffled)
        XCTAssertEqual(sphere, JarvisGraphSphere.make(source))
        XCTAssertEqual(sphere.folders.map(\.key), folders)
        XCTAssertEqual(sphere.folders.map(\.colorSlot), [0, 1, 2, 3, 4, 5, 6, 6])
        XCTAssertEqual(sphere.linkCount, 2)
        XCTAssertEqual(sphere.links.count, 2)
        let hub = sphere.indexByID["A-0"]!
        XCTAssertEqual(sphere.nodes[hub].degree, 2)
        XCTAssertTrue(sphere.nodes.allSatisfy { $0.home.length > 0.6 && $0.home.length < 1.86 })
        XCTAssertEqual(JarvisGraphSphere.dust(count: 50, folders: 8), JarvisGraphSphere.dust(count: 50, folders: 8))
    }

    func testSphereSearchBringsMatchesToTheFrontAndClearingSendsThemHome() {
        let sphere = JarvisGraphSphere.make(synthetic(120))
        let moving = JarvisGraphSphereMotion(scale: 1, reduceMotion: false)
        var state = JarvisGraphSphereState(sphere: sphere)
        let matches: Set<Int> = [3, 40, 77, 101]
        state.search(matches, motion: moving)
        for _ in 0..<600 { state.advance(by: 1.0 / 60, motion: moving) }
        let projection = JarvisGraphSphereProjection(width: 390, height: 380, state: state)
        XCTAssertTrue(matches.allSatisfy { projection.project(state.positions[$0]).depth > 0.3 })
        XCTAssertEqual(state.fade, 1, accuracy: 0.01)

        state.search([], motion: moving)
        for _ in 0..<900 { state.advance(by: 1.0 / 60, motion: moving) }
        XCTAssertEqual(state.positions, sphere.nodes.map(\.home))
        XCTAssertEqual(state.fade, 0, accuracy: 0.01)

        // Reduce Motion: nothing turns by itself, and a search shows its result without travelling.
        let still = JarvisGraphSphereMotion(scale: 1, reduceMotion: true)
        var calm = JarvisGraphSphereState(sphere: sphere)
        let yaw = calm.yaw
        for _ in 0..<120 { calm.advance(by: 1.0 / 60, motion: still) }
        XCTAssertEqual(calm.yaw, yaw)
        calm.search(matches, motion: still)
        for _ in 0..<60 { calm.advance(by: 1.0 / 60, motion: still) }
        XCTAssertEqual(calm.hits.filter { $0 }.count, matches.count)
        XCTAssertEqual(calm.presence, 1)
        XCTAssertFalse(calm.needsFrames(still))
    }

    func testSphereTapPicksTheFrontPointThenTheNearestWithinReach() {
        func candidate(_ index: Int, _ x: Double, _ y: Double, depth: Double, radius: Double = 3) -> JarvisGraphSphereHitTest.Candidate {
            .init(index: index, point: JarvisGraphSpherePoint(x: x, y: y, depth: depth), radius: radius)
        }
        let points = [candidate(0, 100, 100, depth: -0.5), candidate(1, 101, 100, depth: 0.8), candidate(2, 150, 100, depth: 1)]
        XCTAssertEqual(JarvisGraphSphereHitTest.index(atX: 100, y: 100, in: points), 1)
        XCTAssertEqual(JarvisGraphSphereHitTest.index(atX: 135, y: 100, in: points), 2)
        XCTAssertNil(JarvisGraphSphereHitTest.index(atX: 300, y: 300, in: points))
    }
}
