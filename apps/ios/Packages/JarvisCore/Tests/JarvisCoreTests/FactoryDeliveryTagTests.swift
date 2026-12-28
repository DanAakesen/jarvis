import XCTest
@testable import JarvisCore

final class FactoryDeliveryTagTests: XCTestCase {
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
}
