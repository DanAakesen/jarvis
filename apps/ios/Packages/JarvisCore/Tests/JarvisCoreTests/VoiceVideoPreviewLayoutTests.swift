import XCTest
@testable import JarvisCore

final class VoiceVideoPreviewLayoutTests: XCTestCase {
    private let phone = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 150)

    func testSmallInTheTopRightWithRoomToSpare() {
        XCTAssertEqual(phone.width, 152)
        XCTAssertEqual(phone.height, 202.667, accuracy: 0.001)
        let center = phone.center(at: .topRight)
        XCTAssertEqual(center.x, 393 - 12 - 76)
        XCTAssertEqual(center.y, 6 + 101.333, accuracy: 0.001)
    }

    func testTakesThePicturesShapeSoNoStripIsLeftBesideIt() {
        let upright = VoiceVideoPreviewLayout(
            areaWidth: 393, areaHeight: 759, bottomClearance: 150, pictureAspect: 9.0 / 16
        )
        XCTAssertEqual(upright.pictureWidth, 114, accuracy: 0.001)
        XCTAssertEqual(upright.pictureHeight, 202.667, accuracy: 0.001)
        XCTAssertEqual(upright.width, 132)
        XCTAssertEqual(upright.center(at: .topRight).x + upright.width / 2, 393 - 12)

        let wide = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 150, pictureAspect: 16.0 / 9)
        XCTAssertEqual(wide.pictureWidth, 152)
        XCTAssertEqual(wide.pictureHeight, 85.5, accuracy: 0.001)

        // Above the keyboard the picture is narrower than the buttons, which keep their room.
        let typing = VoiceVideoPreviewLayout(
            areaWidth: 393, areaHeight: 759, bottomClearance: 553, pictureAspect: 9.0 / 16
        )
        XCTAssertEqual(typing.pictureWidth, 112.5)
        XCTAssertEqual(typing.pictureHeight, 200)
        XCTAssertEqual(typing.width, 132)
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
