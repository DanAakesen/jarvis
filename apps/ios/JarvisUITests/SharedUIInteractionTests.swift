import XCTest

final class SharedUIInteractionTests: XCTestCase {
    func testThemeAndAccessibilityControlsRespondAtNormalSize() {
        exerciseGallery(accessibilitySize: false)
    }

    func testThemeAndAccessibilityControlsRespondAtAccessibilitySize() {
        exerciseGallery(accessibilitySize: true)
    }

    private func exerciseGallery(accessibilitySize: Bool) {
        let app = XCUIApplication()
        app.launchArguments = ["--component-gallery"]
        if accessibilitySize {
            app.launchArguments.append("--gallery-accessibility-size")
        }
        app.launch()

        let compact = app.buttons["gallery.themeProfile.compact"]
        let spacious = app.buttons["gallery.themeProfile.spacious"]
        let reset = app.buttons["gallery.themeProfile.reset"]
        let largeText = app.switches["gallery.accessibility.largeText"]

        scrollUntilHittable(compact, in: app)
        XCTAssertTrue(compact.isHittable, "Compact theme control should be reachable")
        compact.tap()
        XCTAssertEqual(compact.value as? String, "Selected")
        XCTAssertEqual(spacious.value as? String, "Not selected")
        scrollUntilHittable(spacious, in: app)
        XCTAssertTrue(spacious.isHittable, "Spacious theme control should remain reachable")
        spacious.tap()
        XCTAssertEqual(spacious.value as? String, "Selected")
        XCTAssertEqual(compact.value as? String, "Not selected")

        scrollUntilHittable(largeText, in: app)
        XCTAssertTrue(largeText.isHittable, "Accessibility preview should remain reachable")
        XCTAssertEqual(largeText.value as? String, accessibilitySize ? "1" : "0")
        largeText.tap()
        XCTAssertEqual(largeText.value as? String, accessibilitySize ? "0" : "1")

        scrollUntilHittable(reset, in: app)
        XCTAssertTrue(reset.isHittable, "Reset control should remain reachable after changing text size")
        reset.tap()
        XCTAssertEqual(compact.value as? String, "Not selected")
        XCTAssertEqual(spacious.value as? String, "Not selected")
        attachScreenshot(from: app, named: accessibilitySize ? "iPhone accessibility shared UI" : "iPhone normal shared UI")
        app.terminate()
    }

    private func scrollUntilHittable(_ element: XCUIElement, in app: XCUIApplication) {
        let scroll = app.scrollViews.firstMatch
        for _ in 0..<8 where !element.isHittable {
            if scroll.exists { scroll.swipeUp() } else { app.swipeUp() }
        }
    }

    private func attachScreenshot(from app: XCUIApplication, named name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
