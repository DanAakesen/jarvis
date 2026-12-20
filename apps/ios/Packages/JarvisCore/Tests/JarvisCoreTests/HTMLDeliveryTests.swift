import XCTest
@testable import JarvisCore

final class HTMLDeliveryTests: XCTestCase {
    private let artifact = "6f1c1c0e-52a5-4e0a-8f2b-7d1d3c9a0b11"
    private let session = "11111111-1111-1111-1111-111111111111"

    private func block(
        id: String, artifact: String? = nil, version: Int?, type: String = "voice-window", renderer: String = "html-app"
    ) throws -> ChatBlock {
        let versionKey = version.map { ",\"artifactVersion\":\($0)" } ?? ""
        let data = renderer == "html-app"
            ? "{\"artifactId\":\"\(artifact ?? self.artifact)\"}"
            : "{\"format\":\"plain\",\"content\":\"Hello\"}"
        let json = """
        {"version":1,"id":"\(id)","type":"\(type)"\(versionKey),"title":"Planner",
         "source":{"label":"Jarvis","issuedAt":"2026-11-16T16:02:00Z"},"summary":"Planner",
         "data":{"view":{"version":1,"title":"Planner","renderer":"\(renderer)",
                         "source":{"id":"html_generation","status":"complete"},"data":\(data)}}}
        """
        return try JSONDecoder().decode(ChatBlock.self, from: Data(json.utf8))
    }

    private func view(of block: ChatBlock) throws -> GeneratedView {
        guard case .view(let view) = block.content else { throw XCTSkip("Not a view block") }
        return view
    }

    private func identity(_ id: String, _ version: Int) throws -> HTMLDeliveryIdentity {
        try XCTUnwrap(HTMLDeliveryIdentity(id: id, artifactVersion: version))
    }

    /// A tracker the way the runtime drives it: connected, delivered in this session, page verified and on screen.
    private func liveTracker(version: Int = 3) throws -> HTMLDeliveryTracker {
        var tracker = HTMLDeliveryTracker()
        tracker.setActiveSession(session)
        tracker.record(
            viewId: "view-1", view: try view(of: block(id: "w_1", version: version)),
            delivery: try identity("w_1", version), sessionId: session
        )
        tracker.shown(viewId: "view-1", artifactId: artifact, version: version)
        return tracker
    }

    func testChatLeavesOutOnlyTheExactLiveVisualAndKeepsEverythingAround() throws {
        let tracker = try liveTracker()
        let exact = try block(id: "w_1", version: 3)
        let others = [
            try block(id: "w_0", version: 3),
            try block(id: "w_1", version: 2),
            try block(id: "w_1", version: 4),
            try block(id: "w_1", artifact: UUID().uuidString, version: 3),
            try block(id: "w_1", version: nil),
            try block(id: "w_9", version: 3, type: "view"),
            try block(id: "t_1", version: nil, renderer: "text"),
        ]

        let hidden = tracker.hidden(presentedViewId: "view-1")
        XCTAssertEqual(([exact] + others).excluding(hidden).map(\.id), others.map(\.id))
        XCTAssertEqual(([exact] + others).excluding(hidden).count, others.count)
        XCTAssertEqual(
            others.excluding(hidden).map { $0.artifactVersion }, others.map { $0.artifactVersion },
            "Older and newer versions of the same visual stay in Chat"
        )
    }

    func testALegacyOrIncompleteDeliveryNeverHidesHistory() throws {
        let archived = [try block(id: "w_1", version: 3), try block(id: "w_1", version: nil)]
        XCTAssertNil(HTMLDeliveryIdentity(id: "w_1", artifactVersion: nil))
        XCTAssertNil(HTMLDeliveryIdentity(id: nil, artifactVersion: 3))
        XCTAssertNil(HTMLDeliveryIdentity(id: "w_1", artifactVersion: 0))
        XCTAssertNil(HTMLDeliveryIdentity(id: "", artifactVersion: 3))
        XCTAssertNil(HTMLDeliveryIdentity(id: "w 1", artifactVersion: 3))

        var tracker = HTMLDeliveryTracker()
        tracker.setActiveSession(session)
        tracker.record(viewId: "view-1", view: try view(of: archived[0]), delivery: nil, sessionId: session)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 3)
        XCTAssertNil(tracker.pinnedVersion(viewId: "view-1"))
        XCTAssertEqual(archived.excluding(tracker.hidden(presentedViewId: "view-1")).count, 2)
    }

    func testNothingIsHiddenUntilTheExactVersionIsVerifiedOnScreenInTheDeliveringSession() throws {
        var tracker = HTMLDeliveryTracker()
        tracker.setActiveSession(session)
        tracker.record(
            viewId: "view-1", view: try view(of: block(id: "w_1", version: 3)),
            delivery: try identity("w_1", 3), sessionId: session
        )
        XCTAssertEqual(tracker.pinnedVersion(viewId: "view-1"), 3)
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-1").isEmpty, "Delivered but not yet shown")

        tracker.shown(viewId: "view-1", artifactId: artifact, version: 2)
        tracker.shown(viewId: "view-1", artifactId: UUID().uuidString, version: 3)
        tracker.shown(viewId: "other-view", artifactId: artifact, version: 3)
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-1").isEmpty, "A page of another version or artifact is not it")

        tracker.shown(viewId: "view-1", artifactId: artifact.uppercased(), version: 3)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.id), ["w_1"])
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-2").isEmpty, "Only the view Voice presents counts")
        XCTAssertTrue(tracker.hidden(presentedViewId: nil).isEmpty, "Minimised or dismissed Voice shows no page")
    }

    func testChatReturnsWhenTheLiveVisualClosesIsReplacedFailsOrLeavesTheScreen() throws {
        var closed = try liveTracker()
        closed.close(viewId: "view-1")
        XCTAssertTrue(closed.hidden(presentedViewId: "view-1").isEmpty)

        var failed = try liveTracker()
        failed.gone(viewId: "view-1", artifactId: artifact, version: 3)
        XCTAssertTrue(failed.hidden(presentedViewId: "view-1").isEmpty)

        var dismissed = try liveTracker()
        dismissed.unshowAll()
        XCTAssertTrue(dismissed.hidden(presentedViewId: "view-1").isEmpty)
        XCTAssertEqual(dismissed.pinnedVersion(viewId: "view-1"), 3, "A restored view keeps its pin")

        var updated = try liveTracker()
        updated.record(
            viewId: "view-1", view: try view(of: block(id: "w_1", version: 4)),
            delivery: try identity("w_1", 4), sessionId: session
        )
        XCTAssertTrue(updated.hidden(presentedViewId: "view-1").isEmpty, "The replacement is unverified until it shows")
        updated.shown(viewId: "view-1", artifactId: artifact, version: 4)
        XCTAssertEqual(updated.hidden(presentedViewId: "view-1").map(\.artifactVersion), [4])

        var replacedByOtherKind = try liveTracker()
        replacedByOtherKind.record(
            viewId: "view-1", view: try view(of: block(id: "t_1", version: nil, renderer: "text")),
            delivery: nil, sessionId: session
        )
        XCTAssertNil(replacedByOtherKind.pinnedVersion(viewId: "view-1"))
        XCTAssertTrue(replacedByOtherKind.hidden(presentedViewId: "view-1").isEmpty)
    }

    func testChatReturnsOnReconnectNewSessionAndAccountReset() throws {
        var reconnecting = try liveTracker()
        reconnecting.setActiveSession(nil)
        XCTAssertTrue(reconnecting.hidden(presentedViewId: "view-1").isEmpty)

        var newSession = try liveTracker()
        let nextSession = "22222222-2222-2222-2222-222222222222"
        newSession.setActiveSession(nil)
        newSession.setActiveSession(nextSession)
        XCTAssertTrue(
            newSession.hidden(presentedViewId: "view-1").isEmpty,
            "A visual delivered in an earlier session is not live in this one"
        )

        let replay = try block(id: "w_2", version: 3)
        let page = try view(of: replay)
        let delivery = try identity("w_2", 3)
        newSession.record(viewId: "view-1", view: page, delivery: delivery, sessionId: nextSession)
        let hidden = newSession.hidden(presentedViewId: "view-1")
        let older = try block(id: "w_1", version: 3)
        XCTAssertEqual([older, replay].excluding(hidden).map(\.id), ["w_1"])

        var reset = try liveTracker()
        reset.closeAll()
        XCTAssertTrue(reset.hidden(presentedViewId: "view-1").isEmpty)
        XCTAssertNil(reset.pinnedVersion(viewId: "view-1"))
        reset.setActiveSession(nextSession)
        reset.record(viewId: "view-1", view: page, delivery: delivery, sessionId: nextSession)
        XCTAssertTrue(reset.hidden(presentedViewId: "view-1").isEmpty)
    }

    func testLateOrDuplicateReportsFromAReplacedPageChangeNothing() throws {
        var tracker = try liveTracker(version: 3)
        tracker.record(
            viewId: "view-1", view: try view(of: block(id: "w_1", version: 4)),
            delivery: try identity("w_1", 4), sessionId: session
        )
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 4)

        tracker.gone(viewId: "view-1", artifactId: artifact, version: 3)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 3)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.artifactVersion), [4])
    }

    func testTheCopyThatLeavesNeverUnshowsAnotherMountedCopyOfTheLivePage() throws {
        // Voice's panel and the window over Chat can be mounted together while the screen changes.
        let panel = UUID(), window = UUID()
        var tracker = try liveTracker(version: 4)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 4, host: panel)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 4, host: window)
        tracker.gone(viewId: "view-1", artifactId: artifact, version: 4, host: panel)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.artifactVersion), [4])
        tracker.gone(viewId: "view-1", artifactId: artifact, version: 4, host: panel)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.artifactVersion), [4], "A host ends only its own report")
        tracker.gone(viewId: "view-1", artifactId: artifact, version: 4, host: window)
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-1").isEmpty)
    }

    func testALateGoneNeverEndsASameNumberedReplacementArtifact() throws {
        // Window reused for another artifact that also starts at version 1: the old page's late report is foreign.
        let other = "c92e7d14-5a38-4b6f-8d01-7e3a9c5b2f48"
        let oldHost = UUID(), newHost = UUID()
        var tracker = try liveTracker(version: 1)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 1, host: oldHost)
        tracker.record(
            viewId: "view-1", view: try view(of: block(id: "d_2", artifact: other, version: 1)),
            delivery: try identity("d_2", 1), sessionId: session
        )
        tracker.shown(viewId: "view-1", artifactId: other, version: 1, host: newHost)

        tracker.gone(viewId: "view-1", artifactId: artifact, version: 1, host: oldHost)
        tracker.gone(viewId: "view-1", artifactId: artifact, version: 1, host: newHost)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.artifactId), [other])
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.id), ["d_2"])

        tracker.gone(viewId: "view-1", artifactId: other.uppercased(), version: 1, host: newHost)
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-1").isEmpty)
    }

    func testAMountedWindowMovesFromVersionOneToTwoWithoutStaleHidingOrStalePins() throws {
        let host = UUID()
        let replays = [try block(id: "w_1", version: 1), try block(id: "w_2", version: 2), try block(id: "t_1", version: nil, renderer: "text")]
        var tracker = try liveTracker(version: 1)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 1, host: host)
        XCTAssertEqual(tracker.pinnedVersions, ["view-1": 1])
        XCTAssertEqual(replays.excluding(tracker.hidden(presentedViewId: "view-1")).map(\.id), ["w_2", "t_1"])

        // The revision carries the very same view payload; only the pin moves.
        tracker.record(viewId: "view-1", view: try view(of: block(id: "w_2", version: 2)), delivery: try identity("w_2", 2), sessionId: session)
        XCTAssertEqual(tracker.pinnedVersions, ["view-1": 2])
        XCTAssertEqual(replays.excluding(tracker.hidden(presentedViewId: "view-1")).map(\.id), ["w_1", "w_2", "t_1"], "Version 2 waits for its own verified report")
        tracker.gone(viewId: "view-1", artifactId: artifact, version: 1, host: host)
        tracker.shown(viewId: "view-1", artifactId: artifact, version: 2, host: host)
        XCTAssertEqual(replays.excluding(tracker.hidden(presentedViewId: "view-1")).map(\.id), ["w_1", "t_1"])
    }

    func testALaterTurnAtTheSameVersionMovesTheReplayWithoutANewReportAndAReusedWindowWaitsForItsOwn() throws {
        let other = "c92e7d14-5a38-4b6f-8d01-7e3a9c5b2f48"
        var tracker = try liveTracker(version: 2)
        let turn1 = try block(id: "d_1", version: 2)
        let turn2 = try block(id: "d_2", version: 2)
        let archive = [turn1, turn2]

        tracker.record(viewId: "view-1", view: try view(of: turn2), delivery: try identity("d_2", 2), sessionId: session)
        XCTAssertEqual(
            archive.excluding(tracker.hidden(presentedViewId: "view-1")).map(\.id), ["d_1"],
            "The page on screen is the same verified page, so only the replay it stands in for changes"
        )

        tracker.record(
            viewId: "view-1", view: try view(of: block(id: "d_3", artifact: other, version: 1)),
            delivery: try identity("d_3", 1), sessionId: session
        )
        XCTAssertTrue(tracker.hidden(presentedViewId: "view-1").isEmpty, "Another artifact in the window waits for its own report")
        tracker.shown(viewId: "view-1", artifactId: other, version: 1)
        XCTAssertEqual(tracker.hidden(presentedViewId: "view-1").map(\.artifactId), [other])
    }

    func testAMessageThatHeldOnlyTheLiveVisualIsEmptyWhileTheTextAroundItStays() throws {
        let tracker = try liveTracker()
        let hidden = tracker.hidden(presentedViewId: "view-1")
        let text = try block(id: "t_1", version: nil, renderer: "text")
        XCTAssertTrue([try block(id: "w_1", version: 3)].excluding(hidden).isEmpty)
        XCTAssertEqual([try block(id: "w_1", version: 3), text].excluding(hidden).map(\.id), ["t_1"])
    }
}
