import XCTest

final class SharedUIInteractionTests: XCTestCase {
    func testChatNavigationAndComposerAtNormalTextSize() {
        exerciseChat(accessibilitySize: false)
    }

    func testChatNavigationAndComposerAtAccessibilityTextSize() {
        exerciseChat(accessibilitySize: true)
    }

    private func exerciseChat(accessibilitySize: Bool) {
        let app = XCUIApplication()
        app.launchArguments = ["--watch-fixture"]
        if accessibilitySize {
            app.launchArguments.append("--watch-accessibility-size")
        }
        app.launch()

        let chat = app.buttons["Chat"]
        XCTAssertTrue(chat.waitForExistence(timeout: 10), "Watch dashboard Chat action should appear")
        XCTAssertTrue(chat.isHittable, "Watch dashboard Chat action should be tappable")
        chat.tap()

        let composer = app.textFields["watch.chat.editDraft"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10), "Chat composer should appear after navigation")
        XCTAssertTrue(composer.isHittable, "Chat composer should remain available at the selected text size")
        composer.tap()
        composer.typeText("Synthetic test")

        let send = app.buttons["Send message"]
        XCTAssertTrue(send.waitForExistence(timeout: 5), "Send control should appear for the synthetic draft")
        XCTAssertTrue(send.isEnabled, "Send control should be enabled for the synthetic draft")
        XCTAssertEqual(composer.value as? String, "Synthetic test", "The synthetic draft should remain visible")

        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = accessibilitySize ? "Watch accessibility chat interaction" : "Watch normal chat interaction"
        attachment.lifetime = .keepAlways
        add(attachment)
        app.terminate()
    }
}
