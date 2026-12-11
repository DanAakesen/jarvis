import XCTest

/// Opens the Health overview (#2447) on the synthetic Health fixture and attaches a picture of each part of the page,
/// so a pull request's tap-test artifact shows the cards. It checks that the week card is drawn and that a card opens
/// its tab, where the Period menu is offered. Kept short: it shares the tap test's time limit. Synthetic fixture data
/// only.
final class JarvisHealthOverviewUITests: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0

    override func setUp() {
        continueAfterFailure = true
        app = XCUIApplication()
    }

    func testHealthOverview() {
        app.launchArguments = ["--screenshot-health-fixture"]
        app.launch()
        XCTAssertTrue(element("health.overview.week").waitForExistence(timeout: 30), "The Health overview did not open")
        picture("health-overview-top")
        app.swipeUp()
        picture("health-overview-middle")
        app.swipeUp()
        picture("health-overview-bottom")

        let steps = element("health.overview.steps")
        guard steps.waitForExistence(timeout: 5) else { return XCTFail("The overview has no Steps card") }
        tapClear(steps)
        XCTAssertTrue(element("health.span").waitForExistence(timeout: 5), "The Steps card did not open Steps")
        picture("health-steps")
    }

    /// Taps the part of a card that shows between the page header and the log buttons, scrolling it there first. A
    /// card half under the header still counts as hittable, so a plain tap can land on the header instead.
    private func tapClear(_ card: XCUIElement) {
        let window = app.frame
        let top = window.minY + window.height * 0.2, bottom = window.minY + window.height * 0.7
        for _ in 0..<6 {
            let frame = card.frame
            let low = max(frame.minY, top), high = min(frame.maxY, bottom)
            if high - low >= 44 {
                return point(frame.midX, (low + high) / 2).tap()
            }
            // A short drag of a third of the window, up when the card is below the band, down when above it.
            let distance = window.height / 3 * (frame.midY > bottom ? -1 : 1)
            let start = point(window.midX, window.midY)
            start.press(forDuration: 0.05, thenDragTo: point(window.midX, window.midY + distance))
        }
        XCTFail("The Steps card never showed between the header and the log buttons")
    }

    private func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    private func element(_ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func picture(_ name: String) {
        step += 1
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = String(format: "health-%02d-", step) + name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
