import XCTest
@testable import JarvisCore

final class FactoryDeliveryTagTests: XCTestCase {
    /// Total 80, its parts 100 and 70, then three tags of 60, with a spacing of 10.
    private let widths: [Double] = [80, 100, 70, 60, 60, 60]

    private func lines(_ available: Double) -> [[Int]] {
        FactoryDeliveryTag.lines(widths: widths, parts: 2, spacing: 10, available: available)
    }

    func testTagsNameTheTotalAndItsPartsWithADecisionBeatingATest() {
        let tags = FactoryDeliveryTag.counts(needsDan: 1, tests: 3, working: 2, queued: 0, done: 5)
        XCTAssertEqual(
            tags.map(\.title),
            ["4 need you", "3 awaiting test", "1 decision", "2 working", "0 queued", "5 done"]
        )
        XCTAssertEqual(tags.map(\.role), [.decision, .test, .decision, .working, .queued, .done])
    }

    func testTagsAreBlueForTestsAloneAndLeaveThePartsOutWhenNothingNeedsDan() {
        let tests = FactoryDeliveryTag.counts(needsDan: 0, tests: 2, working: 0, queued: 0, done: 0)
        XCTAssertEqual(Array(tests.map(\.role).prefix(3)), [.test, .test, nil])

        let quiet = FactoryDeliveryTag.counts(needsDan: 0, tests: 0, working: 0, queued: 0, done: 0)
        XCTAssertEqual(quiet.map(\.kind), [.needsYou, .working, .queued, .done])
        XCTAssertNil(quiet[0].role)
    }

    func testLinesKeepTheTotalWithItsPartsUntilTheyNoLongerFit() {
        XCTAssertEqual(lines(.infinity), [[0, 1, 2, 3, 4, 5]])
        XCTAssertEqual(lines(480), [[0, 1, 2, 3, 4, 5]])
        XCTAssertEqual(lines(479), [[0, 1, 2], [3, 4, 5]])
        XCTAssertEqual(lines(269), [[0], [1, 2], [3, 4, 5]])
    }

    func testLinesWrapAGroupThatIsStillTooWideAndNeverDropATag() {
        XCTAssertEqual(lines(150), [[0], [1], [2], [3, 4], [5]])
        XCTAssertEqual(lines(0), [[0], [1], [2], [3], [4], [5]])
        XCTAssertEqual(
            FactoryDeliveryTag.lines(widths: [80, 60, 60, 60], parts: 0, spacing: 10, available: 200),
            [[0], [1, 2, 3]]
        )
    }
}
