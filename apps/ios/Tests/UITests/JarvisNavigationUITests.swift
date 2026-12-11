import XCTest

/// Taps the iPhone bottom navigation the way a finger does (#2395) and checks after every step that exactly one icon
/// is active, that it is the icon of the page on screen (by its accessibility state and by what is drawn), and that
/// More opens, its wheel scrolls under a finger, its gear opens Settings every time, and a held title still pins.
/// #2395 was two faults: an AttributeGraph cycle at launch froze the shell (the page changed under a bar that kept
/// Home active, and More never opened), and the wheel's lift gesture took every touch, so the wheel never scrolled.
/// Synthetic fixture data only.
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
        // Last, because a pin moves More along the bar: holding a title still lifts it and drops it onto the bar.
        openMore()
        holdInPlace()
        pinNotes()
    }

    /// Opens every page the navigation reaches (#2435: Usage, Proactive and Notes crashed on open): Home and Chat
    /// from the bar, each page in the More wheel, and Settings from the gear. After each one the app must still be
    /// running and the page's own content must be on screen. A crash is reported with the page that caused it, and
    /// the app is launched again so the remaining pages are still checked in the same run.
    func testEveryDestinationOpens() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        tapNavigation("chat", opens: .chat)
        tapNavigation("today", opens: .today)
        for page in Self.morePages { openFromMore(page) }
        openMore()
        openSettings("every-destination")
        XCTAssertEqual(app.state, .runningForeground, "The app stopped after opening Settings")
    }

    /// As on the owner's phone (#2435): the server's ETags and 304s, a Usage report at the 1,000-entry cap, a long
    /// Proactive log and 1,000 notes, with the cache on disk. Usage, Proactive and Notes open, and open once more
    /// after the app is started again with that cache. Each must answer within 3 s of opening.
    func testPagesOpenFromTheDeviceCache() {
        launch(["--ui-test-navigation", "--ui-test-today", "--ui-test-device-data", "--ui-test-large-notes"])
        for round in ["first", "cached"] {
            if round == "cached" {
                app.terminate()
                launch(app.launchArguments)
            }
            for page in [Page.proactive, .notes, .usage] {
                openFromMore(page, step: "\(round)-")
            }
        }
    }

    /// Opens a page from its row in the More wheel and expects it on screen with the app still running.
    private func openFromMore(_ page: Page, step prefix: String = "") {
        openMore()
        let row = element("navigation.\(page.rawValue)")
        guard row.waitForExistence(timeout: 3) else {
            attachTree("open-\(prefix)\(page.rawValue)-no-row")
            XCTFail("[open-\(prefix)\(page.rawValue)] the More wheel has no \(page.rawValue) row")
            return tapIcon("more")
        }
        point(row.frame.minX + 60, row.frame.midY).tap()
        expectPageOpened(page, name: "open-\(prefix)\(page.rawValue)")
    }

    /// The More pages in the wheel's order, and the element each one shows once its own content is on screen.
    private static let morePages: [Page] = [.status, .proactive, .calendar, .notes, .health, .softwareFactory, .usage]

    private static func rootElement(of page: Page) -> String {
        switch page {
        case .calendar: "calendar.page"
        case .softwareFactory: "factory.page"
        case .health: "health."
        default: "\(page.rawValue).scroll"
        }
    }

    /// The page's root element; Health has no single root, so any of its own elements counts.
    private func pageContent(_ page: Page) -> XCUIElement {
        let id = Self.rootElement(of: page)
        guard id.hasSuffix(".") else { return element(id) }
        return app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", id)).firstMatch
    }

    private func expectPageOpened(_ page: Page, name: String) {
        let started = Date()
        let opened = screen(page).waitForExistence(timeout: 10) && pageContent(page).waitForExistence(timeout: 10)
        let openSeconds = Date().timeIntervalSince(started)
        // A page that loads after it appears can still crash or block: give it two seconds, then time how long the
        // app takes to answer one accessibility query, which needs its main thread.
        _ = waitUntil(timeout: 2) { self.app.state != .runningForeground }
        let running = app.state == .runningForeground
        let asked = Date()
        _ = running && navButton("more").exists
        let busySeconds = Date().timeIntervalSince(asked)
        print("[timing] \(name): opened \(opened) after \(String(format: "%.1f", openSeconds)) s; answered after \(String(format: "%.1f", busySeconds)) s")
        XCTAssertTrue(running, "[\(name)] the app stopped running after opening \(page.rawValue) (state \(app.state.rawValue))")
        XCTAssertTrue(opened || !running, "[\(name)] \(page.rawValue) did not show \(Self.rootElement(of: page)) within 10 s")
        XCTAssertLessThan(busySeconds, 3, "[\(name)] the app did not answer for \(Int(busySeconds)) s after opening \(page.rawValue): its main thread was blocked")
        snapshot(name)
        if !running || !opened || busySeconds >= 3 {
            // A crash or a blocked app: start again on Home so the remaining pages are still opened in this run.
            app.terminate()
            launch(app.launchArguments)
        }
    }

    /// Holds Notes until it lifts and lets go where it is: no page opens and More stays open.
    private func holdInPlace() {
        let row = element("navigation.notes")
        guard row.waitForExistence(timeout: 3) else { return XCTFail("The More wheel has no Notes row") }
        point(row.frame.minX + 60, row.frame.midY).press(forDuration: 1.0)
        _ = waitUntil(timeout: 2) { self.screen(.notes).exists }
        XCTAssertFalse(screen(.notes).exists, "Letting go of a held title opened its page")
        XCTAssertTrue(moreSheet.exists, "Letting go of a held title closed More")
        record("hold-in-place", page: nil)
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

    /// A tap the shell missed (the page did not change within 5 s) is repeated once before the step fails: on two
    /// pull requests the first tap on Chat was lost at random on a busy Simulator.
    private func tapNavigation(_ id: String, opens page: Page) {
        tapIcon(id)
        var opened = screen(page).waitForExistence(timeout: 5)
        if !opened {
            tapIcon(id)
            opened = screen(page).waitForExistence(timeout: 5)
        }
        XCTAssertTrue(opened, "\(page.rawValue) did not open from the navigation")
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

    /// Holds Notes in the wheel until it lifts, drags it onto the navigation and expects it pinned there.
    private func pinNotes() {
        let row = element("navigation.notes")
        guard row.waitForExistence(timeout: 3), let bar = iconFrames["today"] else {
            return XCTFail("The More wheel has no Notes row")
        }
        let before = row.frame.midY
        point(row.frame.minX + 60, before).press(forDuration: 0.8, thenDragTo: point(app.frame.midX, bar.midY),
                                                 withVelocity: XCUIGestureVelocity(400), thenHoldForDuration: 0.3)
        let pinned = element("navigation.pin.notes").waitForExistence(timeout: 5)
        if !pinned { attachTree("pin-notes") }
        XCTAssertTrue(pinned, "Holding Notes and dropping it on the navigation did not pin it")
        // The lift holds the wheel still: Notes is back where it was, More is still open and no page opened.
        XCTAssertTrue(moreSheet.exists, "Pinning closed More")
        XCTAssertFalse(screen(.notes).exists, "Pinning Notes also opened it")
        XCTAssertTrue(row.exists && abs(row.frame.midY - before) < 5,
                      "The More wheel scrolled while a title was lifted (Notes \(before) -> \(row.exists ? row.frame.midY : -1))")
        // A picture only: the pin has moved More, so the icon positions read at launch no longer hold.
        snapshot("pin-notes")
    }

    // MARK: Checks

    private enum Page: String {
        case today, chat, settings, notes, status, proactive, calendar, health, softwareFactory, usage
    }

    /// Attaches a picture of the screen without judging the navigation.
    private func snapshot(_ name: String) {
        step += 1
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = String(format: "%02d-", step) + name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Asserts the navigation for the page shown, or for the open More menu when `page` is nil, and attaches a picture.
    private func record(_ name: String, page: Page?) {
        step += 1
        let expected: String? = page == nil ? "more" : (page == .settings ? nil : page?.rawValue)
        // The icon tint animates on every change: wait (up to 3 s) for the drawing to settle, then judge that frame.
        var shot = XCUIScreen.main.screenshot()
        _ = waitUntil(timeout: 3) {
            shot = XCUIScreen.main.screenshot()
            return self.drawingProblems(in: shot, expected: expected, name: name).isEmpty
        }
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
        for id in icons where navButton(id).exists {
            let isSelected = navButton(id).isSelected
            if id == expected {
                XCTAssertTrue(isSelected, "[\(name)] navigation.\(id) should be active")
            } else if id == "more" || page != nil {
                // Home and Chat keep their selected trait under the open More menu; only the drawing dims them.
                XCTAssertFalse(isSelected, "[\(name)] navigation.\(id) should not be active")
            }
        }
        for problem in drawingProblems(in: shot, expected: expected, name: name) { XCTFail(problem) }
    }

    /// What is drawn: the active icon is ink, the others faint ink (about 0.86 and 0.54 below the page behind). With
    /// no expected icon (Settings), no icon may stand out.
    private func drawingProblems(in shot: XCUIScreenshot, expected: String?, name: String) -> [String] {
        let weights = icons.map { (id: $0, weight: inkContrast(at: iconFrames[$0] ?? .zero, in: shot)) }
        let summary = weights.map { "\($0.id)=\(String(format: "%.3f", $0.weight))" }.joined(separator: " ")
        if let expected, let active = weights.first(where: { $0.id == expected }) {
            return weights.filter { $0.id != expected && active.weight <= $0.weight + Self.activeMargin }
                .map { _ in "[\(name)] \(expected) is not drawn as the active icon (\(summary))" }
        }
        let top = weights.map(\.weight).max() ?? 0
        let low = weights.map(\.weight).min() ?? 0
        return top - low < Self.activeMargin ? [] : ["[\(name)] an icon is drawn active on a page without one (\(summary))"]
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
