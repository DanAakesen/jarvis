import Foundation
import XCTest
@testable import JarvisCore

/// The screen-share hand-off between the app and its broadcast extension. Live's stop has to survive the extension's
/// start, and a broadcast that another screen began must never be taken or ended by Live, or the reverse.
final class ScreenShareHandoffTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)
    private var directory: URL!
    private var requestURL: URL { directory.appendingPathComponent("request") }

    override func setUp() {
        super.setUp()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("handoff-\(UUID().uuidString)")
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: directory)
        super.tearDown()
    }

    private func request(_ state: ScreenShareHandoff.Request.State, id: String = "R1", ageSeconds: TimeInterval = 0) -> ScreenShareHandoff.Request {
        .init(id: id, state: state, touchedAt: now.addingTimeInterval(-ageSeconds))
    }

    // MARK: The marker

    func testPrivateReviewWithholdsFramesAcrossBothOwnersUntilTheRightSheetDismisses() throws {
        let app = ScreenShareHandoff.PrivateReview(container: directory)
        let broadcast = ScreenShareHandoff.PrivateReview(container: directory)
        for owner in [ScreenShareHandoff.Owner.general, .live(requestID: "R1")] {
            XCTAssertFalse(broadcast.active)
            try app.begin(id: "first")
            XCTAssertTrue(broadcast.active)
            let marker = ScreenShareHandoff.Marker(token: "running", owner: owner)
            try marker.data.write(to: requestURL)
            try app.begin(id: "second")
            app.end(id: "first")
            XCTAssertTrue(broadcast.active)
            app.end(id: "second")
            XCTAssertFalse(broadcast.active)
            XCTAssertEqual(try Data(contentsOf: requestURL), marker.data)
        }
        try app.begin(id: "interrupted")
        app.reset()
        XCTAssertFalse(broadcast.active)
    }

    func testMarkerCarriesItsOwnerAndOnlyItsOwnerSeesIt() throws {
        let general = try XCTUnwrap(ScreenShareHandoff.Marker(data: ScreenShareHandoff.Marker(token: "T1", owner: .general).data))
        let live = try XCTUnwrap(ScreenShareHandoff.Marker(data: ScreenShareHandoff.Marker(token: "T2", owner: .live(requestID: "R1")).data))

        XCTAssertEqual(general.owner, .general)
        XCTAssertEqual(live.owner, .live(requestID: "R1"))
        XCTAssertTrue(general.isVisible(to: .general))
        XCTAssertFalse(live.isVisible(to: .general), "Chat and Voice must not adopt a Live broadcast")
        XCTAssertTrue(live.isVisible(to: .live(requestID: "R1")))
        XCTAssertFalse(live.isVisible(to: .live(requestID: "R2")), "an earlier request's broadcast is not the new request's")
        XCTAssertFalse(general.isVisible(to: .live(requestID: "R1")), "Live must not claim a broadcast Chat or Control Center began")
    }

    func testMarkerRejectsAnythingThatIsNotExactlyATokenAndAnOwnerLine() {
        for text in ["", "two words", "T1\nlive", "T1\nlive two words", "T1\nother R1", "T1\nlive R1\nextra", String(repeating: "a", count: 129)] {
            XCTAssertNil(ScreenShareHandoff.Marker(data: Data(text.utf8)), "\(text.prefix(20))")
        }
    }

    // MARK: Starting

    func testExtensionAdoptsOnlyACurrentRequest() {
        let cases: [(ScreenShareHandoff.Request?, ScreenShareHandoff.Start)] = [
            (nil, .general),
            (request(.requested), .adopt(requestID: "R1")),
            (request(.cancelled), .cancel(requestID: "R1")),
            (request(.requested, ageSeconds: 16), .general),
            (request(.cancelled, ageSeconds: 16), .general),
        ]
        for (request, expected) in cases {
            XCTAssertEqual(ScreenShareHandoff.start(for: request, now: now), expected)
        }
    }

    // MARK: Ending on the heartbeat

    func testLiveBroadcastEndsWhenItsRequestIsCancelledReplacedGoneOrQuiet() {
        func ends(_ request: ScreenShareHandoff.Request?) -> Bool {
            ScreenShareHandoff.shouldEnd(liveRequestID: "R1", request: request, now: now)
        }
        XCTAssertFalse(ends(request(.requested)))
        XCTAssertTrue(ends(request(.cancelled)))
        XCTAssertTrue(ends(request(.requested, id: "R2")), "a newer request replaces the broadcast")
        XCTAssertTrue(ends(nil))
        XCTAssertTrue(ends(request(.requested, ageSeconds: 16)), "an app that stopped renewing leaves nothing recording")
    }

    // MARK: A stop that arrives before the broadcast has started

    func testStopBeforeTheExtensionStartsIsKeptAndEndsThatBroadcast() throws {
        ScreenShareHandoff.writeRequest(id: "R1", state: .requested, at: requestURL)

        ScreenShareHandoff.cancelRequest(id: "R1", at: requestURL, runningBroadcast: nil)
        // The renewal that was already in flight does not bring the request back.
        ScreenShareHandoff.renewRequest(id: "R1", at: requestURL)

        let kept = try XCTUnwrap(ScreenShareHandoff.readRequest(at: requestURL))
        XCTAssertEqual(kept.state, .cancelled)
        XCTAssertEqual(ScreenShareHandoff.start(for: kept, now: Date()), .cancel(requestID: "R1"))
    }

    func testStopDuringALiveBroadcastIsNotLostAndCanBeRepeated() throws {
        ScreenShareHandoff.writeRequest(id: "R1", state: .requested, at: requestURL)

        ScreenShareHandoff.cancelRequest(id: "R1", at: requestURL, runningBroadcast: .live(requestID: "R1"))
        ScreenShareHandoff.cancelRequest(id: "R1", at: requestURL, runningBroadcast: .live(requestID: "R1"))

        let kept = try XCTUnwrap(ScreenShareHandoff.readRequest(at: requestURL))
        XCTAssertTrue(ScreenShareHandoff.shouldEnd(liveRequestID: "R1", request: kept, now: Date()))
    }

    // MARK: Another screen's broadcast

    func testStopNeverLeavesALaterEndForABroadcastAnotherScreenStarts() {
        ScreenShareHandoff.writeRequest(id: "R1", state: .requested, at: requestURL)

        ScreenShareHandoff.cancelRequest(id: "R1", at: requestURL, runningBroadcast: .general)

        XCTAssertNil(ScreenShareHandoff.readRequest(at: requestURL), "nothing is left to end Chat's or Control Center's broadcast")
    }

    func testOneRequestNeverCancelsRenewsOrRemovesAnother() throws {
        ScreenShareHandoff.writeRequest(id: "R2", state: .requested, at: requestURL)
        let past = Date().addingTimeInterval(-10)
        try FileManager.default.setAttributes([.modificationDate: past], ofItemAtPath: requestURL.path)

        ScreenShareHandoff.cancelRequest(id: "R1", at: requestURL, runningBroadcast: nil)
        ScreenShareHandoff.renewRequest(id: "R1", at: requestURL)
        ScreenShareHandoff.removeRequest(id: "R1", at: requestURL)

        let kept = try XCTUnwrap(ScreenShareHandoff.readRequest(at: requestURL))
        XCTAssertEqual(kept.id, "R2")
        XCTAssertEqual(kept.state, .requested)
        XCTAssertEqual(kept.touchedAt.timeIntervalSince1970, past.timeIntervalSince1970, accuracy: 1)
    }

    func testRenewalMovesOnlyTheDateAndTheExtensionRemovesOnlyItsOwnRequest() throws {
        ScreenShareHandoff.writeRequest(id: "R1", state: .requested, at: requestURL)
        let past = Date().addingTimeInterval(-10)
        try FileManager.default.setAttributes([.modificationDate: past], ofItemAtPath: requestURL.path)

        ScreenShareHandoff.renewRequest(id: "R1", at: requestURL)
        let renewed = try XCTUnwrap(ScreenShareHandoff.readRequest(at: requestURL))
        XCTAssertEqual(renewed.state, .requested)
        XCTAssertGreaterThan(renewed.touchedAt, past.addingTimeInterval(5))

        ScreenShareHandoff.removeRequest(id: "R1", at: requestURL)
        XCTAssertNil(ScreenShareHandoff.readRequest(at: requestURL))
    }

    // MARK: The live marker's freshness

    func testMarkerIsReadOnlyWhileItsHeartbeatIsFresh() throws {
        let url = directory.appendingPathComponent("marker")
        try ScreenShareHandoff.Marker(token: "T1", owner: .general).data.write(to: url)

        XCTAssertNotNil(ScreenShareHandoff.readMarker(at: url, freshFor: 5))
        XCTAssertNil(ScreenShareHandoff.readMarker(at: url, freshFor: 5, now: Date().addingTimeInterval(6)))
    }
}
