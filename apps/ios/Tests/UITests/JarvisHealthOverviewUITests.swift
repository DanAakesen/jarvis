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
        if !steps.isHittable { app.swipeDown() }
        guard steps.waitForExistence(timeout: 5) else { return XCTFail("The overview has no Steps card") }
        steps.tap()
        XCTAssertTrue(element("health.span").waitForExistence(timeout: 5), "The Steps card did not open Steps")
        picture("health-steps")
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
