import XCTest

/// Taps the iPhone bottom navigation the way a finger does (#2395) and checks after every step that exactly one icon
/// is active, that it is the icon of the page on screen (by its accessibility state and by what is drawn), and that
/// More opens, scrolls, reaches Settings and opens again. #2395 was an AttributeGraph cycle at launch that froze the
/// shell: the page changed under a bar that kept Home active, and More never opened. Synthetic fixture data only.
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

    /// As on the device: the cold-start opening runs in its overlay window first; after the taps the app goes to the
    /// background and comes back (the privacy cover's overlay window), and the navigation must still answer.
    func testBottomNavigation() {
        launch(["--ui-test-navigation", "--ui-test-today", "--ui-test-opening"])
        exerciseNavigation()
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10), "The app did not go to the background")
        app.activate()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "The app did not come back")
        tapNavigation("chat", opens: .chat)
        openMore()
        tapIcon("more")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "More did not close after the background")
        tapNavigation("today", opens: .today)
    }

    // TEMPORARY (#2395): the same wheel drag on four sets of row gestures.
    func testWheelVariants() {
        var results = [String]()
        for variant in 0...3 {
            app = XCUIApplication()
            app.launchArguments = ["--ui-test-navigation", "--ui-test-today", "--wheel-diag=\(variant)"]
            app.launch()
            guard navButton("more").waitForExistence(timeout: 30) else { results.append("v\(variant): no bar"); continue }
            navButton("more").tap()
            let row = element("navigation.notes")
            guard row.waitForExistence(timeout: 5) else { results.append("v\(variant): no wheel"); continue }
            let frame = row.frame
            point(frame.minX + 60, frame.midY).press(forDuration: 0.05, thenDragTo: point(frame.minX + 60, frame.midY - 132),
                                                     withVelocity: XCUIGestureVelocity(400), thenHoldForDuration: 0.3)
            _ = waitUntil(timeout: 2) { !row.exists || abs(row.frame.midY - frame.midY) > 20 }
            let drag = row.exists ? String(format: "%.0f", row.frame.midY - frame.midY) : "gone"
            let sheetAfterDrag = moreSheet.exists
            var swipe = "-"
            if sheetAfterDrag, let wheel = app.scrollViews.allElementsBoundByIndex.last(where: { $0.frame.minX > 20 }) {
                let health = element("navigation.health")
                let before = health.exists ? health.frame.midY : 0
                wheel.swipeDown()
                _ = waitUntil(timeout: 2) { !health.exists || abs(health.frame.midY - before) > 20 }
                swipe = health.exists ? String(format: "%.0f", health.frame.midY - before) : "gone"
            }
            let line = "v\(variant): drag moved Notes \(drag), sheet open \(sheetAfterDrag), wheel swipeDown moved Health \(swipe), notes page \(screen(.notes).exists)"
            results.append(line)
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = "wheel-v\(variant)"
            shot.lifetime = .keepAlways
            add(shot)
            app.terminate()
        }
        print("WHEELDIAG " + results.joined(separator: " | "))
        let summary = XCTAttachment(string: results.joined(separator: " | "))
        summary.name = "wheel-variants"
        summary.lifetime = .keepAlways
        add(summary)
    }

    // MARK: Steps

    private func launch(_ arguments: [String]) {
        app.launchArguments = arguments
        app.launch()
        XCTAssertTrue(screen(.today).waitForExistence(timeout: 30), "Home is not shown after launch")
        // The opening and its overlay window end on their own; the navigation is usable once it is hittable.
        XCTAssertTrue(waitUntil(timeout: 30) { self.navButton("today").isHittable },
                      "The navigation is not hittable after launch")
        for id in icons { iconFrames[id] = navButton(id).frame }
        // The opening fades out over Home before it is gone; wait for Home's icon to be drawn as the active one.
        _ = waitUntil(timeout: 15) {
            let shot = XCUIScreen.main.screenshot()
            return self.inkContrast(at: self.iconFrames["today"] ?? .zero, in: shot)
                > self.inkContrast(at: self.iconFrames["chat"] ?? .zero, in: shot) + Self.activeMargin
        }
        record("launch", page: .today)
    }

    private func exerciseNavigation() {
        tapNavigation("chat", opens: .chat)
        openMore()
        openSettings("first")
        tapNavigation("today", opens: .today)
        openMore()
        scrollMore()
        openSettings("after-scroll")
        tapNavigation("today", opens: .today)
        openMore()
        tapIcon("more")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "More did not close on a second press")
        record("more-closed", page: .today)
        tapNavigation("chat", opens: .chat)
        tapNavigation("today", opens: .today)
        tapNavigation("chat", opens: .chat)
        openMore()
        openSettings("third")
        tapNavigation("today", opens: .today)
    }

    /// Taps the gear in the open More menu where a finger would, and expects Settings with More closed.
    private func openSettings(_ attempt: String) {
        let gear = element("navigation.settings")
        guard gear.waitForExistence(timeout: 5) else {
            attachTree("settings-\(attempt)-no-gear")
            return XCTFail("[settings-\(attempt)] the Settings gear is not in the open More menu")
        }
        // The gear's accessibility frame is the whole header row; the gear itself is drawn at its trailing end (the
        // last 44 pt, pushed 14 pt past the row), where a finger taps it.
        let frame = gear.frame
        point(frame.maxX + 14 - 22, frame.midY).tap()
        let opened = screen(.settings).waitForExistence(timeout: 5)
        if !opened { attachTree("settings-\(attempt)-not-opened") }
        XCTAssertTrue(opened, "[settings-\(attempt)] Settings did not open from More")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "[settings-\(attempt)] More stayed open")
        record("settings-\(attempt)", page: .settings)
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

    /// Drags the wheel up by three rows, as a finger does, from the Notes row in its middle. The menu must stay open,
    /// no page may open, and Notes must move (or leave the lazy wheel).
    private func scrollMore() {
        let row = element("navigation.notes")
        guard row.waitForExistence(timeout: 3) else { return XCTFail("The More wheel has no Notes row") }
        let frame = row.frame
        let start = point(frame.minX + 60, frame.midY)
        start.press(forDuration: 0.05, thenDragTo: point(frame.minX + 60, frame.midY - 132),
                    withVelocity: XCUIGestureVelocity(400), thenHoldForDuration: 0.3)
        let moved = waitUntil(timeout: 3) { !row.exists || abs(row.frame.midY - frame.midY) > 20 }
        if !moved || !moreSheet.exists { attachTree("more-scrolled") }
        XCTAssertTrue(moreSheet.exists, "Dragging the More wheel closed the menu")
        XCTAssertFalse(screen(.notes).exists, "Dragging the More wheel opened Notes instead of scrolling")
        XCTAssertTrue(moved, "The More wheel did not scroll (Notes stayed at \(frame.midY))")
        record("more-scrolled", page: nil)
    }

    // MARK: Checks

    private enum Page: String {
        case today, chat, settings, notes
    }

    /// Asserts the navigation for the page shown, or for the open More menu when `page` is nil, and attaches a picture.
    private func record(_ name: String, page: Page?) {
        step += 1
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = String(format: "%02d-", step) + name
        attachment.lifetime = .keepAlways
        add(attachment)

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
        // What is drawn: the active icon is ink, the others faint ink (about 0.86 and 0.54 below the page behind).
        let weights = icons.map { (id: $0, weight: inkContrast(at: iconFrames[$0] ?? .zero, in: shot)) }
        let summary = weights.map { "\($0.id)=\(String(format: "%.3f", $0.weight))" }.joined(separator: " ")
        if let expected, let active = weights.first(where: { $0.id == expected }) {
            for other in weights where other.id != expected {
                XCTAssertGreaterThan(active.weight, other.weight + Self.activeMargin,
                                     "[\(name)] \(expected) is not drawn as the active icon (\(summary))")
            }
        } else {
            let top = weights.map(\.weight).max() ?? 0
            let low = weights.map(\.weight).min() ?? 0
            XCTAssertLessThan(top - low, Self.activeMargin,
                              "[\(name)] an icon is drawn active on a page without one (\(summary))")
        }
    }

    /// How much darker the active icon's strokes are than an inactive icon's.
    private static let activeMargin = 0.15

    /// How far the darkest strokes in the region fall below its median (the page behind): the stroke colour, not
    /// how much the icon covers, so Home's filled door does not count as active.
    private func inkContrast(at frame: CGRect, in shot: XCUIScreenshot) -> Double {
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
        luma.sort()
        let darkest = luma.prefix(max(1, luma.count / 200))
        return luma[luma.count / 2] - darkest.reduce(0, +) / Double(darkest.count)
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
        tapPoint(frame)
    }

    private func tapPoint(_ frame: CGRect) { point(frame.midX, frame.midY).tap() }

    private func point(_ x: CGFloat, _ y: CGFloat) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y))
    }

    /// Attaches the app's accessibility tree (frames included) to explain a failed step.
    private func attachTree(_ name: String) {
        let attachment = XCTAttachment(string: app.debugDescription)
        attachment.name = String(format: "%02d-", step) + name + "-tree"
        attachment.lifetime = .keepAlways
        add(attachment)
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
