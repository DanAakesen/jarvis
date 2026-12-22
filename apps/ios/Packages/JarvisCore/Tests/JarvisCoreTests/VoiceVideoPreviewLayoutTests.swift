import XCTest
@testable import JarvisCore

final class VoiceVideoPreviewLayoutTests: XCTestCase {
    private let phone = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 150)

    func testLargeInTheTopRightWithRoomToSpare() {
        XCTAssertEqual(phone.width, 198)
        XCTAssertEqual(phone.height, 264)
        let center = phone.center(at: .topRight)
        XCTAssertEqual(center.x, 393 - 12 - 99)
        XCTAssertEqual(center.y, 6 + 132)
    }

    func testADragStopsAtTheMarginsAndAboveTheControls() {
        let position = phone.position(from: .topRight, byX: -2000, byY: 2000)
        XCTAssertEqual(position, .bottomLeft)
        let center = phone.center(at: position)
        XCTAssertEqual(center.x - phone.width / 2, 12)
        XCTAssertEqual(center.y + phone.height / 2, 759 - 150)
    }

    func testShrinksAboveTheKeyboardAndKeepsItsSideAfterARotation() {
        let typing = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 553)
        XCTAssertEqual(typing.width, 150)
        XCTAssertEqual(typing.height, 200)
        XCTAssertEqual(typing.center(at: .bottomLeft).y + typing.height / 2, 759 - 553)

        let landscape = VoiceVideoPreviewLayout(areaWidth: 759, areaHeight: 372, bottomClearance: 150)
        XCTAssertEqual(landscape.center(at: .bottomLeft).x - landscape.width / 2, 12)
        XCTAssertEqual(landscape.center(at: .bottomLeft).y + landscape.height / 2, 372 - 150)
    }

    func testTooLittleRoomKeepsTheButtonsAndDansPlace() {
        let tight = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 300, bottomClearance: 250)
        XCTAssertEqual(tight.width, 132)
        XCTAssertEqual(tight.height, 96)
        XCTAssertEqual(tight.position(from: .bottomRight, byX: 0, byY: -50).y, 1)
    }
}
