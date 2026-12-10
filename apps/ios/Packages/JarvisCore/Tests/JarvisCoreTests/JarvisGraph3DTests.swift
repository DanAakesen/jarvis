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

        // While searching, a lit match within reach wins over a dim point under the finger and a lit one at the back.
        let searching = [
            JarvisGraphSphereHitTest.Candidate(index: 0, point: JarvisGraphSpherePoint(x: 100, y: 100, depth: 0.9), radius: 3, isLit: false),
            JarvisGraphSphereHitTest.Candidate(index: 1, point: JarvisGraphSpherePoint(x: 104, y: 100, depth: -0.6), radius: 3),
            JarvisGraphSphereHitTest.Candidate(index: 2, point: JarvisGraphSpherePoint(x: 115, y: 100, depth: 0.4), radius: 3),
        ]
        XCTAssertEqual(JarvisGraphSphereHitTest.index(atX: 100, y: 100, in: searching), 2)
    }

    func testSphereCopesWithAnEmptyVaultOneNoteAndANoteAtTheRoot() {
        let moving = JarvisGraphSphereMotion(scale: 1, reduceMotion: false)
        let empty = JarvisGraphSphere.make(graph([]))
        XCTAssertEqual(empty, .empty)
        var none = JarvisGraphSphereState(sphere: empty)
        none.search([0, 3], motion: moving)
        none.advance(by: 1.0 / 60, motion: moving)
        XCTAssertEqual(none.hitCount, 0)
        XCTAssertTrue(JarvisGraphSphere.dust(count: 10, folders: 0).isEmpty)

        let one = JarvisGraphSphere.make(graph([node("only", "Work")], [edge("only", "only")]))
        XCTAssertEqual(one.nodes.count, 1)
        XCTAssertEqual(one.links.count, 0)
        var single = JarvisGraphSphereState(sphere: one)
        single.search([0], motion: moving)
        for _ in 0..<600 { single.advance(by: 1.0 / 60, motion: moving) }
        XCTAssertEqual(single.hitCount, 1)
        XCTAssertFalse(single.isBusy)

        let root = KnowledgeGraphNode(
            id: "loose", path: "loose.md", title: "loose", folder: "", directory: "", updatedAt: "2026-11-16T10:00:00Z",
            degree: 0, openTaskCount: nil
        )
        let rooted = JarvisGraphSphere.make(graph([root, node("filed", "Work")]))
        XCTAssertEqual(Set(rooted.folders.map(\.key)), ["", "Work"])
        XCTAssertTrue(rooted.nodes.allSatisfy { $0.home.length > 0.6 })
    }

    func testTheSlowTurnAloneIsNotBusyButASearchIsUntilItArrives() {
        let sphere = JarvisGraphSphere.make(synthetic(60))
        let moving = JarvisGraphSphereMotion(scale: 1, reduceMotion: false)
        var state = JarvisGraphSphereState(sphere: sphere)
        state.advance(by: 1.0 / 60, motion: moving)
        XCTAssertFalse(state.isBusy)
        state.search([1, 2, 3], motion: moving)
        XCTAssertTrue(state.isBusy)
        for _ in 0..<900 { state.advance(by: 1.0 / 60, motion: moving) }
        XCTAssertFalse(state.isBusy)
        state.touchBegan()
        XCTAssertTrue(state.isBusy)
    }
}
