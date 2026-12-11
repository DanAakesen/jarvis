import XCTest

/// Taps the iPhone bottom navigation the way a finger does (#2395) and checks after every step that exactly one icon
/// is active, that it is the icon of the page on screen (by its accessibility state and by what is drawn), and that
/// More opens, scrolls, reaches Settings and opens again. Synthetic fixture data only: no network, no owner data.
final class JarvisNavigationUITests: XCTestCase {
    private var app: XCUIApplication!
    private var step = 0
    /// Where the navigation's icons are, read once at launch. Taps go to these points, as a finger would, so a tap
    /// lands even while the open More menu hides the navigation from accessibility.
    private var iconFrames: [String: CGRect] = [:]
    private let icons = ["today", "chat", "more"]

    override func setUp() {
        continueAfterFailure = true
        app = XCUIApplication()
    }

    /// The fixture shell straight away, as the screenshot captures start it.
    func testBottomNavigation() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        exerciseNavigation()
    }

    /// As on the device: the cold-start opening runs in its overlay window first, then the app goes to the background
    /// and comes back (the privacy cover's overlay window), then the same taps again.
    func testBottomNavigationAfterOpeningAndBackground() {
        launch(["--ui-test-navigation", "--ui-test-today", "--ui-test-opening"])
        exerciseNavigation()
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10), "The app did not go to the background")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "The app did not come back")
        exerciseNavigation()
    }

    // MARK: Steps

    private func launch(_ arguments: [String]) {
        // TEMPORARY (#2395): diagnostic variants from CI.
        let extra = ProcessInfo.processInfo.environment["NAV_EXTRA_ARGS"].map { $0.split(separator: " ").map(String.init) } ?? []
        app.launchArguments = arguments + extra
        app.launch()
        XCTAssertTrue(screen(.today).waitForExistence(timeout: 30), "Home is not shown after launch")
        // The opening and its overlay window end on their own; the navigation is usable once it is hittable.
        XCTAssertTrue(waitUntil(timeout: 30) { self.navButton("today").isHittable },
                      "The navigation is not hittable after launch")
        for id in icons { iconFrames[id] = navButton(id).frame }
        // The opening fades out over Home before it is gone; wait for Home's icon to be drawn as the active one.
        _ = waitUntil(timeout: 15) {
            let shot = XCUIScreen.main.screenshot()
            return self.inkWeight(at: self.iconFrames["today"] ?? .zero, in: shot)
                > 1.4 * self.inkWeight(at: self.iconFrames["chat"] ?? .zero, in: shot)
        }
        record("launch", page: .today)
    }

    private func exerciseNavigation() {
        tapNavigation("chat", opens: .chat)
        openMore()
        scrollMore()
        tap(element("navigation.settings"), "Settings")
        XCTAssertTrue(screen(.settings).waitForExistence(timeout: 5), "Settings did not open from More")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "More stayed open after Settings")
        record("settings", page: .settings)
        tapNavigation("today", opens: .today)
        openMore()
        tapIcon("more")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "More did not close on a second press")
        record("more-closed", page: .today)
        tapNavigation("chat", opens: .chat)
        tapNavigation("today", opens: .today)
        tapNavigation("chat", opens: .chat)
        openMore()
        tap(element("navigation.settings"), "Settings")
        XCTAssertTrue(screen(.settings).waitForExistence(timeout: 5), "Settings did not open from More the second time")
        record("settings-again", page: .settings)
        tapNavigation("today", opens: .today)
    }

    private func tapNavigation(_ id: String, opens page: Page) {
        tapIcon(id)
        XCTAssertTrue(screen(page).waitForExistence(timeout: 5), "\(page.rawValue) did not open from the navigation")
        record("tap-\(id)", page: page)
    }

    private func openMore() {
        tapIcon("more")
        XCTAssertTrue(moreSheet.waitForExistence(timeout: 5), "More did not open")
        record("more-open", page: nil)
    }

    private func scrollMore() {
        let row = element("navigation.notes")
        guard row.waitForExistence(timeout: 3) else { return XCTFail("The More wheel has no Notes row") }
        let before = row.frame.midY
        row.swipeUp()
        let moved = waitUntil(timeout: 3) { abs(row.frame.midY - before) > 20 || !row.isHittable }
        XCTAssertTrue(moved, "The More wheel did not scroll (Notes stayed at \(before))")
        record("more-scrolled", page: nil)
    }

    // MARK: Checks

    private enum Page: String {
        case today, chat, settings
    }

    /// Asserts the navigation for the page shown, or for the open More menu when `page` is nil, and attaches a picture.
    private func record(_ name: String, page: Page?) {
        step += 1
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = String(format: "%02d-", step) + name
        attachment.lifetime = .keepAlways
        add(attachment)
        // TEMPORARY (#2395): what each point of the tree believes the page is.
        let probes = ["gate", "content", "contentsub", "shell", "shellsub"].map { id -> String in
            let probe = element("diag.\(id)")
            return "\(id)=" + (probe.exists ? probe.label : "missing")
        }
        print("DIAGPROBE [\(name)] " + probes.joined(separator: " "))

        if page != nil {
            for id in icons {
                XCTAssertEqual(app.buttons.matching(identifier: "navigation.\(id)").count, 1,
                               "[\(name)] there must be exactly one navigation.\(id) button")
            }
        }
        let expected: String? = page == nil ? "more" : (page == .settings ? nil : page?.rawValue)
        for id in icons where navButton(id).exists {
            let isSelected = navButton(id).isSelected
            if id == expected {
                XCTAssertTrue(isSelected, "[\(name)] navigation.\(id) should be active")
            } else if id == "more" || page != nil {
                // Home and Chat keep their selected trait under the open More menu; only the drawing dims them.
                XCTAssertFalse(isSelected, "[\(name)] navigation.\(id) should not be active")
            }
        }
        // What is drawn: the active icon is ink, the others faint, so the active one stands out from the page behind.
        let weights = icons.map { (id: $0, weight: inkWeight(at: iconFrames[$0] ?? .zero, in: shot)) }
        let summary = weights.map { "\($0.id)=\(String(format: "%.3f", $0.weight))" }.joined(separator: " ")
        if let expected, let active = weights.first(where: { $0.id == expected }) {
            for other in weights where other.id != expected {
                XCTAssertGreaterThan(active.weight, other.weight * 1.4,
                                     "[\(name)] \(expected) is not drawn as the active icon (\(summary))")
            }
        } else {
            let top = weights.map(\.weight).max() ?? 0
            let low = weights.map(\.weight).min() ?? 0
            XCTAssertLessThan(top, low * 1.4 + 0.002, "[\(name)] an icon is drawn active on a page without one (\(summary))")
        }
    }

    /// The mean distance of each pixel's brightness from the region's median: an ink icon scores far above a faint one.
    private func inkWeight(at frame: CGRect, in shot: XCUIScreenshot) -> Double {
        guard !frame.isEmpty, let image = shot.image.cgImage else { return 0 }
        let scale = CGFloat(image.width) / shot.image.size.width
        let rect = CGRect(x: frame.minX * scale, y: frame.minY * scale,
                          width: frame.width * scale, height: frame.height * scale).integral
        guard let crop = image.cropping(to: rect) else { return 0 }
        let width = crop.width, height = crop.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
        context.draw(crop, in: CGRect(x: 0, y: 0, width: width, height: height))
        var luma = [Double]()
        luma.reserveCapacity(width * height)
        for index in stride(from: 0, to: pixels.count, by: 4) {
            luma.append((0.2126 * Double(pixels[index]) + 0.7152 * Double(pixels[index + 1])
                + 0.0722 * Double(pixels[index + 2])) / 255)
        }
        guard !luma.isEmpty else { return 0 }
        let median = luma.sorted()[luma.count / 2]
        return luma.reduce(0) { $0 + abs($1 - median) } / Double(luma.count)
    }

    // MARK: Elements

    private var moreSheet: XCUIElement { element("navigation.moreSheet") }

    private func navButton(_ id: String) -> XCUIElement { app.buttons["navigation.\(id)"].firstMatch }

    private func screen(_ page: Page) -> XCUIElement { element("screen.\(page.rawValue)") }

    private func element(_ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func tapIcon(_ id: String) {
        guard let frame = iconFrames[id], !frame.isEmpty else { return XCTFail("navigation.\(id) was not found at launch") }
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
    }

    private func tap(_ element: XCUIElement, _ name: String) {
        guard element.waitForExistence(timeout: 5) else { return XCTFail("\(name) is not on screen") }
        element.tap()
    }

    private func waitUntil(timeout: TimeInterval, _ condition: @escaping () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        } while Date() < deadline
        return condition()
    }
}
