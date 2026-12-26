import XCTest

/// Opens the Health overview (#2447) on the synthetic Health fixture and attaches pictures, so a pull request's
/// tap-test artifact shows the page: each part of the overview, Training and Nutrition on the 13 weeks period and the
/// overview in the dark theme. It checks that the Health Briefing is drawn, that a card opens its tab, that the Period
/// menu is in the bottom bar of all three tabs and keeps one selection across them, and that Overview, Training and
/// Nutrition are the only tabs. Kept short: it shares the tap test's time limit. Synthetic fixture data only.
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
        XCTAssertTrue(element("health.overview.briefing").waitForExistence(timeout: 30), "The Health overview did not open")
        picture("health-overview-top")
        app.swipeUp()
        picture("health-overview-middle")
        app.swipeUp()
        picture("health-overview-bottom")
        for removed in ["steps", "sleep", "body"] {
            XCTAssertFalse(element("health.tab.\(removed)").exists, "The removed \(removed) tab is still offered")
        }

        let training = element("health.overview.openTraining")
        guard training.waitForExistence(timeout: 5), scrollClear(training) else {
            return XCTFail("The Training card never showed")
        }
        let period = element("health.span")
        XCTAssertTrue(period.exists, "Overview has no Period menu")
        tapVisiblePart(of: training)
        XCTAssertTrue(training.waitForNonExistence(timeout: 5), "The Training card did not open Training")
        picture("health-training")

        period.tap()
        let weeks = app.buttons["13 weeks"]
        guard weeks.waitForExistence(timeout: 5) else { return XCTFail("The Period menu did not open") }
        weeks.tap()
        XCTAssertEqual(period.label, "Period: 13 weeks", "The Period menu did not change the period")
        picture("health-training-13-weeks")
        element("health.tab.nutrition").tap()
        XCTAssertEqual(period.label, "Period: 13 weeks", "Nutrition did not keep the period")
        picture("health-nutrition-13-weeks")
        element("health.tab.overview").tap()
        XCTAssertTrue(element("health.overview.briefing").waitForExistence(timeout: 5), "Overview did not return")
        XCTAssertEqual(period.label, "Period: 13 weeks", "Overview did not keep the period")

        app.terminate()
        app.launchArguments = ["--screenshot-health-fixture", "--appearance-audit=dark-composer-radius"]
        app.launch()
        XCTAssertTrue(element("health.overview.briefing").waitForExistence(timeout: 30), "The dark overview did not open")
        picture("health-overview-dark")
    }

    /// The band between the page header and the log buttons.
    private var band: (top: CGFloat, bottom: CGFloat) {
        let window = app.frame
        return (window.minY + window.height * 0.2, window.minY + window.height * 0.7)
    }

    /// Scrolls a card until at least a touch's height of it shows in the band. A card half under the header still
    /// counts as hittable, so a plain tap can land on the header instead.
    private func scrollClear(_ card: XCUIElement) -> Bool {
        let window = app.frame
        for _ in 0..<6 {
            let frame = card.frame
            if min(frame.maxY, band.bottom) - max(frame.minY, band.top) >= 44 { return true }
            // A short drag of a third of the window, up when the card is below the band, down when above it.
            let distance = window.height / 3 * (frame.midY > band.bottom ? -1 : 1)
            point(window.midX, window.midY).press(forDuration: 0.05, thenDragTo: point(window.midX, window.midY + distance))
        }
        return false
    }

    private func tapVisiblePart(of card: XCUIElement) {
        let frame = card.frame
        point(frame.midX, (max(frame.minY, band.top) + min(frame.maxY, band.bottom)) / 2).tap()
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
