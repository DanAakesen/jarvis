import XCTest

/// Opens the Health overview (#2447) on the synthetic Health fixture and attaches pictures, so a pull request's
/// tap-test artifact shows the page: each part of the overview, the Energy card, every tab on the 13 weeks period and
/// the overview in the dark theme. It checks that the week card is drawn, that a card opens its tab and that the
/// Period menu changes the period. Kept short: it shares the tap test's time limit. Synthetic fixture data only.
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
        if scrollClear(element("health.overview.nutrition")) { picture("health-overview-energy") }

        let steps = element("health.overview.steps")
        guard steps.waitForExistence(timeout: 5), scrollClear(steps) else { return XCTFail("The Steps card never showed") }
        tapVisiblePart(of: steps)
        let period = element("health.span")
        XCTAssertTrue(period.waitForExistence(timeout: 5), "The Steps card did not open Steps")
        picture("health-steps")

        period.tap()
        let weeks = element("health.span.threeMonths")
        guard weeks.waitForExistence(timeout: 5) else { return XCTFail("The Period menu did not open") }
        weeks.tap()
        XCTAssertEqual(period.value as? String, "13 weeks", "The Period menu did not change the period")
        picture("health-steps-13-weeks")
        for tab in ["training", "sleep", "nutrition", "body"] {
            element("health.tab.\(tab)").tap()
            picture("health-\(tab)-13-weeks")
        }

        app.terminate()
        app.launchArguments = ["--screenshot-health-fixture", "--appearance-audit=dark-composer-radius"]
        app.launch()
        XCTAssertTrue(element("health.overview.week").waitForExistence(timeout: 30), "The dark overview did not open")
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
