import XCTest
@testable import JarvisCore

final class VoiceVideoPreviewLayoutTests: XCTestCase {
    private let phone = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 150)

    func testSynapsePlacesTheUndraggedPreviewBelowAllThreeActionsAndKeepsButtonRoom() {
        for width in [156.0, 246.0] {
            let frame = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 664, bottomClearance: 0, targetWidth: width)
            let center = frame.center(at: frame.belowActions(336))
            XCTAssertEqual(center.x, 196.5)
            XCTAssertEqual(center.y - frame.height / 2, 336, accuracy: 0.001)
            XCTAssertEqual(frame.width, width)
            XCTAssertEqual(frame.height, width * 4 / 3)
            XCTAssertGreaterThanOrEqual(frame.width - 2 * frame.buttonInset, 3 * 44)
        }
    }

    func testSmallInTheTopRightWithRoomToSpare() {
        XCTAssertEqual(phone.width, 156)
        XCTAssertEqual(phone.height, 208)
        let center = phone.center(at: .topRight)
        XCTAssertEqual(center.x, 393 - 12 - 78)
        XCTAssertEqual(center.y, 6 + 104)
    }

    func testAnUprightCameraPictureHoldsThreeButtonsWithRoomBesideThem() {
        let layout = VoiceVideoPreviewLayout(
            areaWidth: 440, areaHeight: 860, bottomClearance: 150, pictureAspect: 9.0 / 16
        )
        XCTAssertEqual(layout.pictureWidth, 156)
        XCTAssertEqual(layout.pictureHeight, 277.333, accuracy: 0.001)
        XCTAssertEqual(layout.width, layout.pictureWidth)
        XCTAssertEqual(layout.buttonInset, 12)
    }

    func testTakesThePicturesShapeSoNoStripIsLeftBesideIt() {
        let wide = VoiceVideoPreviewLayout(areaWidth: 393, areaHeight: 759, bottomClearance: 150, pictureAspect: 16.0 / 9)
        XCTAssertEqual(wide.pictureWidth, 156)
        XCTAssertEqual(wide.pictureHeight, 87.75, accuracy: 0.001)

        // Above the keyboard the picture is narrower than the buttons, which keep their room.
        let typing = VoiceVideoPreviewLayout(
            areaWidth: 393, areaHeight: 759, bottomClearance: 553, pictureAspect: 9.0 / 16
        )
        XCTAssertEqual(typing.pictureWidth, 112.5)
        XCTAssertEqual(typing.pictureHeight, 200)
        XCTAssertEqual(typing.width, 132)
        XCTAssertEqual(typing.buttonInset, 0)
        XCTAssertEqual(typing.center(at: .topRight).x + typing.width / 2, 393 - 12)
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
