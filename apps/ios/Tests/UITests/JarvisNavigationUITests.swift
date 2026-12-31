import XCTest

/// Taps the iPhone bottom navigation the way a finger does (#2395) and checks after every step that exactly one icon
/// is active, that it is the icon of the page on screen (by its accessibility state and by what is drawn), and that
/// More opens, its wheel scrolls under a finger, its Settings row opens Settings every time, and a held title still
/// pins.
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
        removeEveryPin()
        var order = barOrder()
        let gap = order.firstIndex(of: "more") ?? 2
        openMore()
        holdInPlace()
        pinNotes(at: gap)
        closeMore(at: slot(gap + 1, of: 4))
        order.insert("notes", at: gap)
        expectBarOrder(order, "Notes did not land in the slot before More")
        tapNavigation("chat", opens: .chat)
        // Later tests open Notes from More, so it goes back there.
        removeEveryPin()
    }

    /// Arranging the bar with real gestures. A page held in More drops into the slot it is over, and on a full bar
    /// only a pin takes it. Holding any icon arranges the bar and drags that icon in the same gesture, a pin's minus
    /// removes only that pin, a tap outside only finishes, and the order is kept over a restart.
    func testArrangingTheBottomBar() {
        let arguments = ["--ui-test-navigation", "--ui-test-today"]
        launch(arguments)
        let search = element("search.open")
        XCTAssertTrue(search.waitForExistence(timeout: 10), "Home has no Search button")
        let searchFrame = search.frame
        removeEveryPin()
        expectBarOrder(["today", "chat", "more"], "Without pins the bar is Home, Chat, More")

        openMore()
        drag(.notes, to: slot(2, of: 4))
        drag(.calendar, to: slot(0, of: 5))
        closeMore(at: slot(4, of: 5))
        expectBarOrder(["calendar", "today", "chat", "notes", "more"], "A page did not drop into the slot it was over")

        openMore()
        drag(.health, to: slot(1, of: 5), pins: false)
        closeMore(at: slot(4, of: 5))
        expectBarOrder(["calendar", "today", "chat", "notes", "more"], "A drop over Home on a full bar removed a pin")
        openMore()
        drag(.health, to: slot(3, of: 5))
        closeMore(at: slot(4, of: 5))
        expectBarOrder(["calendar", "today", "chat", "health", "more"], "Health did not replace the pin it was dropped on")

        holdAndDrag("navigation.more", to: slot(0, of: 5))
        let done = element("navigation.edit.done")
        XCTAssertTrue(done.waitForExistence(timeout: 5), "Holding More did not arrange the bar")
        expectBarOrder(["more", "calendar", "today", "chat", "health"], "More did not move in the same gesture")
        XCTAssertFalse(moreSheet.exists, "Dragging More opened it")
        XCTAssertFalse(element("navigation.remove.today").exists, "A fixed icon offers a minus")
        element("navigation.remove.calendar").tap()
        expectBarOrder(["more", "today", "chat", "health"], "The minus did not remove only Calendar")
        XCTAssertTrue(done.exists, "Removing a pin left the edit")
        // While arranging, a drag needs no long hold; one that ends above the bar changes nothing.
        holdAndDrag("navigation.chat", to: slot(0, of: 4), hold: 0.2)
        expectBarOrder(["chat", "more", "today", "health"], "Chat did not move")
        holdAndDrag("navigation.pin.health", to: point(app.frame.midX, app.frame.midY), hold: 0.2)
        expectBarOrder(["chat", "more", "today", "health"], "A drop off the bar changed it")

        point(searchFrame.midX, searchFrame.midY).tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !done.exists }, "A tap outside did not finish arranging")
        XCTAssertFalse(element("search.field").waitForExistence(timeout: 2), "The finishing tap reached Search")
        XCTAssertTrue(screen(.today).exists, "Arranging left Home")
        point(searchFrame.midX, searchFrame.midY).tap()
        XCTAssertTrue(element("search.field").waitForExistence(timeout: 5), "The next tap did not reach Search")
        element("search.close").tap()
        navButton("chat").tap()
        XCTAssertTrue(screen(.chat).waitForExistence(timeout: 5), "Chat did not open after arranging")

        app.terminate()
        launch(arguments)
        expectBarOrder(["chat", "more", "today", "health"], "The order was not kept over a restart")
        // Leave the bar as the other tests expect it.
        holdAndDrag("navigation.today", to: slot(0, of: 4))
        removeEveryPin()
        expectBarOrder(["today", "chat", "more"], "The bar was not put back")
    }

    /// Opens every page the navigation reaches (#2435: Usage, Proactive and Notes crashed on open): Home and Chat
    /// from the bar, each page in the More wheel, and Settings from its wheel row. After each one the app must still be
    /// running and the page's own content must be on screen. A crash is reported with the page that caused it, and
    /// the app is launched again so the remaining pages are still checked in the same run.
    func testEveryDestinationOpens() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        // A pinned page is not in More, so every pin comes off first.
        removeEveryPin()
        tapNavigation("chat", opens: .chat)
        tapNavigation("today", opens: .today)
        for page in Self.morePages { openFromMore(page) }
        openMore()
        openSettings("every-destination")
        XCTAssertEqual(app.state, .runningForeground, "The app stopped after opening Settings")
    }

    /// Voice opens from both of its entry points, Home's and Chat's Voice buttons, and shows its real controls (CC,
    /// mute, add and End) before any of them is used. The app must keep running, and End must answer: the call stays
    /// interruptible. The fixture call is synthetic, with no microphone and no network.
    func testVoiceOpensFromHomeAndChat() {
        for entry in [("Home", "today.voice", Page.today), ("Chat", "chat.mode", .chat)] {
            launch(["--ui-test-navigation", "--ui-test-today"])
            if entry.2 == .chat { tapNavigation("chat", opens: .chat) }
            let open = element(entry.1)
            XCTAssertTrue(open.waitForExistence(timeout: 10), "[\(entry.0)] the Voice button is missing")
            open.tap()
            let opened = screen(.voice).waitForExistence(timeout: 30)
            let running = app.state == .runningForeground
            XCTAssertTrue(running, "[\(entry.0)] the app stopped running when Voice opened (state \(app.state.rawValue))")
            guard opened, running else {
                attachTree("voice-from-\(entry.0)-not-open")
                XCTFail("[\(entry.0)] Voice did not open")
                app.terminate()
                continue
            }
            for control in ["voice.captions", "voice.mic", "voice.add", "voice.end"] {
                XCTAssertTrue(element(control).waitForExistence(timeout: 10), "[\(entry.0)] \(control) is missing")
            }
            let end = element("voice.end")
            XCTAssertTrue(waitUntil(timeout: 10) { end.isHittable }, "[\(entry.0)] End cannot be tapped")
            snapshot("voice-from-\(entry.0)")
            end.tap()
            // The call ends; where the app goes next depends on where Voice was opened, so only liveness is checked.
            _ = waitUntil(timeout: 3) { self.app.state != .runningForeground }
            XCTAssertEqual(app.state, .runningForeground, "[\(entry.0)] the app stopped after End")
            app.terminate()
        }
    }

    /// The Home briefing card (the Today card's replacement) swipes between the fixture's messages, from its text and
    /// its foot, and takes the eye on the one shown, which then leaves. One message left stays through a swipe. There is
    /// no paging row, vote, dismissal, Health button or way to ask for a new briefing.
    func testHomeBriefingCardPagesAndMarksOnlyTheShownMessage() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        let item = element("today.briefing.item")
        XCTAssertTrue(item.waitForExistence(timeout: 10), "The Home briefing card shows a message")
        let first = item.label
        XCTAssertEqual(item.value as? String, "1 of 3", "VoiceOver hears where it is")
        let eye = element("today.briefing.seen")
        XCTAssertLessThan(eye.frame.minY, item.frame.minY, "The eye lies over the card's top, above the message's first line")
        XCTAssertGreaterThanOrEqual(eye.frame.maxX, item.frame.maxX, "The eye sits at the card's top right")
        item.swipeLeft()
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").label != first }, "A swipe shows another message")
        XCTAssertEqual(element("today.briefing.item").value as? String, "2 of 3")
        XCTAssertFalse(element("today.briefing.seen").isSelected, "Swiping marks nothing")
        let second = element("today.briefing.item").label
        element("today.briefing.seen").tap()
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").value as? String == "2 of 2" },
                      "The seen message leaves")
        XCTAssertNotEqual(element("today.briefing.item").label, second, "The next one takes its place")
        element("today.briefing.item").swipeRight()
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").label == first }, "Swiping back returns")
        XCTAssertFalse(element("today.briefing.seen").isSelected, "Only the pressed message is marked")
        // The blank part of the foot, beside Continue in Chat.
        let footY = element("today.briefing.chat").frame.midY
        let text = element("today.briefing.item").frame
        point(text.minX + text.width * 0.4, footY).press(forDuration: 0.05, thenDragTo: point(text.minX, footY))
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").value as? String == "2 of 2" },
                      "The foot pages too")
        element("today.briefing.seen").tap()
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").label == first },
                      "The one left takes its place")
        element("today.briefing.item").swipeLeft()
        element("today.briefing.item").swipeRight()
        XCTAssertEqual(element("today.briefing.item").label, first, "One message stays through a swipe")
        XCTAssertFalse(element("today.briefing.seen").isSelected, "Swiping marks nothing")
        // The card takes a sideways drag also with one message, so one across Continue in Chat never presses it. With
        // the card's swipe off, the button gets the whole drag and opens Chat.
        let chat = element("today.briefing.chat")
        XCTAssertTrue(waitUntil(timeout: 5) { chat.isEnabled }, "Continue in Chat is offered")
        let button = chat.frame
        point(button.minX + 10, button.midY)
            .press(forDuration: 0.05, thenDragTo: point(button.maxX - 10, button.midY))
        XCTAssertFalse(screen(.chat).waitForExistence(timeout: 3), "A swipe is not a press")
        for gone in ["today.briefing.previous", "today.briefing.next", "today.briefing.position", "today.briefing.up",
                     "today.briefing.down", "today.briefing.dismiss", "today.briefing.openHealth"] {
            XCTAssertFalse(element(gone).exists, gone)
        }
        XCTAssertFalse(app.buttons["Look again"].exists, "The card cannot ask for a new briefing")
        element("today.briefing.seen").tap()
        XCTAssertTrue(element("today.briefing.caughtUp").waitForExistence(timeout: 5), "All seen says so")
        XCTAssertFalse(element("today.briefing.seen").exists, "No eye without a message")
    }

    /// Continue in Chat after paging carries the message on screen, not the one the card opened on.
    func testHomeBriefingContinueCarriesThePagedMessage() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        XCTAssertTrue(element("today.briefing.item").waitForExistence(timeout: 10), "The Home briefing card shows a message")
        element("today.briefing.item").swipeLeft()
        XCTAssertTrue(waitUntil(timeout: 5) { self.element("today.briefing.item").value as? String == "2 of 3" })
        element("today.briefing.chat").tap()
        XCTAssertTrue(screen(.chat).waitForExistence(timeout: 5), "Chat opens")
        let named = NSPredicate(format: "label ENDSWITH %@", ": The Novaro invoice is due Friday")
        XCTAssertTrue(app.staticTexts.matching(named).firstMatch.waitForExistence(timeout: 5), "Chat names that message")
    }

    func testHomeDeliveryCardOpensTheFactory() {
        launch(["--ui-test-navigation", "--ui-test-today", "--ui-test-delivery"])
        let card = element("home.delivery")
        XCTAssertTrue(card.waitForExistence(timeout: 10), "Home shows the delivery card")
        let decisions = element("home.delivery.decisions")
        for _ in 0..<3 where !decisions.isHittable { element("today.list").swipeUp() }
        decisions.tap()
        XCTAssertTrue(screen(.softwareFactory).waitForExistence(timeout: 10), "The count opens the Factory")
    }

    /// Every catalogued view's body type stays well below the size that overflowed the iPhone main thread's 1 MB stack
    /// (#2454: Notes, Proactive, Usage and an opened calendar event on iOS 27.3; the Simulator's 8 MB main thread never
    /// shows it). The app's probe resolves each body type on a thread of its own, measures the stack it touched and
    /// checks the type's size; the largest are printed for the log. Sections erased at `jarvisTypeBoundary` are
    /// checked when `testEveryDestinationOpens` opens their page.
    func testEveryViewTypeFitsTheMainThreadStack() {
        app.launchArguments = ["--ui-test-view-types"]
        app.launch()
        let report = app.staticTexts["viewTypes.report"]
        XCTAssertTrue(report.waitForExistence(timeout: 120), "The view type probe did not finish")
        for line in report.label.split(separator: "\n") { print("[view-types] \(line)") }
        XCTAssertEqual(app.staticTexts["viewTypes.failures"].label, "none",
                       "These views' body types need too much stack to resolve on the phone's main thread")
    }

    /// As on the owner's phone (#2435): the server's ETags and 304s, a Usage report at the 1,000-entry cap, a long
    /// Proactive log and 1,000 notes, with the cache on disk. Usage, Proactive and Notes open, and open once more
    /// after the app is started again with that cache. Each must answer within `answerLimit` of opening.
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
        revealInWheel("navigation.\(page.rawValue)")
        guard row.waitForExistence(timeout: 3) else {
            attachTree("open-\(prefix)\(page.rawValue)-no-row")
            XCTFail("[open-\(prefix)\(page.rawValue)] the More wheel has no \(page.rawValue) row")
            return tapIcon("more")
        }
        point(row.frame.minX + 60, row.frame.midY).tap()
        // A tap while the wheel is still settling only stops it, as on a device: tap the settled row once more.
        if !screen(page).waitForExistence(timeout: 5), moreSheet.exists, row.exists {
            attachTree("open-\(prefix)\(page.rawValue)-retry")
            point(row.frame.minX + 60, row.frame.midY).tap()
        }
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

    /// How long the app may take to answer one accessibility query after a page opens. A healthy page answers within
    /// 2 s even on a slow runner; before #2435's fix, Usage took 18 to 25 s.
    private static let answerLimit: TimeInterval = 5

    private func expectPageOpened(_ page: Page, name: String) {
        let started = Date()
        let opened = screen(page).waitForExistence(timeout: 30) && pageContent(page).waitForExistence(timeout: 30)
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
        XCTAssertTrue(opened || !running, "[\(name)] \(page.rawValue) did not show \(Self.rootElement(of: page)) within 30 s")
        XCTAssertLessThan(busySeconds, Self.answerLimit, "[\(name)] the app did not answer for \(Int(busySeconds)) s after opening \(page.rawValue): its main thread was blocked")
        snapshot(name)
        if !running || !opened || busySeconds >= Self.answerLimit {
            // A crash or a blocked app: start again on Home so the remaining pages are still opened in this run.
            app.terminate()
            launch(app.launchArguments)
        }
    }

    /// Pictures only, for the design review (#2436): Home, Chat, the open wheel with its light, a Settings subpage with
    /// its floating back button, Role models, Calendar's five days and Factory. Nothing is asserted beyond reaching
    /// each page, and a picture the Simulator cannot take is an expected failure, never a failed gate.
    func testDesignPictures() {
        launch(["--ui-test-navigation", "--ui-test-today", "--screenshot-calendar-fixture", "--screenshot-calendar-days"])
        picture("design-home")
        tapIcon("chat")
        _ = screen(.chat).waitForExistence(timeout: 5)
        picture("design-chat")
        openFromWheel("navigation.calendar", picture: "design-wheel")
        _ = element("calendar.days").waitForExistence(timeout: 10)
        picture("design-calendar-days")
        openPickers()
        tapIcon("today")
        _ = screen(.today).waitForExistence(timeout: 5)
        openFromWheel("navigation.softwareFactory", picture: nil)
        if !element("screen.softwareFactory").waitForExistence(timeout: 10) { attachTree("factory-not-open") }
        picture("design-factory")
        tapIcon("today")
        _ = screen(.today).waitForExistence(timeout: 5)
        tapIcon("more")
        _ = moreSheet.waitForExistence(timeout: 5)
        openSettings("design")
        tapElement("settings.group.models")
        tapElement("settings.row.models")
        _ = element("settings.back").waitForExistence(timeout: 5)
        tapElement("settings.models.tab.deployments")
        picture("design-settings-back")
        // From a pushed Settings page, More and a wheel title still reach another page.
        openFromWheel("navigation.calendar", picture: nil)
        _ = element("calendar.days").waitForExistence(timeout: 10)
        if !element("calendar.days").exists { attachTree("settings-subpage-to-calendar") }
        picture("design-settings-subpage-to-calendar")
        // Settings opens on its own first page again (the pushed page is gone), and Role models opens inside Models.
        tapIcon("more")
        _ = moreSheet.waitForExistence(timeout: 5)
        openSettings("design-again")
        picture("design-settings-again")
        tapElement("settings.group.models")
        tapElement("settings.row.models")
        if !element("settings.back").waitForExistence(timeout: 5) { attachTree("role-models-not-open") }
        tapElement("settings.models.tab.roleModels")
        picture("design-role-models")
    }

    /// Pictures only (#2436): Voice listening with long captions on, at the default text size and at a large
    /// accessibility size. The captions must end above the control row. Synthetic fixture captions, no live session.
    func testVoiceCaptionPictures() {
        let runs: [(name: String, size: String?)] = [
            ("design-voice-captions", nil), ("design-voice-captions-large", "UICTContentSizeCategoryAccessibilityL"),
        ]
        for (name, size) in runs {
            app.terminate()
            app.launchArguments = ["--screenshot-chat-fixture", "--screenshot-voice-fixture", "--screenshot-voice-state=listening", "--screenshot-voice-captions"]
                + (size.map { ["-UIPreferredContentSizeCategoryName", $0] } ?? [])
            app.launch()
            if !element("voice.captions").waitForExistence(timeout: 30) { attachTree("\(name)-no-voice") }
            // The orb and controls rise in; let them settle.
            _ = waitUntil(timeout: 3) { false }
            picture(name)
        }
    }

    /// The zoom choices stay clear of Stop camera, also at a large accessibility size (#2995). Synthetic fixture with
    /// five choices, no camera or live session.
    func testVoiceCameraZoomNeverCoversStop() {
        for size in [nil, "UICTContentSizeCategoryAccessibilityXL"] as [String?] {
            app.terminate()
            app.launchArguments = [
                "--screenshot-chat-fixture", "--screenshot-voice-fixture", "--screenshot-voice-state=listening",
                "--screenshot-voice-video=expanded",
            ] + (size.map { ["-UIPreferredContentSizeCategoryName", $0] } ?? [])
            app.launch()
            let stop = element("voice.video.stop")
            guard stop.waitForExistence(timeout: 30) else {
                attachTree("voice-camera-zoom-no-stop")
                return XCTFail("Stop camera is missing")
            }
            XCTAssertTrue(stop.isHittable, "Stop camera is covered")
            for zoom in [".5", "1", "2", "3", "5"] {
                let choice = element("camera.zoom.\(zoom)")
                XCTAssertTrue(choice.waitForExistence(timeout: 5), "Zoom \(zoom) is missing")
                XCTAssertFalse(choice.frame.intersects(stop.frame), "Zoom \(zoom) overlaps Stop camera")
            }
            picture(size == nil ? "design-voice-camera-zoom" : "design-voice-camera-zoom-large")
        }
    }

    /// The expanded camera fills the screen with one set of captions above its buttons. A swipe down or Minimize brings
    /// the small preview back, it opens again, and the call is never left. Synthetic fixture, no camera or live session.
    func testVoiceCameraFullScreenGoesBackToTheSmallPreview() {
        app.terminate()
        app.launchArguments = [
            "--screenshot-chat-fixture", "--screenshot-voice-fixture", "--screenshot-voice-state=listening",
            "--screenshot-voice-captions", "--screenshot-voice-video=expanded",
        ]
        app.launch()
        let video = element("voice.video.fullscreen")
        let minimize = element("voice.video.smaller")
        let expand = element("voice.video.expand")
        let end = element("voice.end")
        let caption = element("voice.captions.current")
        guard video.waitForExistence(timeout: 30) else {
            attachTree("voice-camera-not-full-screen")
            return XCTFail("The expanded camera did not fill the screen")
        }
        XCTAssertTrue(caption.waitForExistence(timeout: 5), "Captions missing over the video")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "voice.captions.current").count, 1,
                       "Captions must be drawn once")
        XCTAssertFalse(expand.exists, "The small preview must give way to the full screen")
        XCTAssertTrue(end.waitForExistence(timeout: 5), "End missing over the video")
        let window = app.windows.firstMatch.frame
        for control in [minimize, element("voice.video.stop")] {
            XCTAssertTrue(control.waitForExistence(timeout: 5), "A camera button is missing")
            XCTAssertGreaterThanOrEqual(control.frame.minX, window.minX, "A camera button is cut off")
            XCTAssertLessThanOrEqual(control.frame.maxX, window.maxX, "A camera button is cut off")
        }
        XCTAssertLessThanOrEqual(caption.frame.maxY, minimize.frame.minY + 1, "Captions must end above the buttons")
        picture("design-voice-camera-full-screen")
        video.swipeDown()
        XCTAssertTrue(expand.waitForExistence(timeout: 5), "A swipe down must bring the small preview back")
        XCTAssertTrue(end.exists, "A swipe down must not leave the call")
        let state = element("voice.state")
        XCTAssertLessThanOrEqual(element("voice.video.stop").frame.maxY, state.frame.minY + 1,
                                 "The small preview must not cover the state line")
        XCTAssertTrue(caption.waitForExistence(timeout: 5), "Captions missing under the small preview")
        XCTAssertGreaterThanOrEqual(caption.frame.minY, state.frame.maxY - 1, "Captions must start below the state")
        XCTAssertLessThanOrEqual(caption.frame.maxY, end.frame.minY + 1, "Captions must end above the controls")
        picture("design-voice-camera-small")
        expand.tap()
        XCTAssertTrue(minimize.waitForExistence(timeout: 5), "The camera did not open again")
        minimize.tap()
        XCTAssertTrue(expand.waitForExistence(timeout: 5), "Minimize must bring the small preview back")
        XCTAssertTrue(end.exists, "Minimize must not leave the call")
    }

    /// Synthetic Voice hourly forecast + Working + long caption history coverage (#2498, #2550):
    private static let voiceWeatherBaseArguments = [
        "--screenshot-chat-fixture", "--screenshot-voice-fixture",
        "--screenshot-voice-state=acting", "--screenshot-voice-panel",
        "--screenshot-voice-weather", "--screenshot-voice-long-captions",
    ]

    /// Verifies follow-up Working state, compact chart-to-action bounds (CC on), unified Show values / Close content
    /// row, balanced short-caption placement above controls, and expandable/collapsible caption history.
    func testVoiceWeatherWindowAndCaptionHistoryPictures() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + ["--screenshot-voice-followup"]
        app.launch()
        guard element("voice.panel").waitForExistence(timeout: 30) else {
            attachTree("voice-weather-missing-panel")
            return XCTFail("Voice weather window did not appear")
        }
        let chart = element("voice.chart.hourly")
        let panelScroll = app.scrollViews["voice.panel.scroll"].firstMatch
        let pager = element("voice.window.pager")
        let valuesButton = element("voice.window.values")
        let closeButton = element("voice.window.close")
        let stateRow = element("voice.state")
        let currentCaption = element("voice.captions.current")
        let compactScroll = app.scrollViews["voice.captions.compact"].firstMatch
        let historyToggle = app.buttons["voice.captions.history"].firstMatch
        let endButton = element("voice.end")
        XCTAssertTrue(chart.waitForExistence(timeout: 5), "Hourly forecast chart missing")
        XCTAssertTrue(panelScroll.waitForExistence(timeout: 5), "Voice window scroll viewport missing")
        XCTAssertTrue(pager.waitForExistence(timeout: 5), "Voice window pager missing")
        XCTAssertTrue(valuesButton.waitForExistence(timeout: 5), "Show values action missing")
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Close content action missing")
        XCTAssertTrue(stateRow.waitForExistence(timeout: 5), "Working state row missing")
        XCTAssertTrue(element("voice.panel.previous").waitForExistence(timeout: 5),
                      "Previous result note missing during genuine follow-up Working")
        XCTAssertTrue(currentCaption.waitForExistence(timeout: 5), "Current caption missing")
        XCTAssertTrue(compactScroll.waitForExistence(timeout: 5), "Compact caption scroll viewport missing")
        XCTAssertTrue(historyToggle.waitForExistence(timeout: 5), "Receded earlier caption toggle missing")
        XCTAssertTrue(endButton.waitForExistence(timeout: 5), "Voice end control missing")
        var chartFrame = CGRect.zero
        var scrollFrame = CGRect.zero
        var pagerFrame = CGRect.zero
        var closeFrame = CGRect.zero
        var stateFrame = CGRect.zero
        var captionFrame = CGRect.zero
        var compactFrame = CGRect.zero
        var endFrame = CGRect.zero
        _ = waitUntil(timeout: 5) {
            chartFrame = chart.frame
            scrollFrame = panelScroll.frame
            pagerFrame = pager.frame
            closeFrame = closeButton.frame
            stateFrame = stateRow.frame
            captionFrame = currentCaption.frame
            compactFrame = compactScroll.frame
            endFrame = endButton.frame
            let gap = closeFrame.minY - chartFrame.maxY
            return gap >= -2 && gap <= 56
                && chartFrame.height >= 160
                && chartFrame.minY >= scrollFrame.minY - 1
                && chartFrame.maxY <= scrollFrame.maxY + 1
                && chartFrame.maxY <= pagerFrame.minY + 1
                && closeFrame.maxY <= stateFrame.minY + 4
                && stateFrame.maxY <= captionFrame.minY + 4
                && captionFrame.maxY <= compactFrame.maxY + 4
                && endFrame.minY - captionFrame.maxY < 220
        }
        let valuesFrame = valuesButton.frame
        let ccOnChartGap = closeFrame.minY - chartFrame.maxY
        XCTAssertGreaterThanOrEqual(chartFrame.height, 160,
                                    "Hourly forecast chart must retain full readable plot and axis height (CC on)")
        XCTAssertGreaterThanOrEqual(chartFrame.minY, scrollFrame.minY - 1,
                                    "Chart top must stay inside the initial un-scrolled viewport (CC on)")
        XCTAssertLessThanOrEqual(chartFrame.maxY, scrollFrame.maxY + 1,
                                 "Chart plot, y-axis ticks and bottom x-axis labels must stay unclipped without scrolling (CC on)")
        XCTAssertLessThanOrEqual(chartFrame.maxY, pagerFrame.minY + 1,
                                 "Chart must end cleanly above the page indicator and action row (CC on)")
        assertHourlyPlotAndAxesClearance(chart: chart, scroll: panelScroll, pager: pager, context: "CC on")
        assertPagerActionsContainedAndHittable(pager: pager, values: valuesButton, close: closeButton, context: "CC on")
        XCTAssertGreaterThanOrEqual(ccOnChartGap, -2, "Chart must not overlap the action row (CC on)")
        XCTAssertLessThanOrEqual(ccOnChartGap, 56,
                                 "Compact chart must fit tightly above Show values / Close content without a dead gap (CC on, gap=\(ccOnChartGap))")
        XCTAssertLessThanOrEqual(abs(valuesFrame.midY - closeFrame.midY), 12,
                                 "Show values and Close content should share one row at standard text size")
        XCTAssertLessThanOrEqual(closeFrame.maxY, stateFrame.minY + 4,
                                 "Window action row must not overlap the Working state row")
        XCTAssertLessThanOrEqual(stateFrame.maxY, captionFrame.minY + 4,
                                 "Working state row must not overlap captions")
        XCTAssertLessThanOrEqual(captionFrame.maxY, compactFrame.maxY + 4,
                                 "Short compact caption must stay unclipped inside the compact caption viewport")
        XCTAssertLessThanOrEqual(captionFrame.maxY, endFrame.minY,
                                 "Short compact captions must stay above the Voice control row")
        XCTAssertLessThan(endFrame.minY - captionFrame.maxY, 220,
                          "Short compact captions must not leave an excessive dead gap above the Voice control row")
        picture("design-voice-weather-working")

        // Expand and collapse values from the unified action row, confirming compact spacing restores.
        valuesButton.tap()
        XCTAssertTrue(element("voice.chart.values").waitForExistence(timeout: 5), "Chart values did not expand")
        picture("design-voice-weather-values")
        valuesButton.tap()
        XCTAssertTrue(waitUntil(timeout: 5) {
            !self.element("voice.chart.values").exists && closeButton.frame.minY - chart.frame.maxY <= 56
        }, "Chart values did not collapse back to compact spacing")
        XCTAssertLessThanOrEqual(closeButton.frame.minY - chart.frame.maxY, 56,
                                 "Compact spacing must restore after collapsing chart values")

        // Expand and collapse earlier caption history.
        XCTAssertTrue(historyToggle.isHittable, "Earlier caption history toggle must be hittable in compact mode")
        historyToggle.tap()
        XCTAssertTrue(historyToggle.waitForExistence(timeout: 5), "Hide earlier captions control missing")
        XCTAssertTrue(historyToggle.isHittable, "Hide earlier captions control must remain hittable after expanding")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "temperature curve"))
            .firstMatch.waitForExistence(timeout: 5), "Expanded caption history did not reveal earlier turns")
        historyToggle.tap()
        XCTAssertTrue(currentCaption.waitForExistence(timeout: 5), "Compact current caption missing after collapse")
    }

    /// Verifies fresh Working state + single-entry streaming multiline live captions stay pinned to the latest line
    /// above the bottom controls, while the history toggle remains pinned and hittable before and after expanding.
    func testVoiceWeatherWindowStreamingCaptionsAndHistoryToggle() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + ["--screenshot-voice-stream-captions"]
        app.launch()
        XCTAssertTrue(element("voice.panel").waitForExistence(timeout: 30), "Voice weather window missing for fresh result")
        XCTAssertTrue(element("voice.state").waitForExistence(timeout: 5), "Working state row missing for fresh result")
        XCTAssertFalse(element("voice.panel.previous").exists,
                       "Fresh chart presented during active Working must not be labelled Previous result")
        let streamingCaption = element("voice.captions.current")
        let compactScroll = app.scrollViews["voice.captions.compact"]
        let endButton = element("voice.end")
        XCTAssertTrue(streamingCaption.waitForExistence(timeout: 5), "Streaming current caption missing")
        XCTAssertTrue(compactScroll.waitForExistence(timeout: 5), "Compact live-caption scroll viewport missing")
        XCTAssertTrue(endButton.waitForExistence(timeout: 5), "Voice end control missing")
        XCTAssertTrue(
            waitUntil(timeout: 6) {
                streamingCaption.label.contains("Latest streamed line stays visible at the bottom.")
            },
            "Streamed caption did not receive the final line"
        )
        var captionFrame = CGRect.zero
        var compactFrame = CGRect.zero
        var endFrame = CGRect.zero
        _ = waitUntil(timeout: 4) {
            captionFrame = streamingCaption.frame
            compactFrame = compactScroll.frame
            endFrame = endButton.frame
            return captionFrame.height > compactFrame.height
                && captionFrame.minY < compactFrame.minY
                && captionFrame.maxY <= compactFrame.maxY + 8
                && compactFrame.maxY <= endFrame.minY + 4
        }
        XCTAssertGreaterThan(captionFrame.height, compactFrame.height,
                             "Long single-entry live caption should overflow the compact caption viewport")
        XCTAssertLessThan(captionFrame.minY, compactFrame.minY,
                          "Compact live caption should scroll upward as the single entry grows")
        XCTAssertLessThanOrEqual(captionFrame.maxY, compactFrame.maxY + 8,
                                 "Newest streamed caption line must remain visible at the bottom of the compact viewport")
        XCTAssertLessThanOrEqual(compactFrame.maxY, endFrame.minY + 4,
                                 "Compact captions must not overlap the Voice control row")
        let streamHistoryToggle = app.buttons["voice.captions.history"].firstMatch
        XCTAssertTrue(streamHistoryToggle.waitForExistence(timeout: 5),
                      "Earlier history toggle must remain reachable above overflowing live captions")
        XCTAssertTrue(streamHistoryToggle.isHittable,
                      "Earlier history toggle must be hittable above overflowing live captions")
        streamHistoryToggle.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "temperature curve"))
            .firstMatch.waitForExistence(timeout: 5), "Expanded history must stay readable after live streaming")
        XCTAssertTrue(streamHistoryToggle.waitForExistence(timeout: 5),
                      "Hide earlier captions toggle must stay visible when history overflows")
        XCTAssertTrue(streamHistoryToggle.isHittable,
                      "Hide earlier captions toggle must stay pinned and hittable above overflowing history")
        XCTAssertGreaterThanOrEqual(streamHistoryToggle.frame.minY, element("voice.state").frame.maxY - 2,
                                    "Hide earlier captions toggle must stay below the Working row, never behind the panel")
        streamHistoryToggle.tap()
        XCTAssertTrue(streamingCaption.waitForExistence(timeout: 5),
                      "Compact current caption must return after collapsing overflowing history")
    }

    /// Verifies compact hourly weather chart layout with captions turned off (independent of streaming/large checks).
    func testVoiceWeatherWindowCaptionsOff() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + ["--screenshot-voice-captions-off"]
        app.launch()
        XCTAssertTrue(element("voice.panel").waitForExistence(timeout: 30), "Voice weather window missing with CC off")
        let ccOffChart = element("voice.chart.hourly")
        let ccOffScroll = app.scrollViews["voice.panel.scroll"].firstMatch
        let ccOffPager = element("voice.window.pager")
        let ccOffValues = element("voice.window.values")
        let ccOffClose = element("voice.window.close")
        let ccOffState = element("voice.state")
        XCTAssertTrue(ccOffChart.waitForExistence(timeout: 5), "Hourly forecast chart missing with CC off")
        XCTAssertTrue(ccOffScroll.waitForExistence(timeout: 5), "Voice window scroll viewport missing with CC off")
        XCTAssertTrue(ccOffPager.waitForExistence(timeout: 5), "Voice window pager missing with CC off")
        XCTAssertTrue(ccOffValues.waitForExistence(timeout: 5), "Show values action missing with CC off")
        XCTAssertTrue(ccOffClose.waitForExistence(timeout: 5), "Close content action missing with CC off")
        XCTAssertTrue(ccOffState.waitForExistence(timeout: 5), "Working state row missing with CC off")
        XCTAssertFalse(element("voice.captions.current").exists, "Captions should stay hidden when CC is off")
        XCTAssertFalse(element("voice.panel.previous").exists,
                       "Fresh chart with CC off must not be labelled Previous result")
        var chartFrame = CGRect.zero
        var scrollFrame = CGRect.zero
        var pagerFrame = CGRect.zero
        var closeFrame = CGRect.zero
        var stateFrame = CGRect.zero
        _ = waitUntil(timeout: 5) {
            chartFrame = ccOffChart.frame
            scrollFrame = ccOffScroll.frame
            pagerFrame = ccOffPager.frame
            closeFrame = ccOffClose.frame
            stateFrame = ccOffState.frame
            let gap = closeFrame.minY - chartFrame.maxY
            return gap >= -2 && gap <= 56
                && chartFrame.height >= 160
                && chartFrame.minY >= scrollFrame.minY - 1
                && chartFrame.maxY <= scrollFrame.maxY + 1
                && chartFrame.maxY <= pagerFrame.minY + 1
                && stateFrame.maxY <= chartFrame.minY + 4
        }
        let ccOffChartGap = closeFrame.minY - chartFrame.maxY
        XCTAssertGreaterThanOrEqual(chartFrame.height, 160,
                                    "Hourly forecast chart must retain full readable plot and axis height (CC off)")
        XCTAssertGreaterThanOrEqual(chartFrame.minY, scrollFrame.minY - 1,
                                    "Chart top must stay inside the initial un-scrolled viewport (CC off)")
        XCTAssertLessThanOrEqual(chartFrame.maxY, scrollFrame.maxY + 1,
                                 "Chart plot and bottom x-axis labels must stay unclipped without scrolling (CC off)")
        XCTAssertLessThanOrEqual(chartFrame.maxY, pagerFrame.minY + 1,
                                 "Chart must end cleanly above the page indicator and action row (CC off)")
        assertHourlyPlotAndAxesClearance(chart: ccOffChart, scroll: ccOffScroll, pager: ccOffPager, context: "CC off")
        assertPagerActionsContainedAndHittable(pager: ccOffPager, values: ccOffValues, close: ccOffClose, context: "CC off")
        XCTAssertGreaterThanOrEqual(ccOffChartGap, -2, "Chart must not overlap the action row (CC off)")
        XCTAssertLessThanOrEqual(ccOffChartGap, 56,
                                 "Compact chart must fit tightly above actions with CC off (gap=\(ccOffChartGap))")
        XCTAssertLessThanOrEqual(stateFrame.maxY, chartFrame.minY + 4,
                                 "Working state row must not overlap the chart when CC is off")
        picture("design-voice-weather-cc-off")
    }

    /// Verifies complete unclipped chart plot/axes containment, reserved Working row, window actions, and balanced
    /// receded captions on initial presentation at Accessibility Large Dynamic Type (#2550).
    func testVoiceWeatherWindowAccessibilityLargeText() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + [
            "--screenshot-voice-followup",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL",
        ]
        app.launch()
        XCTAssertTrue(element("voice.panel").waitForExistence(timeout: 30), "Voice weather window missing at AccessibilityL")
        let largeChart = element("voice.chart.hourly")
        let largeScroll = app.scrollViews["voice.panel.scroll"].firstMatch
        let largePager = element("voice.window.pager")
        let largeValues = element("voice.window.values")
        let largeClose = element("voice.window.close")
        let largeState = element("voice.state")
        let largeCaption = element("voice.captions.current")
        let largeCompactScroll = app.scrollViews["voice.captions.compact"].firstMatch
        let largeHistoryToggle = app.buttons["voice.captions.history"].firstMatch
        let largeEnd = element("voice.end")
        XCTAssertTrue(largeChart.waitForExistence(timeout: 5), "Hourly forecast chart missing at AccessibilityL")
        XCTAssertTrue(largeScroll.waitForExistence(timeout: 5), "Voice window scroll viewport missing at AccessibilityL")
        XCTAssertTrue(largePager.waitForExistence(timeout: 5), "Voice window pager missing at AccessibilityL")
        XCTAssertTrue(largeValues.waitForExistence(timeout: 5), "Show values missing at AccessibilityL")
        XCTAssertTrue(largeClose.waitForExistence(timeout: 5), "Close content missing at AccessibilityL")
        XCTAssertTrue(largeState.waitForExistence(timeout: 5), "Working state row missing at AccessibilityL")
        XCTAssertTrue(element("voice.panel.previous").waitForExistence(timeout: 5),
                      "Previous result note missing at AccessibilityL")
        XCTAssertTrue(largeCaption.waitForExistence(timeout: 5), "Current caption missing at AccessibilityL")
        XCTAssertTrue(largeCompactScroll.waitForExistence(timeout: 5), "Compact caption viewport missing at AccessibilityL")
        XCTAssertTrue(largeHistoryToggle.waitForExistence(timeout: 5), "Earlier caption history toggle missing at AccessibilityL")
        XCTAssertTrue(largeEnd.waitForExistence(timeout: 5), "End control missing at AccessibilityL")
        var chartFrame = CGRect.zero
        var scrollFrame = CGRect.zero
        var pagerFrame = CGRect.zero
        var closeFrame = CGRect.zero
        var stateFrame = CGRect.zero
        var captionFrame = CGRect.zero
        var compactFrame = CGRect.zero
        var endFrame = CGRect.zero
        _ = waitUntil(timeout: 5) {
            chartFrame = largeChart.frame
            scrollFrame = largeScroll.frame
            pagerFrame = largePager.frame
            closeFrame = largeClose.frame
            stateFrame = largeState.frame
            captionFrame = largeCaption.frame
            compactFrame = largeCompactScroll.frame
            endFrame = largeEnd.frame
            return chartFrame.height >= 160
                && chartFrame.minY >= scrollFrame.minY - 1
                && chartFrame.maxY <= scrollFrame.maxY + 1
                && chartFrame.maxY <= pagerFrame.minY + 1
                && stateFrame.height >= 34
                && pagerFrame.maxY <= stateFrame.minY + 4
                && closeFrame.maxY <= stateFrame.minY + 4
                && stateFrame.maxY <= captionFrame.minY + 4
                && captionFrame.maxY <= compactFrame.maxY + 4
                && captionFrame.maxY <= endFrame.minY
        }
        let valuesFrame = largeValues.frame
        XCTAssertGreaterThanOrEqual(chartFrame.height, 160,
                                    "Hourly forecast chart must retain full readable plot and axis height at AccessibilityL")
        XCTAssertGreaterThanOrEqual(chartFrame.minY, scrollFrame.minY - 1,
                                    "Chart top must stay inside the initial un-scrolled viewport at AccessibilityL")
        XCTAssertLessThanOrEqual(chartFrame.maxY, scrollFrame.maxY + 1,
                                 "Chart lower plot, 0°C/-2°C ticks and bottom time labels must be visible on initial presentation without scrolling at AccessibilityL")
        XCTAssertLessThanOrEqual(chartFrame.maxY, pagerFrame.minY + 1,
                                 "Chart must end cleanly above the page indicator hairline without slicing at AccessibilityL")
        assertHourlyPlotAndAxesClearance(chart: largeChart, scroll: largeScroll, pager: largePager, context: "AccessibilityL CC on")
        assertPagerActionsContainedAndHittable(pager: largePager, values: largeValues, close: largeClose, context: "AccessibilityL CC on")
        XCTAssertLessThanOrEqual(pagerFrame.minY - chartFrame.maxY, 56,
                                 "Compact chart must sit tightly above the pager without a dead gap at AccessibilityL")
        XCTAssertLessThanOrEqual(chartFrame.maxY, valuesFrame.minY + 1,
                                 "Chart must not overlap Show values at AccessibilityL")
        XCTAssertLessThanOrEqual(chartFrame.maxY, closeFrame.minY + 1,
                                 "Chart must not overlap Close content at AccessibilityL")
        XCTAssertGreaterThanOrEqual(stateFrame.height, 34,
                                    "Working row must have unclipped room at AccessibilityL")
        XCTAssertLessThanOrEqual(pagerFrame.maxY, stateFrame.minY + 4,
                                 "Window pager must not overlap Working at AccessibilityL")
        XCTAssertLessThanOrEqual(closeFrame.maxY, stateFrame.minY + 4,
                                 "Window actions must not overlap Working at AccessibilityL")
        XCTAssertLessThanOrEqual(stateFrame.maxY, captionFrame.minY + 4,
                                 "Working must not overlap captions at AccessibilityL")
        XCTAssertGreaterThanOrEqual(captionFrame.minY, compactFrame.minY - 1,
                                    "Short AccessibilityL caption top must stay inside the compact viewport")
        XCTAssertLessThanOrEqual(captionFrame.maxY, compactFrame.maxY + 4,
                                 "Short AccessibilityL caption must stay unclipped inside the compact viewport")
        XCTAssertLessThanOrEqual(captionFrame.maxY, endFrame.minY,
                                 "Short AccessibilityL captions must stay cleanly above the Voice control row")
        XCTAssertLessThan(endFrame.minY - captionFrame.maxY, 160,
                          "Short AccessibilityL captions must keep balanced spacing above the Voice control row")
        XCTAssertTrue(largeHistoryToggle.isHittable,
                      "Earlier caption history toggle must remain hittable at AccessibilityL")
        XCTAssertLessThanOrEqual(stateFrame.maxY, endFrame.minY,
                                 "Working must stay cleanly above controls at AccessibilityL")
        picture("design-voice-weather-large")

        // Expand Show values at AccessibilityL: values grid remains scrollable, Working and compact captions keep
        // readable room for history + current line(s) above the footer, and toggling CC off/on restores cleanly.
        largeValues.tap()
        let expandedValues = element("voice.chart.values")
        XCTAssertTrue(expandedValues.waitForExistence(timeout: 5),
                      "Chart values did not expand at AccessibilityL")
        var expandedPagerFrame = CGRect.zero
        var expandedStateFrame = CGRect.zero
        var expandedCompactFrame = CGRect.zero
        var expandedEndFrame = CGRect.zero
        _ = waitUntil(timeout: 4) {
            expandedPagerFrame = largePager.frame
            expandedStateFrame = largeState.frame
            expandedCompactFrame = largeCompactScroll.frame
            expandedEndFrame = largeEnd.frame
            return expandedPagerFrame.maxY <= expandedStateFrame.minY + 4
                && expandedCompactFrame.height >= 44
                && expandedCompactFrame.maxY <= expandedEndFrame.minY + 4
        }
        XCTAssertLessThanOrEqual(expandedPagerFrame.maxY, expandedStateFrame.minY + 4,
                                 "Expanded values pager must not overlap Working at AccessibilityL")
        XCTAssertGreaterThanOrEqual(expandedCompactFrame.height, 44,
                                    "Compact caption viewport must keep at least one full readable line below history when values expand at AccessibilityL")
        XCTAssertLessThanOrEqual(expandedCompactFrame.maxY, expandedEndFrame.minY + 4,
                                 "Compact captions must stay cleanly above Voice controls when values expand at AccessibilityL")
        XCTAssertTrue(largeHistoryToggle.isHittable,
                      "Earlier caption history toggle must remain hittable when values expand at AccessibilityL")
        assertPagerActionsContainedAndHittable(pager: largePager, values: largeValues, close: largeClose,
                                              context: "AccessibilityL expanded values")
        largeScroll.swipeUp()
        XCTAssertTrue(expandedValues.exists, "Expanded values must remain scrollable at AccessibilityL")
        picture("design-voice-weather-large-values")

        // Toggle CC off and back on while values are expanded, then collapse back to compact unclipped chart.
        let ccButton = app.buttons["voice.captions"].firstMatch
        XCTAssertTrue(ccButton.waitForExistence(timeout: 5), "CC toggle button missing at AccessibilityL")
        XCTAssertTrue(ccButton.isEnabled, "CC toggle button must be enabled at AccessibilityL")
        XCTAssertTrue(ccButton.isHittable, "CC toggle button must be hittable in synthetic Voice weather fixture")
        XCTAssertTrue(ccButton.isSelected, "CC toggle button must start selected when captions are on")
        ccButton.tap()
        XCTAssertTrue(
            waitUntil(timeout: 4) {
                !largeCaption.exists && !largeCompactScroll.exists && !largeHistoryToggle.exists && !ccButton.isSelected
            },
            "Captions and history toggle must hide and CC deselect when toggling CC off at AccessibilityL"
        )
        XCTAssertTrue(expandedValues.exists, "Expanded values must stay open when toggling CC off at AccessibilityL")
        XCTAssertTrue(ccButton.isHittable, "CC toggle button must stay hittable after toggling captions off")
        ccButton.tap()
        XCTAssertTrue(
            waitUntil(timeout: 5) {
                ccButton.isSelected && largeCaption.exists && largeCompactScroll.exists && largeHistoryToggle.exists
            },
            "Captions and history toggle must return when toggling CC back on at AccessibilityL"
        )
        XCTAssertGreaterThanOrEqual(largeCompactScroll.frame.height, 44,
                                    "Compact captions must restore readable height after toggling CC back on at AccessibilityL")
        XCTAssertLessThanOrEqual(largeCompactScroll.frame.maxY, largeEnd.frame.minY + 4,
                                 "Restored captions must stay above Voice controls at AccessibilityL")
        XCTAssertTrue(largeHistoryToggle.isHittable,
                      "Earlier caption history toggle must remain hittable after toggling CC back on at AccessibilityL")
        XCTAssertTrue(expandedValues.exists, "Expanded values must remain open after CC off/on round-trip")
        largeValues.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !expandedValues.exists },
                      "Chart values did not collapse at AccessibilityL")
        XCTAssertTrue(largeChart.waitForExistence(timeout: 5),
                      "Hourly forecast chart must remain reachable after collapsing values at AccessibilityL")
        XCTAssertTrue(largeCaption.exists && largeHistoryToggle.isHittable,
                      "Captions and history toggle must remain reachable after collapsing values at AccessibilityL")
    }

    /// Verifies Accessibility Large hourly weather chart with CC off reclaims orb area to keep the chart, axes,
    /// Working row, pager actions and bottom controls unclipped (#2550).
    func testVoiceWeatherWindowAccessibilityLargeCaptionsOff() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + [
            "--screenshot-voice-captions-off",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL",
        ]
        app.launch()
        XCTAssertTrue(element("voice.panel").waitForExistence(timeout: 30),
                      "Voice weather window missing at AccessibilityL with CC off")
        let chart = element("voice.chart.hourly")
        let scroll = app.scrollViews["voice.panel.scroll"].firstMatch
        let pager = element("voice.window.pager")
        let values = element("voice.window.values")
        let close = element("voice.window.close")
        let state = element("voice.state")
        let end = element("voice.end")
        XCTAssertTrue(chart.waitForExistence(timeout: 5), "Hourly forecast chart missing at AccessibilityL CC off")
        XCTAssertTrue(scroll.waitForExistence(timeout: 5), "Voice window scroll viewport missing at AccessibilityL CC off")
        XCTAssertTrue(pager.waitForExistence(timeout: 5), "Voice window pager missing at AccessibilityL CC off")
        XCTAssertTrue(values.waitForExistence(timeout: 5), "Show values missing at AccessibilityL CC off")
        XCTAssertTrue(close.waitForExistence(timeout: 5), "Close content missing at AccessibilityL CC off")
        XCTAssertTrue(state.waitForExistence(timeout: 5), "Working state row missing at AccessibilityL CC off")
        XCTAssertTrue(end.waitForExistence(timeout: 5), "End control missing at AccessibilityL CC off")
        XCTAssertFalse(element("voice.captions.current").exists, "Captions must stay hidden at AccessibilityL CC off")
        var chartFrame = CGRect.zero
        var scrollFrame = CGRect.zero
        var pagerFrame = CGRect.zero
        var stateFrame = CGRect.zero
        var endFrame = CGRect.zero
        _ = waitUntil(timeout: 5) {
            chartFrame = chart.frame
            scrollFrame = scroll.frame
            pagerFrame = pager.frame
            stateFrame = state.frame
            endFrame = end.frame
            return chartFrame.height >= 168
                && chartFrame.minY >= scrollFrame.minY - 1
                && chartFrame.maxY <= scrollFrame.maxY + 1
                && chartFrame.maxY <= pagerFrame.minY + 1
                && stateFrame.maxY <= chartFrame.minY + 4
                && pagerFrame.maxY <= endFrame.minY + 4
        }
        XCTAssertGreaterThanOrEqual(chartFrame.height, 168,
                                    "Hourly chart must retain full readable height at AccessibilityL CC off")
        XCTAssertGreaterThanOrEqual(chartFrame.minY, scrollFrame.minY - 1,
                                    "Chart top must stay inside the initial un-scrolled viewport at AccessibilityL CC off")
        XCTAssertLessThanOrEqual(chartFrame.maxY, scrollFrame.maxY + 1,
                                 "Chart plot and bottom x-axis labels must stay unclipped at AccessibilityL CC off")
        XCTAssertLessThanOrEqual(chartFrame.maxY, pagerFrame.minY + 1,
                                 "Chart must end cleanly above the pager at AccessibilityL CC off")
        XCTAssertLessThanOrEqual(stateFrame.maxY, chartFrame.minY + 4,
                                 "Working state row must stay cleanly above the chart at AccessibilityL CC off")
        XCTAssertLessThanOrEqual(pagerFrame.maxY, endFrame.minY + 4,
                                 "Window pager must stay cleanly above Voice controls at AccessibilityL CC off")
        assertHourlyPlotAndAxesClearance(chart: chart, scroll: scroll, pager: pager, context: "AccessibilityL CC off")
        assertPagerActionsContainedAndHittable(pager: pager, values: values, close: close, context: "AccessibilityL CC off")
        picture("design-voice-weather-large-cc-off")
    }

    private func assertHourlyPlotAndAxesClearance(
        chart: XCUIElement,
        scroll: XCUIElement,
        pager: XCUIElement,
        context: String
    ) {
        let plot = element("voice.chart.hourly.plot")
        XCTAssertTrue(plot.waitForExistence(timeout: 5), "Rendered hourly plot frame marker missing (\(context))")
        let plotFrame = plot.frame
        let chartFrame = chart.frame
        let scrollFrame = scroll.frame
        let pagerFrame = pager.frame
        let leadingGutter = plotFrame.minX - chartFrame.minX
        let bottomAxisBand = chartFrame.maxY - plotFrame.maxY
        XCTAssertGreaterThanOrEqual(leadingGutter, 16,
                                    "Leading y-axis temperature gutter must stay outside the plot (\(context), gutter=\(leadingGutter))")
        XCTAssertGreaterThanOrEqual(bottomAxisBand, 12,
                                    "Bottom x-axis time labels must reserve dedicated space below the plot (\(context), band=\(bottomAxisBand))")
        XCTAssertGreaterThanOrEqual(plotFrame.width, 150,
                                    "Inner hourly plot width must remain readable after leading gutter (\(context), width=\(plotFrame.width))")
        XCTAssertGreaterThanOrEqual(plotFrame.height, 100,
                                    "Inner hourly plot height must remain readable after axis labels (\(context), height=\(plotFrame.height))")
        XCTAssertLessThanOrEqual(plotFrame.maxY, scrollFrame.maxY + 1,
                                 "Inner hourly plot must stay unclipped inside scroll viewport (\(context))")
        XCTAssertLessThanOrEqual(plotFrame.maxY, pagerFrame.minY + 1,
                                 "Inner hourly plot must end cleanly above pager (\(context))")
    }

    private func assertPagerActionsContainedAndHittable(
        pager: XCUIElement,
        values: XCUIElement?,
        close: XCUIElement,
        context: String
    ) {
        let pagerFrame = pager.frame
        let closeFrame = close.frame
        XCTAssertTrue(close.isHittable, "Close content must be hittable (\(context))")
        XCTAssertGreaterThanOrEqual(closeFrame.minY, pagerFrame.minY - 2,
                                    "Close content must stay contained within pager top (\(context))")
        XCTAssertLessThanOrEqual(closeFrame.maxY, pagerFrame.maxY + 2,
                                 "Close content must stay contained within pager bottom (\(context))")
        XCTAssertGreaterThanOrEqual(closeFrame.minX, pagerFrame.minX - 2,
                                    "Close content must stay contained within pager leading edge (\(context))")
        XCTAssertLessThanOrEqual(closeFrame.maxX, pagerFrame.maxX + 2,
                                 "Close content must stay contained within pager trailing edge (\(context))")
        if let values {
            let valuesFrame = values.frame
            XCTAssertTrue(values.isHittable, "Show values must be hittable (\(context))")
            XCTAssertGreaterThanOrEqual(valuesFrame.minY, pagerFrame.minY - 2,
                                        "Show values must stay contained within pager top (\(context))")
            XCTAssertLessThanOrEqual(valuesFrame.maxY, pagerFrame.maxY + 2,
                                     "Show values must stay contained within pager bottom (\(context))")
            XCTAssertGreaterThanOrEqual(valuesFrame.minX, pagerFrame.minX - 2,
                                        "Show values must stay contained within pager leading edge (\(context))")
            XCTAssertLessThanOrEqual(valuesFrame.maxX, pagerFrame.maxX + 2,
                                     "Show values must stay contained within pager trailing edge (\(context))")
            XCTAssertFalse(valuesFrame.intersects(closeFrame),
                           "Show values and Close content must never overlap (\(context))")
        }
    }

    /// Pictures for #2455 at the appearance extremes (`--appearance-material`): every setting at 0, every setting at
    /// its top, the most see-through mix (Glass at its top, Frost, Gradient and Glow at 0), and last the primary set,
    /// `device-profile-a`: a saved mix seen on a phone (dark, Glass 100, Frost 10, Gradient 7, Glow full, a custom card
    /// glow, density cosy, corners 48, text one size above the default). For each, the dock over Home, the busy Health overview with its action bar,
    /// tab bar and the dock floating over it, then the open More wheel over the same page with the light on its
    /// selected title. Then, still in the primary set, the Calendar's day view, which must show five days from today
    /// and move by five with a swipe. Synthetic fixture data only. `JARVIS_LEGIBILITY_PROFILES` (comma separated)
    /// narrows the sets, for the second pass on a Pro Max.
    func testLegibilityPictures() {
        let profiles = ProcessInfo.processInfo.environment["JARVIS_LEGIBILITY_PROFILES"]?
            .split(separator: ",").map(String.init) ?? ["lowest", "highest", "thinnest", "device-profile-a"]
        for material in profiles {
            app.terminate()
            launch(["--ui-test-navigation", "--ui-test-today", "--screenshot-calendar-fixture",
                    "--appearance-material=\(material)"]
                   + (material == "device-profile-a" ? ["--appearance-audit=\(material)"] : []))
            _ = waitUntil(timeout: 1) { false }
            picture("legibility-\(material)-home-dock")
            openFromWheel("navigation.health", picture: nil)
            if !element("health.overview.logMeal").waitForExistence(timeout: 20) { attachTree("\(material)-no-health") }
            _ = waitUntil(timeout: 2) { false }
            picture("legibility-\(material)-health-bars")
            tapIcon("more")
            _ = moreSheet.waitForExistence(timeout: 5)
            _ = waitUntil(timeout: 1) { false }
            picture("legibility-\(material)-wheel")
            tapIcon("more")
            _ = waitUntil(timeout: 3) { !self.moreSheet.exists }
        }
        openFromWheel("navigation.calendar", picture: nil)
        tapElement("calendar.mode.days")
        guard element("calendar.days").waitForExistence(timeout: 10) else {
            return XCTFail("The Calendar's day view did not open from its mode tab")
        }
        let heads = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.day.'"))
        XCTAssertEqual(heads.count, 5, "The day view does not show five days")
        // Every view tab is whole inside the bar's tabs, none cut at their end (#2455).
        let tabs = app.descendants(matching: .any).matching(NSPredicate(format: "label == 'Calendar view'")).firstMatch
        XCTAssertTrue(tabs.exists, "The Calendar's view tabs are missing")
        let tabsFrame = tabs.frame
        let tabsInset = tabsFrame.insetBy(dx: -1, dy: -1)
        for mode in ["agenda", "days", "month"] {
            let tab = element("calendar.mode.\(mode)").frame
            XCTAssertTrue(tabsInset.contains(tab),
                          "The \(mode) tab is cut: \(tab) in \(tabsFrame)")
        }
        let first = heads.firstMatch.identifier
        // The all-day row is there only while a day shown has an all-day event (#2455): one picture with and one
        // without, paging on by five days until both were seen (the fixture has one every Sunday).
        let allDay = app.descendants(matching: .any).matching(NSPredicate(format: "label ENDSWITH ', all day'"))
        let bounds = app.frame
        var seen: Set<Bool> = []
        for swipe in 0..<4 {
            let hasAllDay = allDay.count > 0
            if hasAllDay {
                // The row is as compact as its events: the hours start right below it.
                let gap = element("calendar.days").frame.minY - allDay.firstMatch.frame.maxY
                XCTAssertLessThan(gap, 24, "The all-day row takes \(gap) pt more than its events")
            }
            if seen.insert(hasAllDay).inserted {
                picture("legibility-device-profile-a-calendar-days-\(hasAllDay ? "with" : "without")-all-day")
            }
            if seen.count == 2 { break }
            // A sideways swipe across the hours moves the five days on by five.
            let before = heads.firstMatch.identifier
            point(bounds.maxX - 40, bounds.midY).press(forDuration: 0.05, thenDragTo: point(bounds.minX + 60, bounds.midY),
                                                       withVelocity: XCUIGestureVelocity(900), thenHoldForDuration: 0.1)
            XCTAssertTrue(waitUntil(timeout: 3) { heads.firstMatch.identifier != before }, "Swipe \(swipe) did not move the days")
            XCTAssertEqual(heads.count, 5, "The day view does not show five days after a swipe")
        }
        XCTAssertEqual(seen.count, 2, "The day view did not show days both with and without an all-day event")
        // The bottom of each view: the last hours scroll clear of the bars, and the view runs on under them.
        scrollToBottom("calendar.days")
        picture("legibility-device-profile-a-calendar-days-bottom")
        let beforeToday = heads.firstMatch.identifier
        tapElement("calendar.today")
        // Calendar uses Europe/Copenhagen; if the run crosses Copenhagen midnight between opening Calendar and tapping
        // Today, Today lands on the new day rather than `first`.
        XCTAssertTrue(waitUntil(timeout: 3) {
            let current = heads.firstMatch.identifier
            return current != beforeToday && (current == first || current == self.copenhagenDayIdentifier(Date()))
        }, "Today did not bring back today")
        for mode in ["agenda", "month"] {
            tapElement("calendar.mode.\(mode)")
            _ = waitUntil(timeout: 2) { false }
            scrollToBottom(nil)
            picture("legibility-device-profile-a-calendar-\(mode)-bottom")
        }
        // More opens on the middle title, Health, whatever page is current, with the selection line at the vertical
        // centre of the screen; the current page is marked (#2455).
        tapIcon("more")
        XCTAssertTrue(moreSheet.waitForExistence(timeout: 5), "More did not open from Calendar")
        _ = waitUntil(timeout: 1) { false }
        let middle = element("navigation.health")
        let middleFrame = middle.frame
        XCTAssertEqual(middleFrame.midY, bounds.midY, accuracy: 4,
                       "More did not open on its middle title at the centre of the screen: \(middleFrame) in \(bounds)")
        XCTAssertTrue(element("navigation.calendar").label.hasSuffix("current page"), "The current page is not marked")
        // The accent light stays inside its own row (#2455): where the row above begins, the strip behind the title
        // is as dark as the same strip far from the light.
        let shot = XCUIScreen.main.screenshot()
        let edge = middleFrame.midY - 32 // half the wheel's 64 pt row pitch
        let lit = meanLuma(at: CGRect(x: middleFrame.minX + 10, y: edge - 2, width: 160, height: 4), in: shot)
        let plain = meanLuma(at: CGRect(x: bounds.maxX - 130, y: edge - 2, width: 100, height: 4), in: shot)
        XCTAssertLessThan(abs(lit - plain), 0.04, "The accent light reaches the row above: \(lit) against \(plain)")
        picture("legibility-device-profile-a-wheel-from-calendar")
        tapIcon("more")
        _ = waitUntil(timeout: 3) { !self.moreSheet.exists }
    }

    /// Real-tap regression for Proactive Settings consolidation (#2498): navigates via the normal screens without
    /// `--screenshot-x-watches`, opens People and topics on X even with X source off in fixture, opens Add person
    /// or topic, returns via Back to Proactive > Settings, and checks Usage > Edit limits and Settings search.
    func testProactiveSettingsAndXWatchNavigation() {
        launch(["--ui-test-navigation", "--ui-test-today"])
        XCTAssertTrue(screen(.today).waitForExistence(timeout: 15), "Home did not appear after launch")
        openFromWheel("navigation.proactive", picture: nil)
        XCTAssertTrue(screen(.proactive).waitForExistence(timeout: 15), "Proactive did not open from More")
        XCTAssertTrue(element("proactive.status").waitForExistence(timeout: 15), "Proactive Log summary is missing")
        XCTAssertTrue(element("proactive.filter").waitForExistence(timeout: 5), "Filter must sit in the top-right header")
        XCTAssertTrue(element("proactive.refresh").waitForExistence(timeout: 5), "Refresh must sit in the top-right header")
        XCTAssertFalse(element("proactive.settings").exists, "Redundant Settings shortcut row must be removed from Log")

        tapElement("proactive.tab.settings")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 10),
                      "Proactive Settings tab did not open from floating bar")
        XCTAssertTrue(element("proactive.xWatch.open").waitForExistence(timeout: 10),
                      "People and topics on X row must be visible even when X source is off")

        tapElement("proactive.xWatch.open")
        XCTAssertTrue(element("proactive.xWatch.add").waitForExistence(timeout: 10),
                      "X updates view did not open with Add person or topic")
        XCTAssertTrue(element("proactive.xWatch.sample-person").waitForExistence(timeout: 5),
                      "X updates view did not load existing watches")
        tapElement("proactive.xWatch.add")
        XCTAssertTrue(element("proactive.xWatch.interest").waitForExistence(timeout: 5),
                      "Add person or topic editor did not open")
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 5), "Cancel button missing in Add person or topic")
        cancel.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !self.element("proactive.xWatch.interest").exists },
                      "Add person or topic editor did not close")

        tapElement("proactive.xWatch.back")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 5),
                      "Back from X updates must return to Proactive > Settings")
        XCTAssertTrue(element("proactive.xWatch.open").waitForExistence(timeout: 5),
                      "People and topics on X row must stay visible after returning from X updates")

        // Usage > GitHub > Edit limits opens Proactive > Settings directly.
        openFromWheel("navigation.usage", picture: nil)
        XCTAssertTrue(screen(.usage).waitForExistence(timeout: 15), "Usage did not open")
        let githubTab = app.buttons["GitHub"]
        XCTAssertTrue(githubTab.waitForExistence(timeout: 10), "Usage GitHub tab missing")
        githubTab.tap()
        let editLimits = element("usage.proactiveSettings")
        for _ in 0..<4 where !editLimits.exists || !editLimits.isHittable {
            app.swipeUp(velocity: .fast)
        }
        XCTAssertTrue(editLimits.waitForExistence(timeout: 5), "Usage Edit limits row missing")
        tapElement("usage.proactiveSettings")
        XCTAssertTrue(screen(.proactive).waitForExistence(timeout: 10), "Edit limits must open Proactive")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 10),
                      "Edit limits must land on Proactive > Settings")

        // General Settings has no duplicate Proactive or Location pages, and Search redirects to Proactive > Settings.
        tapIcon("more")
        XCTAssertTrue(moreSheet.waitForExistence(timeout: 5), "More did not open for Settings check")
        openSettings("proactive-single-home")
        tapElement("settings.group.jarvis")
        XCTAssertTrue(element("settings.row.instructions").waitForExistence(timeout: 5), "Jarvis group did not expand")
        XCTAssertFalse(element("settings.row.proactive").exists, "Duplicate Proactive row must not appear in Settings")
        tapElement("settings.group.phone")
        XCTAssertTrue(element("settings.row.appearance").waitForExistence(timeout: 5), "Phone group did not expand")
        XCTAssertFalse(element("settings.row.location").exists, "Duplicate Location row must not appear in Settings")

        let searchField = element("settings.search")
        XCTAssertTrue(searchField.waitForExistence(timeout: 5), "Settings search field missing")
        searchField.tap()
        searchField.typeText("proactive")
        XCTAssertTrue(element("settings.row.proactiveRedirect").waitForExistence(timeout: 5),
                      "Settings search must redirect proactive queries to Proactive > Settings")
        tapElement("settings.row.proactiveRedirect")
        XCTAssertTrue(screen(.proactive).waitForExistence(timeout: 10), "Settings redirect must open Proactive")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 10),
                      "Settings redirect must land on Proactive > Settings")
    }

    /// Proactive > Settings and People and topics on X remain reachable when Log/Checks fail to load.
    func testProactiveSettingsReachableWhenLogFails() {
        launch(["--ui-test-navigation", "--ui-test-today", "--ui-test-insights=error"])
        XCTAssertTrue(screen(.today).waitForExistence(timeout: 15), "Home did not appear after launch")
        openFromWheel("navigation.proactive", picture: nil)
        XCTAssertTrue(screen(.proactive).waitForExistence(timeout: 15), "Proactive did not open from More")
        XCTAssertTrue(element("proactive.error").waitForExistence(timeout: 15), "Proactive Log error state did not appear")

        tapElement("proactive.tab.settings")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 10),
                      "Proactive Settings tab must remain reachable when Log fails")
        XCTAssertTrue(element("proactive.xWatch.open").waitForExistence(timeout: 10),
                      "People and topics on X must remain reachable when Proactive reads fail")

        tapElement("proactive.xWatch.open")
        XCTAssertTrue(element("proactive.xWatch.add").waitForExistence(timeout: 10),
                      "X updates must still open from Proactive > Settings when Proactive reads fail")
        tapElement("proactive.xWatch.back")
        XCTAssertTrue(element("proactive.settings.tab").waitForExistence(timeout: 5),
                      "Back from X updates must return to Proactive > Settings")
    }

    /// Verifies the Notes floating Back and unified open-note editor across Notes and Home (#2498 / #2530):
    /// 1. Nested folders show one floating Back on the left above the Notes bar (none at root, no duplicate chevron)
    ///    and step up one folder level at a time.
    /// 2. Opening the SAME synthetic saved long pinned note (`Work/Projects/long-handbook.md`) from Notes and from Home
    ///    presents the same compact header (`note.location` + `note.freshness`, no generic `"Notes"` heading, no top
    ///    `sheet.cancel`, no persistent `editor.linkedNotes` row), the same single-row Back + formatting + Pin/More
    ///    chrome, keyboard-up/down transitions, end scroll clearance, and Linked notes / Move to folder via More.
    /// 3. Opening from Home preserves clean Back return, dirty Keep editing / Discard confirmation, and explicit Save.
    func testNotesFloatingBackAndEditorToolbar() {
        launch([
            "--ui-test-navigation", "--ui-test-today",
            "--screenshot-notes-fixture", "--screenshot-notes-pinned",
            "--appearance-material=device-profile-a",
        ])
        let bounds = app.frame

        // 1. Notes Library root vs nested folders: floating Back above the Notes bar on the left, none at root.
        // Opening Notes also refreshes the fixture's pinned note preferences into JarvisSharedNotes for Home.
        openFromWheel("navigation.notes", picture: nil)
        guard screen(.notes).waitForExistence(timeout: 15) else {
            attachTree("notes-not-open")
            XCTFail("Notes did not open from More")
            return
        }
        let notesScroll = element("notes.scroll")
        guard notesScroll.waitForExistence(timeout: 15) else {
            attachTree("notes-scroll-missing")
            XCTFail("Notes list did not load")
            return
        }
        XCTAssertFalse(element("notes.folder.up").exists, "Folder Back must not appear at the vault root")
        XCTAssertTrue(element("notes.tags").waitForExistence(timeout: 5), "Tags button must appear at the vault root")
        XCTAssertTrue(element("notes.plus").waitForExistence(timeout: 5), "Floating + must appear on Notes")

        guard revealAndTapNotesRow("notes.folder.Work", in: notesScroll, bounds: bounds) else { return }
        guard element("notes.folder.Work/Projects").waitForExistence(timeout: 10) else {
            attachTree("work-folder-did-not-open")
            XCTFail("Work folder did not open. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }
        guard revealAndTapNotesRow("notes.folder.Work/Projects", in: notesScroll, bounds: bounds) else { return }
        guard element("notes.note.Work/Projects/release.md").waitForExistence(timeout: 10) else {
            attachTree("work-projects-did-not-open")
            XCTFail("Nested Work/Projects folder did not open. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }

        let folderBackMatches = app.buttons.matching(identifier: "notes.folder.up")
        XCTAssertEqual(folderBackMatches.count, 1, "Nested folder must show exactly one Back button (no duplicate chevron)")
        let folderBack = element("notes.folder.up")
        let plusButton = element("notes.plus")
        let notesTab = element("notes.tab.notes")
        XCTAssertFalse(element("notes.tags").exists, "Root Tags button must not appear inside a nested folder")
        XCTAssertLessThan(folderBack.frame.midX, bounds.midX, "Folder Back must sit on the left: \(folderBack.frame)")
        XCTAssertLessThanOrEqual(folderBack.frame.maxY, notesTab.frame.minY + 1,
                                 "Folder Back must float above the Notes bar: \(folderBack.frame) vs \(notesTab.frame)")
        XCTAssertEqual(folderBack.frame.midY, plusButton.frame.midY, accuracy: 6,
                       "Folder Back and + must align on the row above the Notes bar")
        XCTAssertFalse(folderBack.frame.intersects(plusButton.frame), "Folder Back and + must not overlap")
        picture("notes-nested-folder-back")

        // 2. Pushed long pinned note (`JarvisNotePageView`): compact header, single-row Back + formatting + Pin/More
        // just above the bottom tab bar, end clearance on scroll, keyboard-up/down, and Linked notes via More.
        let longNotePath = "Work/Projects/long-handbook.md"
        guard revealAndTapNotesRow("notes.note.\(longNotePath)", in: notesScroll, bounds: bounds) else { return }
        guard verifyOpenNoteSurface(route: "notes", expectedLocation: "long-handbook.md", expectedLinkCount: 2,
                                    aboveTabBar: true, bounds: bounds) else { return }

        tapElement("note.back")
        guard element("notes.note.Work/Projects/release.md").waitForExistence(timeout: 10) else {
            attachTree("note-back-to-folder-failed")
            XCTFail("Open-note Back must return to the nested folder the note was opened from. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }

        // Step up one folder at a time: Work/Projects -> Work -> root (Back disappears).
        tapElement("notes.folder.up")
        guard element("notes.folder.Work/Projects").waitForExistence(timeout: 5) else {
            attachTree("folder-back-to-work-failed")
            XCTFail("Folder Back must move up one level to Work. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }
        XCTAssertTrue(element("notes.folder.up").exists, "Folder Back must stay visible in Work")
        tapElement("notes.folder.up")
        XCTAssertTrue(waitUntil(timeout: 5) { !self.element("notes.folder.up").exists },
                      "Folder Back must disappear once back at the vault root")
        XCTAssertTrue(element("notes.tags").waitForExistence(timeout: 5), "Tags button must return at the vault root")

        // 3. Return to Home and open the EXACT SAME pinned long note (`JarvisNoteEditSheet`).
        tapIcon("today")
        guard screen(.today).waitForExistence(timeout: 10) else {
            attachTree("home-not-reopened")
            XCTFail("Home did not reopen from Notes")
            return
        }
        let homeScroll = element("today.list")
        guard homeScroll.waitForExistence(timeout: 10) else {
            attachTree("home-scroll-missing")
            XCTFail("Home scroll container did not appear")
            return
        }
        let pinnedIdentifier = "today.pin.\(longNotePath)"
        let pinnedTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        guard pinnedTile.waitForExistence(timeout: 10), pinnedTile.isHittable else {
            attachTree("home-pinned-note-missing")
            XCTFail("Synthetic pinned long note tile missing or not hittable on Home (exists=\(pinnedTile.exists), hittable=\(pinnedTile.isHittable), frame=\(pinnedTile.frame))")
            return
        }
        XCTAssertTrue(pinnedTile.label.localizedCaseInsensitiveContains("Synthetic long handbook"),
                      "Synthetic pinned note tile must be populated with its note title: \(pinnedTile.label)")
        pinnedTile.tap()

        guard verifyOpenNoteSurface(route: "home", expectedLocation: "long-handbook.md", expectedLinkCount: 2,
                                    aboveTabBar: false, bounds: bounds) else { return }
        let baselineBodies = editorBodyTexts()
        XCTAssertFalse(baselineBodies.isEmpty, "Note body editor must expose baseline text")
        XCTAssertTrue(baselineBodies.joined(separator: "\n").contains("Section 1: Synthetic rollout check"),
                      "Opened pinned note must show its synthetic body text")
        XCTAssertFalse(element("sheet.confirm").exists,
                       "Clean open note from Home must not show an extra Save button until edited")

        // Untouched Back dismisses cleanly back to Home without prompting.
        let noteToolbar = element("note.toolbar")
        tapElement("note.back")
        XCTAssertTrue(waitUntil(timeout: 5) { !noteToolbar.exists && self.screen(.today).exists },
                      "Clean Back in Home open-note editor must return to Home")

        // Dirty edit: Keep editing preserves the draft, Discard returns without persisting, Save persists.
        let reopenPinnedTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(reopenPinnedTile.isHittable, "Pinned note tile must remain hittable before dirty edit")
        reopenPinnedTile.tap()
        let noteBody = app.textViews.matching(identifier: "editor.body").firstMatch
        XCTAssertTrue(noteToolbar.waitForExistence(timeout: 10), "Home open-note editor did not reopen")
        XCTAssertTrue(noteBody.waitForExistence(timeout: 5), "Note body missing on reopen")

        noteBody.tap()
        let hideKeyboard = element("note.keyboard.hide")
        XCTAssertTrue(hideKeyboard.waitForExistence(timeout: 8), "Keyboard bar missing when editing from Home")
        noteBody.typeText(" [draft]")
        XCTAssertTrue(waitUntil(timeout: 5) { self.editorBodyTexts() != baselineBodies },
                      "Typing into the body must update the open-note text")
        let saveButton = element("sheet.confirm")
        XCTAssertTrue(saveButton.waitForExistence(timeout: 5),
                      "Explicit Save must appear on the keyboard bar once dirty")
        hideKeyboard.tap()
        let noteBack = element("note.back")
        XCTAssertTrue(noteBack.waitForExistence(timeout: 8), "Single-row Back did not return after hiding keyboard")
        XCTAssertTrue(noteToolbar.waitForExistence(timeout: 8), "Single-row toolbar did not return after hiding keyboard")
        XCTAssertTrue(saveButton.waitForExistence(timeout: 5),
                      "Explicit Save must stay visible on the single bottom row while dirty")
        XCTAssertEqual(noteBack.frame.midY, saveButton.frame.midY, accuracy: 6,
                       "Explicit Save must align on the same bottom row as Back and toolbar")
        XCTAssertFalse(noteToolbar.frame.intersects(saveButton.frame),
                       "Explicit Save must not overlap the formatting toolbar")
        let dirtyBodies = editorBodyTexts()
        XCTAssertTrue(dirtyBodies.joined(separator: "\n").contains("[draft]"),
                      "Typed edit must be present in the body: \(dirtyBodies)")
        picture("home-pinned-note-dirty")

        tapElement("note.back")
        let keepEditing = app.buttons["Keep editing"]
        let discard = app.buttons["Discard"]
        XCTAssertTrue(keepEditing.waitForExistence(timeout: 5), "Dirty Back must offer Keep editing")
        XCTAssertTrue(discard.exists, "Dirty Back must offer Discard")
        keepEditing.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !keepEditing.exists }, "Discard sheet did not close on Keep editing")
        XCTAssertTrue(noteToolbar.exists, "Keep editing must leave the open-note editor open with the draft")
        XCTAssertEqual(editorBodyTexts(), dirtyBodies, "Keep editing must preserve the unsaved body text")

        tapElement("note.back")
        XCTAssertTrue(discard.waitForExistence(timeout: 5), "Second dirty Back must still confirm discard")
        discard.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !noteToolbar.exists && self.screen(.today).exists },
                      "Confirming Discard must return to Home")

        // Reopening confirms Discard did not persist the edit; explicit Save persists and returns cleanly.
        let verifyTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(verifyTile.isHittable, "Pinned note tile must remain hittable after Discard")
        verifyTile.tap()
        XCTAssertTrue(noteToolbar.waitForExistence(timeout: 10), "Home open-note editor did not reopen after Discard")
        XCTAssertTrue(noteBody.waitForExistence(timeout: 5), "Note body missing after Discard")
        XCTAssertEqual(editorBodyTexts(), baselineBodies, "Discarded edit must not persist when reopening the note")
        XCTAssertFalse(saveButton.exists, "Clean note reopened after Discard must not show Save")

        noteBody.tap()
        XCTAssertTrue(hideKeyboard.waitForExistence(timeout: 8), "Keyboard bar missing before explicit Save")
        noteBody.typeText(" [saved]")
        XCTAssertTrue(saveButton.waitForExistence(timeout: 5), "Save checkmark missing after typing before Save")
        hideKeyboard.tap()
        XCTAssertTrue(saveButton.waitForExistence(timeout: 5), "Save checkmark missing on bottom row before Save")
        saveButton.tap()
        XCTAssertTrue(waitUntil(timeout: 8) { !noteToolbar.exists && self.screen(.today).exists },
                      "Explicit Save must persist the Home edit and return to Home")

        let savedTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(savedTile.isHittable, "Pinned note tile must remain hittable after Save")
        savedTile.tap()
        XCTAssertTrue(noteToolbar.waitForExistence(timeout: 10), "Home open-note editor did not reopen after Save")
        XCTAssertTrue(noteBody.waitForExistence(timeout: 5), "Note body missing after Save")
        XCTAssertTrue(editorBodyTexts().joined(separator: "\n").contains("[saved]"),
                      "Explicitly saved edit must persist when reopening the note")
        XCTAssertFalse(saveButton.exists, "Saved note must reopen clean without Save")
        tapElement("note.back")
        XCTAssertTrue(waitUntil(timeout: 5) { !noteToolbar.exists && self.screen(.today).exists },
                      "Saved note must dismiss cleanly on Back")
        XCTAssertFalse(discard.exists, "Clean Back after Save must not show a discard confirmation")
    }

    @discardableResult
    private func verifyOpenNoteSurface(route: String, expectedLocation: String, expectedLinkCount: Int,
                                       aboveTabBar: Bool, bounds: CGRect) -> Bool {
        let noteLocation = element("note.location")
        let noteFreshness = element("note.freshness")
        let noteBack = element("note.back")
        let noteToolbar = element("note.toolbar")
        let notePin = element("note.pin")
        let noteMore = element("note.more")
        let noteScroll = element("note.scroll")
        let noteBody = app.textViews.matching(identifier: "editor.body").firstMatch

        guard noteLocation.waitForExistence(timeout: 10),
              noteBack.waitForExistence(timeout: 10),
              noteToolbar.waitForExistence(timeout: 10),
              noteScroll.waitForExistence(timeout: 10),
              noteBody.waitForExistence(timeout: 10) else {
            attachTree("\(route)-open-note-prerequisites-missing")
            XCTFail("[\(route)] Open-note surface did not appear (location=\(noteLocation.exists), back=\(noteBack.exists), toolbar=\(noteToolbar.exists), scroll=\(noteScroll.exists), body=\(noteBody.exists))")
            return false
        }
        XCTAssertTrue(noteLocation.label.contains(expectedLocation),
                      "[\(route)] Header location must show file path: \(noteLocation.label)")
        XCTAssertTrue(noteFreshness.waitForExistence(timeout: 10), "[\(route)] Header freshness missing")
        XCTAssertTrue(notePin.waitForExistence(timeout: 10), "[\(route)] Pin action missing in open-note bottom bar")
        XCTAssertTrue(noteMore.waitForExistence(timeout: 10), "[\(route)] More menu missing in open-note bottom bar")

        // Old divergent modal chrome must not reappear on either route.
        XCTAssertFalse(element("sheet.cancel").exists, "[\(route)] Duplicate top Close (sheet.cancel) must not exist")
        XCTAssertFalse(element("editor.linkedNotes").exists, "[\(route)] Persistent Linked notes bar must not exist")
        XCTAssertFalse(element("editor.back").exists, "[\(route)] Separate floating editor.back must not exist")
        XCTAssertEqual(app.buttons.matching(identifier: "note.back").count, 1,
                       "[\(route)] Open note must expose exactly one Back button")

        // Back aligns on the same low row as the toolbar and Pin/More.
        let backFrame = noteBack.frame
        let toolbarFrame = noteToolbar.frame
        let pinFrame = notePin.frame
        let moreFrame = noteMore.frame
        XCTAssertLessThan(backFrame.midX, bounds.midX, "[\(route)] Open-note Back must sit on the left: \(backFrame)")
        XCTAssertEqual(backFrame.midY, toolbarFrame.midY, accuracy: 6,
                       "[\(route)] Back must align on the same row as the formatting toolbar: \(backFrame) vs \(toolbarFrame)")
        XCTAssertEqual(backFrame.midY, pinFrame.midY, accuracy: 6,
                       "[\(route)] Back must align with Pin: \(backFrame) vs \(pinFrame)")
        XCTAssertEqual(backFrame.midY, moreFrame.midY, accuracy: 6,
                       "[\(route)] Back must align with More: \(backFrame) vs \(moreFrame)")
        XCTAssertFalse(backFrame.intersects(toolbarFrame),
                       "[\(route)] Back must not overlap the formatting toolbar: \(backFrame) vs \(toolbarFrame)")
        if aboveTabBar {
            let tabTodayFrame = navButton("today").frame
            XCTAssertLessThanOrEqual(backFrame.maxY, tabTodayFrame.minY + 2,
                                     "[\(route)] Back must sit above the bottom tab bar: \(backFrame) vs \(tabTodayFrame)")
            XCTAssertLessThanOrEqual(tabTodayFrame.minY - toolbarFrame.maxY, 24,
                                     "[\(route)] Toolbar must sit close above the bottom tab bar: \(toolbarFrame) vs \(tabTodayFrame)")
        }
        let toolbarInset = toolbarFrame.insetBy(dx: -2, dy: -2)
        XCTAssertTrue(toolbarInset.contains(pinFrame),
                      "[\(route)] Pin must sit inside the open-note toolbar: \(pinFrame) in \(toolbarFrame)")
        XCTAssertTrue(toolbarInset.contains(moreFrame),
                      "[\(route)] More must sit inside the open-note toolbar: \(moreFrame) in \(toolbarFrame)")
        for tool in ["note.tool.undo", "note.tool.redo", "note.tool.linkNote"] {
            let button = element(tool)
            XCTAssertTrue(button.exists, "[\(route)] Formatting tool \(tool) must be available with keyboard down")
            let buttonFrame = button.frame
            XCTAssertTrue(toolbarInset.contains(buttonFrame),
                          "[\(route)] Formatting tool \(tool) must stay inside note.toolbar: \(buttonFrame) in \(toolbarFrame)")
        }
        picture("\(route)-open-note-back")

        // Scroll to the end of the long dark note and verify bottom end clearance above the single-row toolbar.
        let initialBodyFrame = noteBody.frame
        let initialBodyMaxY = initialBodyFrame.maxY
        XCTAssertFalse(initialBodyFrame.isEmpty, "[\(route)] Initial note body frame must be valid before scrolling")
        XCTAssertFalse(toolbarFrame.isEmpty, "[\(route)] Initial open-note toolbar frame must be valid before scrolling")
        XCTAssertGreaterThan(initialBodyMaxY, toolbarFrame.minY,
                             "[\(route)] Synthetic long note must overflow the initial viewport before scrolling")
        for _ in 0..<12 {
            let currentBodyFrame = noteBody.frame
            if !currentBodyFrame.isEmpty {
                let currentToolbarFrame = noteToolbar.frame
                if !currentToolbarFrame.isEmpty && currentBodyFrame.maxY <= currentToolbarFrame.minY + 2 {
                    break
                }
            }
            noteScroll.swipeUp()
        }
        let scrolledBodyFrame = noteBody.frame
        let scrolledToolbarFrame = noteToolbar.frame
        XCTAssertFalse(scrolledBodyFrame.isEmpty, "[\(route)] Final note body frame must be valid")
        XCTAssertFalse(scrolledToolbarFrame.isEmpty, "[\(route)] Final open-note toolbar frame must be valid")
        XCTAssertLessThan(scrolledBodyFrame.maxY, initialBodyMaxY - 120, "[\(route)] Long note must scroll cleanly")
        XCTAssertLessThanOrEqual(scrolledBodyFrame.maxY, scrolledToolbarFrame.minY + 2,
                                 "[\(route)] Final note line must scroll clear above the bottom toolbar: \(scrolledBodyFrame) vs \(scrolledToolbarFrame)")
        picture("\(route)-open-note-scrolled-end")

        // Keyboard up: focusing the body swaps smoothly to the keyboard bar; Hide keyboard restores the single-row bar.
        noteBody.tap()
        let hideKeyboard = element("note.keyboard.hide")
        XCTAssertTrue(hideKeyboard.waitForExistence(timeout: 8), "[\(route)] Keyboard bar Hide button missing when editing")
        XCTAssertTrue(element("note.tool.undo").exists, "[\(route)] Formatting tools must stay available with keyboard up")
        picture("\(route)-open-note-keyboard-up")
        hideKeyboard.tap()
        XCTAssertTrue(noteBack.waitForExistence(timeout: 8), "[\(route)] Single-row Back did not return after hiding keyboard")
        XCTAssertTrue(noteToolbar.waitForExistence(timeout: 8), "[\(route)] Single-row toolbar did not return after hiding keyboard")
        XCTAssertEqual(noteBack.frame.midY, noteToolbar.frame.midY, accuracy: 6,
                       "[\(route)] Back must stay aligned with toolbar after dismissing keyboard")

        // Linked notes (with count) and Move to folder remain accessible via More without a persistent bar.
        // Require BOTH the identifier and the localized count so an unloaded graph cannot pass on identifier alone.
        noteMore.tap()
        let expectedLinksLabel = "Linked notes (\(expectedLinkCount))"
        let linksMenuItem = app.buttons.matching(
            NSPredicate(format: "identifier == 'note.more.links' AND label CONTAINS %@", expectedLinksLabel)
        ).firstMatch
        let moveMenuItem = app.buttons.matching(NSPredicate(format: "label == 'Move to folder'")).firstMatch
        XCTAssertTrue(linksMenuItem.waitForExistence(timeout: 5),
                      "[\(route)] \(expectedLinksLabel) (identifier note.more.links) must appear in More once graph loads")
        XCTAssertTrue(moveMenuItem.exists, "[\(route)] Move to folder must remain accessible in More")
        linksMenuItem.tap()
        let connectionsSheet = element("connections.sheet")
        XCTAssertTrue(connectionsSheet.waitForExistence(timeout: 8), "[\(route)] Linked notes sheet did not open")
        let connectionsDone = element("connections.done")
        XCTAssertTrue(connectionsDone.waitForExistence(timeout: 5), "[\(route)] Linked notes Done button missing")
        connectionsDone.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !connectionsSheet.exists }, "[\(route)] Linked notes sheet did not close")
        return true
    }

    /// Verifies the unified open-note single-row Back + frosted formatting + Pin/More toolbar under large Dynamic Type
    /// and Appearance material settings over the SAME long dark synthetic pinned note opened from BOTH Notes and Home.
    func testNotesOpenNoteToolbarLargeTextAndAppearance() {
        launch([
            "--ui-test-navigation", "--ui-test-today",
            "--screenshot-notes-fixture", "--screenshot-notes-pinned",
            "--appearance-material=device-profile-a",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL",
        ])
        let bounds = app.frame
        let longNotePath = "Work/Projects/long-handbook.md"

        openFromWheel("navigation.notes", picture: nil)
        guard screen(.notes).waitForExistence(timeout: 15) else {
            attachTree("notes-xl-not-open")
            XCTFail("Notes did not open from More")
            return
        }
        let notesScroll = element("notes.scroll")
        guard notesScroll.waitForExistence(timeout: 15) else {
            attachTree("notes-xl-scroll-missing")
            XCTFail("Notes list did not load")
            return
        }
        guard revealAndTapNotesRow("notes.folder.Work", in: notesScroll, bounds: bounds) else { return }
        guard element("notes.folder.Work/Projects").waitForExistence(timeout: 10) else {
            attachTree("work-folder-xl-did-not-open")
            XCTFail("Work folder did not open at large text. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }
        guard revealAndTapNotesRow("notes.folder.Work/Projects", in: notesScroll, bounds: bounds) else { return }
        guard element("notes.note.\(longNotePath)").waitForExistence(timeout: 10) else {
            attachTree("long-note-xl-missing")
            XCTFail("Synthetic long note did not appear in Work/Projects at large text. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }
        guard revealAndTapNotesRow("notes.note.\(longNotePath)", in: notesScroll, bounds: bounds) else { return }
        guard verifyLargeTextOpenNoteChrome(route: "notes", aboveTabBar: true, bounds: bounds) else { return }

        tapElement("note.back")
        guard element("notes.note.Work/Projects/release.md").waitForExistence(timeout: 10) else {
            attachTree("note-back-xl-failed")
            XCTFail("Open-note Back must return to Work/Projects at large text. \(notesListDiagnostics(scroll: notesScroll))")
            return
        }
        tapIcon("today")
        guard screen(.today).waitForExistence(timeout: 10) else {
            attachTree("home-xl-not-open")
            XCTFail("Home did not open at large text")
            return
        }
        let homeScroll = element("today.list")
        guard homeScroll.waitForExistence(timeout: 10) else {
            attachTree("home-xl-list-missing")
            XCTFail("Home list missing at large text")
            return
        }
        let pinnedTile = revealPinnedTile("today.pin.\(longNotePath)", in: homeScroll, bounds: bounds)
        guard pinnedTile.waitForExistence(timeout: 10), pinnedTile.isHittable else {
            attachTree("home-xl-pinned-missing")
            XCTFail("Pinned long note missing or not hittable on Home at large text (exists=\(pinnedTile.exists), hittable=\(pinnedTile.isHittable), frame=\(pinnedTile.frame))")
            return
        }
        pinnedTile.tap()
        _ = verifyLargeTextOpenNoteChrome(route: "home", aboveTabBar: false, bounds: bounds)
    }

    @discardableResult
    private func verifyLargeTextOpenNoteChrome(route: String, aboveTabBar: Bool, bounds: CGRect) -> Bool {
        let noteLocation = element("note.location")
        let noteBack = element("note.back")
        let noteToolbar = element("note.toolbar")
        let notePin = element("note.pin")
        let noteMore = element("note.more")
        let noteScroll = element("note.scroll")
        let noteBody = app.textViews.matching(identifier: "editor.body").firstMatch
        guard noteLocation.waitForExistence(timeout: 10),
              noteBack.waitForExistence(timeout: 10),
              noteToolbar.waitForExistence(timeout: 10),
              notePin.waitForExistence(timeout: 10),
              noteMore.waitForExistence(timeout: 10),
              noteScroll.waitForExistence(timeout: 10),
              noteBody.waitForExistence(timeout: 10) else {
            attachTree("\(route)-open-note-xl-prerequisites-missing")
            XCTFail("[\(route)] Open-note chrome missing at large text (location=\(noteLocation.exists), back=\(noteBack.exists), toolbar=\(noteToolbar.exists), pin=\(notePin.exists), more=\(noteMore.exists), scroll=\(noteScroll.exists), body=\(noteBody.exists))")
            return false
        }
        XCTAssertFalse(element("sheet.cancel").exists, "[\(route)] Top Close must not appear at large text")
        XCTAssertFalse(element("editor.linkedNotes").exists, "[\(route)] Persistent Linked notes bar must not appear at large text")
        let backFrame = noteBack.frame
        let toolbarFrame = noteToolbar.frame
        let pinFrame = notePin.frame
        let moreFrame = noteMore.frame
        XCTAssertLessThan(backFrame.midX, bounds.midX, "[\(route)] Back must stay on the left at large text")
        XCTAssertEqual(backFrame.midY, toolbarFrame.midY, accuracy: 8,
                       "[\(route)] Back and toolbar must stay aligned on one row at large text")
        XCTAssertFalse(backFrame.intersects(toolbarFrame),
                       "[\(route)] Back and toolbar must not overlap at large text")
        if aboveTabBar {
            let tabTodayFrame = navButton("today").frame
            XCTAssertLessThanOrEqual(toolbarFrame.maxY, tabTodayFrame.minY + 2,
                                     "[\(route)] Toolbar must remain above the bottom tab bar at large text")
        }
        let toolbarInset = toolbarFrame.insetBy(dx: -2, dy: -2)
        XCTAssertTrue(toolbarInset.contains(pinFrame),
                      "[\(route)] Pin must not clip out of note.toolbar at large text")
        XCTAssertTrue(toolbarInset.contains(moreFrame),
                      "[\(route)] More must not clip out of note.toolbar at large text")
        XCTAssertTrue(element("note.tool.undo").exists, "[\(route)] Formatting tools must remain available at large text")
        for _ in 0..<12 {
            let currentBodyFrame = noteBody.frame
            if !currentBodyFrame.isEmpty {
                let currentToolbarFrame = noteToolbar.frame
                if !currentToolbarFrame.isEmpty && currentBodyFrame.maxY <= currentToolbarFrame.minY + 2 {
                    break
                }
            }
            noteScroll.swipeUp()
        }
        let finalBodyFrame = noteBody.frame
        let finalToolbarFrame = noteToolbar.frame
        XCTAssertFalse(finalBodyFrame.isEmpty, "[\(route)] Final note body frame must be valid at large text")
        XCTAssertFalse(finalToolbarFrame.isEmpty, "[\(route)] Final open-note toolbar frame must be valid at large text")
        XCTAssertLessThanOrEqual(finalBodyFrame.maxY, finalToolbarFrame.minY + 2,
                                 "[\(route)] End of long note must clear toolbar at large text: \(finalBodyFrame) vs \(finalToolbarFrame)")
        picture("\(route)-open-note-large-text")
        return true
    }

    /// Real touch-swipe regression for Calendar vertical scrolling starting on event items (#2498): verifies that slow
    /// and ordinary vertical swipes beginning inside editable, read-only and overlapping 5-day event blocks scroll the
    /// grid immediately just like empty-slot swipes, with no accidental open/edit/move/create or sideways paging, while
    /// preserving tap-to-open, deliberate hold-then-drag move (editable only), hold-empty-slot-to-create, sideways
    /// paging, and scrolling/tapping in Agenda and Month.
    func testCalendarScrollStartingOnEventsAndInteractions() {
        launch(["--ui-test-navigation", "--ui-test-today", "--screenshot-calendar-fixture", "--screenshot-calendar-mode=days"])
        openFromWheel("navigation.calendar", picture: nil)
        guard element("calendar.days").waitForExistence(timeout: 15) else {
            return XCTFail("Calendar 5-day view did not open")
        }

        let scroll = element("calendar.days")
        let heads = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.day.'"))
        let dayEvents = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.event.'"))
        let movedToast = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Moved to '")).firstMatch
        XCTAssertTrue(dayEvents.firstMatch.waitForExistence(timeout: 10), "Synthetic 5-day events did not load")
        XCTAssertEqual(heads.count, 5, "Expected five visible day columns")

        let scrollFrame = scroll.frame
        let safeBottom = scrollFrame.maxY - 140
        let initialFirstDay = heads.firstMatch.identifier

        // 1. Editable timed event ("Check-up", 11:00–12:00 on Today): slow vertical swipe starting inside the block
        // must scroll immediately without opening, moving or paging.
        let checkUp = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.event.' AND label BEGINSWITH 'Check-up,'"))
            .firstMatch
        XCTAssertTrue(checkUp.waitForExistence(timeout: 5), "Today's synthetic Check-up event is missing")
        let beforeEventSwipeY = checkUp.frame.minY
        dragVertically(
            from: CGPoint(x: checkUp.frame.midX, y: checkUp.frame.midY),
            deltaY: -180,
            within: scrollFrame,
            safeBottom: safeBottom
        )
        XCTAssertTrue(
            waitUntil(timeout: 3) { beforeEventSwipeY - checkUp.frame.minY > 40 },
            "Slow vertical swipe starting on an editable event left Calendar stuck: \(beforeEventSwipeY) -> \(checkUp.frame.minY)"
        )
        XCTAssertFalse(element("calendar.editor").exists, "Vertical scroll starting on an event must not open the editor")
        XCTAssertFalse(movedToast.exists, "Vertical scroll starting on an event must not move the event")
        XCTAssertEqual(heads.firstMatch.identifier, initialFirstDay, "Vertical scroll on an event must not page sideways")

        // Swipe back down starting inside a visible timed event to verify scrolling in both directions.
        guard let visibleForDown = visibleTimedEvent(
            in: dayEvents,
            scrollFrame: scrollFrame,
            maxMidY: safeBottom - 180,
            safeBottom: safeBottom
        ) ?? visibleTimedEvent(in: dayEvents, scrollFrame: scrollFrame, safeBottom: safeBottom) else {
            return XCTFail("No visible timed event available for downward scroll check")
        }
        let beforeDownY = visibleForDown.frame.minY
        dragVertically(
            from: CGPoint(x: visibleForDown.frame.midX, y: visibleForDown.frame.midY),
            deltaY: 180,
            within: scrollFrame,
            safeBottom: safeBottom
        )
        XCTAssertTrue(
            waitUntil(timeout: 3) { visibleForDown.frame.minY - beforeDownY > 40 },
            "Downward vertical swipe starting on a timed event left Calendar stuck: \(beforeDownY) -> \(visibleForDown.frame.minY)"
        )
        XCTAssertFalse(element("calendar.editor").exists, "Downward scroll on an event must not open the editor")
        XCTAssertEqual(heads.firstMatch.identifier, initialFirstDay, "Downward scroll on an event must not page sideways")

        // Compare against an empty-slot vertical swipe on the same grid (pick a mid-grid point with full drag room).
        guard let emptyPoint = emptyGridPoint(
            avoiding: dayEvents,
            scrollFrame: scrollFrame,
            minY: scrollFrame.minY + 180,
            maxY: safeBottom - 120
        ) ?? emptyGridPoint(avoiding: dayEvents, scrollFrame: scrollFrame, minY: scrollFrame.minY + 60, maxY: safeBottom - 40) else {
            return XCTFail("Could not locate an empty slot point in the 5-day grid")
        }
        let beforeEmptySwipeY = checkUp.frame.minY
        dragVertically(from: emptyPoint, deltaY: -180, within: scrollFrame, safeBottom: safeBottom)
        XCTAssertTrue(
            waitUntil(timeout: 3) { beforeEmptySwipeY - checkUp.frame.minY > 40 },
            "Empty-slot baseline vertical swipe did not scroll: \(beforeEmptySwipeY) -> \(checkUp.frame.minY)"
        )
        XCTAssertFalse(element("calendar.editor").exists, "Empty-slot vertical swipe must not create an event")

        // Return to top-of-day view around Check-up before testing tap, hold-to-move and hold-to-create.
        dragVertically(from: emptyPoint, deltaY: 180, within: scrollFrame, safeBottom: safeBottom)
        _ = waitUntil(timeout: 2) { checkUp.frame.midY > scrollFrame.minY + 40 && checkUp.frame.midY < safeBottom - 90 }

        // 2. Tap-to-open still opens the inline editor cleanly.
        point(checkUp.frame.midX, checkUp.frame.midY).tap()
        guard element("calendar.editor").waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.editor-open")
            return XCTFail("Tapping an event must still open its editor")
        }
        XCTAssertTrue(element("calendar.editor.delete").exists, "An existing event keeps its Delete control")
        XCTAssertFalse(app.staticTexts["Kept on this phone, waiting to be sent"].exists, "An untouched existing event has no kept tag")
        guard dismissCalendarEditor(in: "calendar.days", step: "checkup", failureMessage: "Event editor did not close on Done") else {
            return
        }

        // 3. Deliberate hold-then-drag moves an editable event without opening the editor or paging sideways.
        scrollEventIntoView(checkUp, scrollFrame: scrollFrame, safeBottom: safeBottom)
        let moveStart = point(checkUp.frame.midX, checkUp.frame.midY)
        let moveEnd = point(checkUp.frame.midX, min(safeBottom - 10, checkUp.frame.midY + 80))
        moveStart.press(forDuration: 0.6, thenDragTo: moveEnd, withVelocity: .slow, thenHoldForDuration: 0.05)
        XCTAssertTrue(movedToast.waitForExistence(timeout: 5), "Deliberate hold-then-drag on an editable event must move it")
        XCTAssertFalse(element("calendar.editor").exists, "Moving an event must not open the editor on release")
        XCTAssertEqual(heads.firstMatch.identifier, initialFirstDay, "Vertical move drag must not page sideways")

        // 4. Holding an empty slot still opens new-event creation, which must always run (never skipped when no slot is found).
        guard let createPoint = emptyGridPoint(
            avoiding: dayEvents, scrollFrame: scrollFrame, minY: scrollFrame.minY + 60, maxY: safeBottom - 40
        ) ?? emptyGridPoint(avoiding: dayEvents, scrollFrame: scrollFrame, minY: scrollFrame.minY + 40, maxY: safeBottom - 20) else {
            attachTree("missing-calendar.editor-create-slot")
            return XCTFail("Could not locate an empty slot to hold for new-event creation")
        }
        point(createPoint.x, createPoint.y).press(forDuration: 0.6)
        guard element("calendar.editor").waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.editor-create")
            return XCTFail("Holding an empty slot must open new-event creation")
        }
        // Untouched, a new event offers Discard changes and Done only: no Close, no "Kept on this phone" tag.
        let discardNew = element("calendar.editor.discard")
        XCTAssertTrue(discardNew.waitForExistence(timeout: 3), "A new event offers Discard changes")
        XCTAssertEqual(discardNew.label, "Discard changes", "A new event's discard button is labelled Discard changes")
        XCTAssertTrue(element("calendar.editor.done").exists, "A new event offers Done")
        XCTAssertFalse(element("calendar.editor.keep").exists, "A new event has no Close button")
        XCTAssertFalse(app.staticTexts["Kept on this phone, waiting to be sent"].exists, "A new event shows no kept tag")

        // Editing stores a draft on this phone: the footer swaps to the stored-draft button but keeps the same two exits.
        let newTitle = element("calendar.editor.title")
        XCTAssertTrue(newTitle.waitForExistence(timeout: 3), "A new event has a title field")
        newTitle.tap()
        newTitle.typeText("Draft check")
        let discardDraft = element("calendar.editor.discardDraft")
        guard discardDraft.waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.editor.discardDraft")
            return XCTFail("Editing a new event must store a draft and offer Discard changes")
        }
        XCTAssertEqual(discardDraft.label, "Discard changes", "A stored new draft is discarded with Discard changes")
        XCTAssertTrue(element("calendar.editor.done").exists, "A stored new draft still offers Done")
        XCTAssertFalse(element("calendar.editor.keep").exists, "A new event with a stored draft has no Close button")
        XCTAssertFalse(app.staticTexts["Kept on this phone, waiting to be sent"].exists, "A new event with a stored draft shows no kept tag")

        // Discard asks first, then closes the editor without saving anything to the (synthetic) calendar.
        discardDraft.tap()
        let confirmation = app.staticTexts["Discard the unsaved changes?"]
        guard confirmation.waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.editor-discard-confirmation")
            return XCTFail("Discarding a stored draft must ask for confirmation")
        }
        XCTAssertTrue(element("calendar.editor").exists, "The editor stays open while the confirmation is shown")
        let confirmButtons = app.buttons.matching(NSPredicate(format: "label == 'Discard changes'"))
        guard let confirm = confirmButtons.allElementsBoundByIndex.last(where: { $0.exists && $0.isHittable }) else {
            attachTree("missing-calendar.editor-discard-confirm-button")
            return XCTFail("The discard confirmation must offer Discard changes")
        }
        confirm.tap()
        XCTAssertTrue(
            waitUntil(timeout: 5) { !self.element("calendar.editor").exists },
            "Confirming the discard must close the new-event editor"
        )

        // 5. Horizontal paging + read-only event (Company update, Wed) + overlapping events (Market / Swim class, Sat).
        let bounds = app.frame
        var checkedReadOnly = false
        var checkedOverlapping = false
        for page in 0..<3 {
            let currentFirst = heads.firstMatch.identifier
            if !checkedReadOnly {
                let readOnly = app.descendants(matching: .any)
                    .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.event.' AND label BEGINSWITH 'Company update,'"))
                    .firstMatch
                if readOnly.exists {
                    scrollEventIntoView(readOnly, scrollFrame: scrollFrame, safeBottom: safeBottom)
                    let startY = readOnly.frame.minY
                    let deltaY: CGFloat = readOnly.frame.midY > scrollFrame.midY ? -160 : 160
                    dragVertically(
                        from: CGPoint(x: readOnly.frame.midX, y: readOnly.frame.midY),
                        deltaY: deltaY,
                        within: scrollFrame,
                        safeBottom: safeBottom
                    )
                    XCTAssertTrue(
                        waitUntil(timeout: 3) { abs(readOnly.frame.minY - startY) > 40 },
                        "Vertical swipe starting on a read-only event left Calendar stuck: \(startY) -> \(readOnly.frame.minY)"
                    )
                    XCTAssertFalse(element("calendar.editor").exists, "Scrolling on a read-only event must not open the editor")
                    XCTAssertEqual(heads.firstMatch.identifier, currentFirst, "Scrolling on a read-only event must not page")

                    // Wait for any earlier move toast to clear before verifying read-only refuses hold-then-drag move.
                    _ = waitUntil(timeout: 7) { !movedToast.exists }
                    scrollEventIntoView(readOnly, scrollFrame: scrollFrame, safeBottom: safeBottom)
                    let roStart = point(readOnly.frame.midX, readOnly.frame.midY)
                    let roEnd = point(readOnly.frame.midX, min(safeBottom - 10, readOnly.frame.midY + 80))
                    roStart.press(forDuration: 0.6, thenDragTo: roEnd, withVelocity: .slow, thenHoldForDuration: 0.05)
                    _ = waitUntil(timeout: 1) { movedToast.exists || self.element("calendar.editor").exists }
                    XCTAssertFalse(movedToast.exists, "Read-only event must not move on hold-then-drag")
                    XCTAssertFalse(element("calendar.editor").exists, "Failed move on read-only event must not open the editor")

                    // Tapping a read-only event still opens its details and closes cleanly via calendar.editor.done.
                    scrollEventIntoView(readOnly, scrollFrame: scrollFrame, safeBottom: safeBottom)
                    point(readOnly.frame.midX, readOnly.frame.midY).tap()
                    guard element("calendar.editor").waitForExistence(timeout: 5) else {
                        attachTree("missing-calendar.editor-readonly")
                        return XCTFail("Tapping a read-only event must open its details")
                    }
                    guard dismissCalendarEditor(
                        in: "calendar.days",
                        step: "readonly",
                        failureMessage: "Read-only event details did not close on Done"
                    ) else {
                        return
                    }
                    checkedReadOnly = true
                }
            }
            if !checkedOverlapping {
                let overlap = app.descendants(matching: .any)
                    .matching(NSPredicate(
                        format: "identifier BEGINSWITH 'calendar.days.event.' AND (label BEGINSWITH 'Market,' OR label BEGINSWITH 'Swim class,')"
                    ))
                    .firstMatch
                if overlap.exists {
                    scrollEventIntoView(overlap, scrollFrame: scrollFrame, safeBottom: safeBottom)
                    let startY = overlap.frame.minY
                    let deltaY: CGFloat = overlap.frame.midY > scrollFrame.midY ? -160 : 160
                    dragVertically(
                        from: CGPoint(x: overlap.frame.midX, y: overlap.frame.midY),
                        deltaY: deltaY,
                        within: scrollFrame,
                        safeBottom: safeBottom
                    )
                    XCTAssertTrue(
                        waitUntil(timeout: 3) { abs(overlap.frame.minY - startY) > 40 },
                        "Vertical swipe starting on an overlapping event left Calendar stuck: \(startY) -> \(overlap.frame.minY)"
                    )
                    XCTAssertFalse(element("calendar.editor").exists, "Scrolling on an overlapping event must not open the editor")
                    XCTAssertEqual(heads.firstMatch.identifier, currentFirst, "Scrolling on an overlapping event must not page")
                    checkedOverlapping = true
                }
            }
            if checkedReadOnly && checkedOverlapping && page > 0 { break }
            point(bounds.maxX - 40, scrollFrame.midY).press(
                forDuration: 0.05,
                thenDragTo: point(bounds.minX + 60, scrollFrame.midY),
                withVelocity: XCUIGestureVelocity(900),
                thenHoldForDuration: 0.1
            )
            guard waitUntil(timeout: 3, { heads.firstMatch.identifier != currentFirst }) else {
                attachTree("calendar-page-stuck-\(page)")
                return XCTFail("Horizontal paging swipe \(page) did not advance the 5-day window")
            }
        }
        XCTAssertTrue(checkedReadOnly, "Fixture sweep must verify scrolling and move-blocking on a read-only event")
        XCTAssertTrue(checkedOverlapping, "Fixture sweep must verify scrolling on an overlapping event block")

        // 6. Agenda view: real vertical touch swipe starting inside a visible event row scrolls with no accidental open.
        tapElement("calendar.mode.agenda")
        let agenda = element("calendar.agenda")
        guard agenda.waitForExistence(timeout: 10) else {
            attachTree("missing-calendar.agenda")
            return XCTFail("Calendar Agenda view did not open")
        }
        let agendaEvents = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.agenda.event.'"))
        guard agendaEvents.firstMatch.waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.agenda.events")
            return XCTFail("Synthetic Agenda events did not load")
        }
        let agendaFrame = agenda.frame
        let agendaSafeBottom = calendarSafeBottom(for: agendaFrame)
        if let agendaRow = visibleElement(
            in: agendaEvents,
            within: agendaFrame,
            minMidY: agendaFrame.minY + 180,
            safeBottom: agendaSafeBottom
        ) ?? visibleElement(in: agendaEvents, within: agendaFrame, safeBottom: agendaSafeBottom) {
            let beforeAgendaY = agendaRow.frame.minY
            dragVertically(
                from: CGPoint(x: agendaRow.frame.midX, y: agendaRow.frame.midY),
                deltaY: -180,
                within: agendaFrame,
                safeBottom: agendaSafeBottom
            )
            XCTAssertTrue(
                waitUntil(timeout: 3) { beforeAgendaY - agendaRow.frame.minY > 40 },
                "Vertical swipe starting on an Agenda event row did not scroll: \(beforeAgendaY) -> \(agendaRow.frame.minY)"
            )
            XCTAssertFalse(element("calendar.editor").exists, "Scrolling on an Agenda event must not open its editor")
        } else {
            XCTFail("No visible synthetic Agenda event row found for scroll check")
        }
        guard let tappableAgenda = visibleElement(in: agendaEvents, within: agendaFrame, safeBottom: agendaSafeBottom) else {
            attachTree("missing-tappable-calendar.agenda.event")
            return XCTFail("No unobstructed Agenda event row found to tap")
        }
        let agendaTapFrame = tappableAgenda.frame
        point(agendaTapFrame.midX, agendaTapFrame.midY).tap()
        guard element("calendar.editor").waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.editor-agenda")
            return XCTFail("Tapping an Agenda event must open its editor")
        }
        guard dismissCalendarEditor(
            in: "calendar.agenda",
            step: "agenda",
            failureMessage: "Agenda event editor did not close"
        ) else {
            return
        }

        // 7. Month view: vertical touch swipe starting inside a day cell/event pill does not open an editor, and tap still opens.
        tapElement("calendar.mode.month")
        let month = element("calendar.month")
        guard month.waitForExistence(timeout: 10) else {
            attachTree("missing-calendar.month")
            return XCTFail("Calendar Month view did not open")
        }
        let monthDays = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.month.day.'"))
        let monthEvents = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.month.event.'"))
        guard monthDays.firstMatch.waitForExistence(timeout: 5) else {
            attachTree("missing-calendar.month.days")
            return XCTFail("Month day cells did not load")
        }
        let monthFrame = month.frame
        let monthSafeBottom = calendarSafeBottom(for: monthFrame)
        guard let dayCell = visibleElement(in: monthDays, within: monthFrame, safeBottom: monthSafeBottom) else {
            attachTree("missing-tappable-calendar.month.day")
            return XCTFail("No unobstructed Month day cell found for scroll check")
        }
        let dayCellFrame = dayCell.frame
        dragVertically(
            from: CGPoint(x: dayCellFrame.midX, y: dayCellFrame.midY),
            deltaY: -160,
            within: monthFrame,
            safeBottom: monthSafeBottom
        )
        XCTAssertFalse(element("calendar.editor").exists, "Vertical swipe on a Month cell must not open an editor")
        if monthEvents.firstMatch.waitForExistence(timeout: 5) {
            guard let monthRow = visibleElement(in: monthEvents, within: monthFrame, safeBottom: monthSafeBottom) else {
                attachTree("missing-tappable-calendar.month.event")
                return XCTFail("No unobstructed Month event row found to tap")
            }
            let monthTapFrame = monthRow.frame
            point(monthTapFrame.midX, monthTapFrame.midY).tap()
            guard element("calendar.editor").waitForExistence(timeout: 5) else {
                attachTree("missing-calendar.editor-month")
                return XCTFail("Tapping a Month event must open its editor")
            }
            guard dismissCalendarEditor(
                in: "calendar.month",
                step: "month",
                failureMessage: "Month event editor did not close"
            ) else {
                return
            }
        }
    }

    /// Dismisses an open inline calendar editor, scrolling the enclosing calendar scroll view if an inline Agenda or
    /// Month editor's footer sits beneath the floating bar, and fails early with an accessibility tree dump on error.
    private func dismissCalendarEditor(
        in scrollIdentifier: String,
        preferring preferredButtonIdentifier: String = "calendar.editor.done",
        step: String,
        failureMessage: String
    ) -> Bool {
        let preferred = element(preferredButtonIdentifier)
        let fallback = element("calendar.editor.done")
        let target: XCUIElement
        let targetIdentifier: String
        if preferred.waitForExistence(timeout: preferredButtonIdentifier == "calendar.editor.done" ? 5 : 2) {
            target = preferred
            targetIdentifier = preferredButtonIdentifier
        } else if preferredButtonIdentifier != "calendar.editor.done", fallback.waitForExistence(timeout: 5) {
            target = fallback
            targetIdentifier = "calendar.editor.done"
        } else {
            attachTree("missing-\(preferredButtonIdentifier)-\(step)")
            XCTFail("\(failureMessage): missing \(preferredButtonIdentifier) button")
            return false
        }
        let scroll = element(scrollIdentifier)
        let scrollExists = scroll.exists
        let safeBottom = scrollExists ? calendarSafeBottom(for: scroll.frame) : app.frame.maxY - 140
        for _ in 0..<4 {
            if target.isHittable {
                let frame = target.frame
                if !frame.isEmpty, frame.maxY <= safeBottom { break }
            }
            if scrollExists {
                scroll.swipeUp(velocity: .slow)
            } else {
                app.swipeUp(velocity: .slow)
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        target.tap()
        guard waitUntil(timeout: 5, { !self.element("calendar.editor").exists }) else {
            attachTree("stuck-calendar.editor-\(step)-after-\(targetIdentifier)")
            XCTFail(failureMessage)
            return false
        }
        return true
    }

    private func dragVertically(from start: CGPoint, deltaY: CGFloat, within scrollFrame: CGRect, safeBottom: CGFloat) {
        let clampedEndY = min(safeBottom, max(scrollFrame.minY + 24, start.y + deltaY))
        point(start.x, start.y).press(
            forDuration: 0.05,
            thenDragTo: point(start.x, clampedEndY),
            withVelocity: .slow,
            thenHoldForDuration: 0
        )
    }

    private func visibleTimedEvent(
        in query: XCUIElementQuery,
        scrollFrame: CGRect,
        maxMidY: CGFloat? = nil,
        safeBottom: CGFloat
    ) -> XCUIElement? {
        let upperBound = maxMidY ?? safeBottom
        let count = min(query.count, 20)
        for index in 0..<count {
            let candidate = query.element(boundBy: index)
            guard candidate.exists, candidate.isHittable, !candidate.label.hasSuffix(", all day") else { continue }
            let frame = candidate.frame
            if frame.width >= 18, frame.height >= 18, frame.midY > scrollFrame.minY + 40, frame.midY < upperBound {
                return candidate
            }
        }
        return nil
    }

    /// Top safe bound for full-screen calendar scroll views (`calendar.agenda`, `calendar.month`) whose frame starts at
    /// `y = 0` under the floating `.safeAreaBar(edge: .top)` header (`page.title`). Tapping a row scrolled behind that
    /// header hits the header bar instead of the event button underneath.
    private func calendarSafeTop(for scrollFrame: CGRect) -> CGFloat {
        let title = element("page.title")
        let titleFrame = title.exists ? title.frame : .zero
        let headerBottom = titleFrame.isEmpty ? 0 : titleFrame.maxY + 20
        return max(scrollFrame.minY + 40, headerBottom)
    }

    /// Bottom safe bound above the Calendar floating bar (`calendar.page`) and bottom navigation dock.
    private func calendarSafeBottom(for scrollFrame: CGRect) -> CGFloat {
        let bar = element("calendar.page")
        let barFrame = bar.exists ? bar.frame : .zero
        let barTop = barFrame.isEmpty ? scrollFrame.maxY - 140 : barFrame.minY - 12
        return min(scrollFrame.maxY - 140, barTop)
    }

    private func visibleElement(
        in query: XCUIElementQuery,
        within scrollFrame: CGRect,
        minMidY: CGFloat? = nil,
        safeBottom: CGFloat
    ) -> XCUIElement? {
        let safeTop = calendarSafeTop(for: scrollFrame)
        let lowerMidBound = max(safeTop, minMidY ?? safeTop)
        let count = min(query.count, 20)
        var fallback: XCUIElement?
        for index in 0..<count {
            let candidate = query.element(boundBy: index)
            guard candidate.exists, candidate.isHittable else { continue }
            let frame = candidate.frame
            guard frame.width >= 18, frame.height >= 18 else { continue }
            if frame.minY >= safeTop, frame.maxY <= safeBottom, frame.midY >= lowerMidBound {
                return candidate
            }
            if fallback == nil, frame.midY >= max(lowerMidBound, safeTop + 16), frame.midY <= safeBottom - 16 {
                fallback = candidate
            }
        }
        return fallback
    }

    private func emptyGridPoint(
        avoiding events: XCUIElementQuery,
        scrollFrame: CGRect,
        minY: CGFloat,
        maxY: CGFloat
    ) -> CGPoint? {
        guard minY < maxY else { return nil }
        let count = min(events.count, 24)
        let frames = (0..<count).map { events.element(boundBy: $0).frame }.filter { !$0.isEmpty }
        let xs = stride(from: scrollFrame.minX + 70, to: scrollFrame.maxX - 24, by: 56)
        let ys = stride(from: minY, to: maxY, by: 44)
        for y in ys {
            for x in xs {
                let probe = CGRect(x: x - 12, y: y - 12, width: 24, height: 24)
                if !frames.contains(where: { $0.intersects(probe) }) {
                    return CGPoint(x: x, y: y)
                }
            }
        }
        return nil
    }

    private func scrollEventIntoView(_ target: XCUIElement, scrollFrame: CGRect, safeBottom: CGFloat) {
        let scroll = element("calendar.days")
        for _ in 0..<4 {
            let midY = target.frame.midY
            if target.isHittable, midY > scrollFrame.minY + 50, midY < safeBottom - 90 { return }
            if midY >= safeBottom - 90 {
                scroll.swipeUp(velocity: .default)
            } else {
                scroll.swipeDown(velocity: .default)
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
    }

    private func editorBodyTexts() -> [String] {
        let bodies = app.textViews.matching(identifier: "editor.body")
        return (0..<bodies.count).map { (bodies.element(boundBy: $0).value as? String) ?? "" }
    }

    private func revealPinnedTile(_ identifier: String, in scroll: XCUIElement, bounds: CGRect) -> XCUIElement {
        // Resolve the actual Button action target so the test proves the tappable tile itself exposes its note title.
        let tile = app.buttons.matching(identifier: identifier).firstMatch
        _ = tile.waitForExistence(timeout: 5)
        let maxBottom = bounds.maxY - 120
        for _ in 0..<6 {
            if tile.exists && tile.isHittable && tile.frame.maxY <= maxBottom { break }
            scroll.swipeUp(velocity: .default)
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return tile
    }

    /// Scrolls `notes.scroll` only when needed so `identifier` is genuinely visible above the floating Notes bar,
    /// verifies it is hittable at an unobstructed point clear of the floating Back and `+` buttons, and performs one
    /// real tap. Rows already visible beside `+` (such as `notes.folder.Work` at standard text size) are tapped directly
    /// without scrolling away, preserving regression coverage against bottom-overlay hit-testing regressions.
    private func revealAndTapNotesRow(
        _ identifier: String,
        in scroll: XCUIElement,
        bounds: CGRect,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> Bool {
        let row = app.buttons[identifier].firstMatch
        _ = row.waitForExistence(timeout: 5)

        let rawScrollFrame = scroll.frame
        let scrollFrame = rawScrollFrame.height > 0 ? rawScrollFrame : bounds
        let topLimit = max(scrollFrame.minY + 12, bounds.minY + 104)
        let tabBar = app.buttons["notes.tab.notes"].firstMatch
        let barTop = tabBar.exists ? tabBar.frame.minY - 10 : bounds.maxY - 140
        let plus = app.buttons["notes.plus"].firstMatch
        let plusFrame = plus.exists ? plus.frame : .zero
        let back = app.buttons["notes.folder.up"].firstMatch
        let backFrame = back.exists ? back.frame : .zero

        func unobstructedTapPoint(for frame: CGRect) -> CGPoint? {
            guard frame.width > 0, frame.height > 0,
                  frame.minY >= topLimit, frame.maxY <= barTop else { return nil }
            let plusGuard = plusFrame.isEmpty ? .null : plusFrame.insetBy(dx: -4, dy: -4)
            let backGuard = backFrame.isEmpty ? .null : backFrame.insetBy(dx: -4, dy: -4)
            let candidateXs = [
                frame.minX + min(60, frame.width * 0.25),
                frame.midX,
                frame.minX + frame.width * 0.35,
            ]
            for x in candidateXs {
                let candidate = CGPoint(x: x, y: frame.midY)
                if bounds.contains(candidate),
                   !plusGuard.contains(candidate),
                   !backGuard.contains(candidate) {
                    return candidate
                }
            }
            return nil
        }

        let safeBottom = max(topLimit + 80, barTop - 48)
        for _ in 0..<8 {
            let exists = row.exists
            let currentFrame = exists ? row.frame : .zero
            if exists, let tapPoint = unobstructedTapPoint(for: currentFrame), row.isHittable {
                point(tapPoint.x, tapPoint.y).tap()
                return true
            }
            let scrollDownToRevealLowerRow = !exists || currentFrame.isEmpty || currentFrame.minY >= topLimit
            if scrollDownToRevealLowerRow {
                let startY = max(topLimit + 60, safeBottom - 40)
                dragVertically(
                    from: CGPoint(x: bounds.midX, y: startY),
                    deltaY: -260,
                    within: scrollFrame,
                    safeBottom: safeBottom
                )
            } else {
                let startY = min(safeBottom - 60, topLimit + 60)
                dragVertically(
                    from: CGPoint(x: bounds.midX, y: startY),
                    deltaY: 260,
                    within: scrollFrame,
                    safeBottom: safeBottom
                )
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }

        let finalExists = row.exists
        let finalFrame = finalExists ? row.frame : .zero
        if finalExists, let tapPoint = unobstructedTapPoint(for: finalFrame), row.isHittable {
            point(tapPoint.x, tapPoint.y).tap()
            return true
        }

        attachTree("notes-row-unreachable-\(identifier)")
        XCTFail(
            "Notes row '\(identifier)' was not visibly unobstructed and hittable "
                + "(exists=\(finalExists), hittable=\(finalExists && row.isHittable), frame=\(finalFrame), "
                + "topLimit=\(topLimit), barTop=\(barTop), plus=\(plusFrame), back=\(backFrame)). "
                + notesListDiagnostics(scroll: scroll),
            file: file,
            line: line
        )
        return false
    }

    private func notesListDiagnostics(scroll: XCUIElement) -> String {
        let trail = element("notes.folder.trail")
        let plus = element("notes.plus")
        let back = element("notes.folder.up")
        let tab = element("notes.tab.notes")
        let rows = app.buttons.matching(
            NSPredicate(format: "identifier BEGINSWITH 'notes.folder.' OR identifier BEGINSWITH 'notes.note.'")
        )
        let rowSummaries = (0..<min(rows.count, 8)).map { index -> String in
            let item = rows.element(boundBy: index)
            return "\(item.identifier)@\(item.frame)(hittable=\(item.isHittable))"
        }
        return "scroll=\(scroll.frame), trail=\(trail.exists ? trail.label : "root"), "
            + "plus=\(plus.exists ? "\(plus.frame)" : "none"), "
            + "back=\(back.exists ? "\(back.frame)" : "none"), "
            + "tab=\(tab.exists ? "\(tab.frame)" : "none"), "
            + "rows=[\(rowSummaries.joined(separator: ", "))]"
    }

    private func copenhagenDayIdentifier(_ date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen") ?? TimeZone(secondsFromGMT: 0)!
        return "calendar.days.day.\(calendar.component(.day, from: date))"
    }

    /// Swipes up a few times over a view (its element, or the middle of the screen) to reach its bottom.
    private func scrollToBottom(_ identifier: String?) {
        let target = identifier.map { element($0) }
        for _ in 0..<4 {
            if let target, target.exists { target.swipeUp(velocity: .fast) } else { app.swipeUp(velocity: .fast) }
        }
        _ = waitUntil(timeout: 1.5) { false }
    }

    /// Opens More, optionally takes its picture, brings the title clear of the navigation and taps it.
    private func openFromWheel(_ identifier: String, picture name: String?) {
        tapIcon("more")
        guard moreSheet.waitForExistence(timeout: 5) else { return attachTree("more-not-open-for-\(identifier)") }
        if let name { picture(name) }
        revealInWheel(identifier)
        tapElement(identifier)
    }

    /// Opens a timed event of the day view in its editor, then its date picker and its time picker, one picture each.
    private func openPickers() {
        let events = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'calendar.days.event.'"))
        guard events.firstMatch.waitForExistence(timeout: 5) else { return attachTree("no-day-view-event") }
        let timed = (0..<min(events.count, 12)).map { events.element(boundBy: $0) }
            .first { $0.frame.height > 30 && $0.isHittable } ?? events.firstMatch
        point(timed.frame.midX, timed.frame.minY + min(12, timed.frame.height / 2)).tap()
        for (chip, name) in [("calendar.editor.date", "design-date-picker"), ("calendar.editor.start", "design-time-picker")] {
            guard element(chip).waitForExistence(timeout: 5) else { attachTree("missing-\(chip)"); continue }
            tapElement(chip)
            _ = element("picker.sheet").waitForExistence(timeout: 5)
            picture(name)
            tapElement("picker.done")
            _ = waitUntil(timeout: 3) { !self.element("picker.sheet").exists }
        }
        picture("design-event-editor")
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

    /// Scrolls the open More wheel to its last row, Settings, taps it where a finger would, and expects Settings with
    /// More closed.
    private func openSettings(_ attempt: String) {
        let row = element("navigation.settings")
        revealInWheel("navigation.settings")
        guard row.exists else {
            attachTree("settings-\(attempt)-no-row")
            return XCTFail("[settings-\(attempt)] the Settings row is not in the open More wheel")
        }
        point(row.frame.minX + 60, row.frame.midY).tap()
        // A tap while the wheel is still gliding after a drag only stops it, as on a device; tap the settled row
        // once more, with the tree attached.
        if !screen(.settings).waitForExistence(timeout: 3), moreSheet.exists, row.exists {
            attachTree("settings-\(attempt)-retry")
            point(row.frame.minX + 60, row.frame.midY).tap()
        }
        let opened = screen(.settings).waitForExistence(timeout: 5)
        if !opened { attachTree("settings-\(attempt)-not-opened") }
        XCTAssertTrue(opened, "[settings-\(attempt)] Settings did not open from More")
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "[settings-\(attempt)] More stayed open")
        record("settings-\(attempt)", page: .settings)
    }

    /// Taps a navigation icon and expects its page. A tap the Simulator drops (the page did not appear within 5 s) is
    /// tried once more, with the tree attached; a page that never opens still fails.
    private func tapNavigation(_ id: String, opens page: Page) {
        tapIcon(id)
        if !screen(page).waitForExistence(timeout: 5) {
            attachTree("tap-\(id)-retry")
            tapIcon(id)
        }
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

    /// Drags the open wheel a row at a time, as a finger does, until the row sits inside the wheel (#2455: the wheel
    /// is centred on the screen, so a row may be above it or below it). The wheel is lazy and Settings is its last
    /// row, so it may not exist until the wheel has moved.
    private func revealInWheel(_ identifier: String) {
        let row = element(identifier)
        let wheel = element("navigation.wheel")
        // Without the wheel's own element, its place: about seven 64 pt rows around the middle of the screen.
        let frame = wheel.waitForExistence(timeout: 3) ? wheel.frame
            : CGRect(x: app.frame.minX + 28, y: app.frame.midY - 224, width: app.frame.width - 56, height: 448)
        let x = frame.minX + frame.width / 3
        let margin = frame.height * 0.2
        for _ in 0..<6 {
            let isAbove = row.exists && row.frame.midY < frame.minY + margin
            guard !row.exists || isAbove || row.frame.midY > frame.maxY - margin else { return }
            // Up brings later rows in; down brings earlier rows in.
            let step: CGFloat = isAbove ? 64 : -64
            point(x, frame.midY).press(forDuration: 0.05, thenDragTo: point(x, frame.midY + step),
                                       withVelocity: XCUIGestureVelocity(300), thenHoldForDuration: 0.4)
        }
    }

    /// Holds Notes in the wheel until it lifts, drops it into slot `index` of the bar it makes and expects it pinned.
    private func pinNotes(at index: Int) {
        drag(.notes, to: slot(index, of: 4))
        let pinned = element("navigation.pin.notes").waitForExistence(timeout: 5)
        if !pinned { attachTree("pin-notes") }
        XCTAssertTrue(pinned, "Holding Notes and dropping it on the navigation did not pin it")
        // A picture only: the pin has moved More, so the icon positions read at launch no longer hold.
        snapshot("pin-notes")
    }

    /// Holds a page in the open wheel until it lifts, drags it to `target` and lets go. More stays open and the page
    /// does not open. A page that lands on the bar leaves the wheel; otherwise the wheel stays where it was.
    private func drag(_ page: Page, to target: XCUICoordinate, pins: Bool = true) {
        revealInWheel("navigation.\(page.rawValue)")
        let row = element("navigation.\(page.rawValue)")
        guard row.waitForExistence(timeout: 3) else {
            return XCTFail("The More wheel has no \(page.rawValue) row")
        }
        let before = row.frame.midY
        point(row.frame.minX + 60, before).press(forDuration: 0.8, thenDragTo: target,
                                                 withVelocity: XCUIGestureVelocity(400), thenHoldForDuration: 0.3)
        XCTAssertTrue(moreSheet.exists, "Dropping \(page.rawValue) closed More")
        XCTAssertFalse(screen(page).exists, "Dropping \(page.rawValue) also opened it")
        if pins {
            XCTAssertTrue(waitUntil(timeout: 2) { !row.exists }, "\(page.rawValue) is on the bar and still in More")
        } else {
            XCTAssertTrue(waitUntil(timeout: 2) { row.exists && abs(row.frame.midY - before) < 5 },
                          "The More wheel scrolled while \(page.rawValue) was lifted")
        }
    }

    /// The centre of slot `index` on a centred bar of `count` 44 pt icons 26 pt apart.
    private func slot(_ index: Int, of count: Int) -> XCUICoordinate {
        point(app.frame.midX + (CGFloat(index) - CGFloat(count - 1) / 2) * 70, iconFrames["today"]?.midY ?? 0)
    }

    /// Holds a bar icon, then drags it to `target` in the same gesture.
    private func holdAndDrag(_ identifier: String, to target: XCUICoordinate, hold: TimeInterval = 0.8) {
        element(identifier).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: hold, thenDragTo: target, withVelocity: XCUIGestureVelocity(400),
                   thenHoldForDuration: 0.3)
    }

    /// Holds Home to arrange the bar, takes every pin off with its minus and finishes with a tap above the bar.
    private func removeEveryPin() {
        navButton("today").press(forDuration: 0.8)
        let done = element("navigation.edit.done")
        XCTAssertTrue(done.waitForExistence(timeout: 5), "Holding Home did not arrange the bar")
        let minuses = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'navigation.remove.'"))
        for _ in 0..<2 where minuses.firstMatch.waitForExistence(timeout: 2) { minuses.firstMatch.tap() }
        XCTAssertEqual(minuses.count, 0, "A minus did not remove its pin")
        point(app.frame.midX, app.frame.midY).tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !done.exists }, "A tap outside did not finish arranging")
        refreshIconFrames()
    }

    /// Closes More with its icon, wherever the bar has it now.
    private func closeMore(at more: XCUICoordinate) {
        more.tap()
        XCTAssertTrue(waitUntil(timeout: 3) { !self.moreSheet.exists }, "More did not close")
        refreshIconFrames()
    }

    private func refreshIconFrames() {
        for id in icons { iconFrames[id] = navButton(id).frame }
    }

    /// The bar's icons from left to right, by page.
    private func barOrder() -> [String] {
        app.buttons.matching(NSPredicate(format: "identifier IN {'navigation.today', 'navigation.chat', "
            + "'navigation.more'} OR identifier BEGINSWITH 'navigation.pin.'"))
            .allElementsBoundByIndex.sorted { $0.frame.midX < $1.frame.midX }
            .map { String($0.identifier.split(separator: ".").last ?? "") }
    }

    private func expectBarOrder(_ expected: [String], _ message: String) {
        _ = waitUntil(timeout: 5) { self.barOrder() == expected }
        XCTAssertEqual(barOrder(), expected, message)
    }

    /// A picture without checks. Taking it can time out on a busy Simulator ("Failed to get screenshot"); that is an
    /// expected, non-strict failure, so a missing picture never fails the gate.
    private func picture(_ name: String) {
        step += 1
        let options = XCTExpectedFailure.Options()
        options.isStrict = false
        XCTExpectFailure("A design picture is not a check", options: options) {
            let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            attachment.name = String(format: "%02d-", step) + name
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }

    private func tapElement(_ identifier: String) {
        let target = element(identifier)
        guard target.waitForExistence(timeout: 5) else { return attachTree("missing-\(identifier)") }
        let frame = target.frame
        point(frame.minX + min(60, frame.width / 2), frame.midY).tap()
    }

    // MARK: Checks

    private enum Page: String {
        case today, chat, voice, settings, notes, status, proactive, calendar, health, softwareFactory, usage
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

    /// What is drawn: the active icon is ink, the others faint ink (about 0.86 and 0.54 from the page behind). With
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

    /// How much stronger the active icon's strokes stand from the page than an inactive icon's.
    private static let activeMargin = 0.15

    /// How far the strongest strokes in the region stand from its median (the page behind): the darkest below it in
    /// the light theme, the brightest above it in the dark theme. The stroke colour, not how much the icon covers,
    /// so Home's filled door does not count as active.
    /// The mean brightness of a region of a screenshot, 0 to 1.
    private func meanLuma(at frame: CGRect, in shot: XCUIScreenshot) -> Double {
        let luma = lumas(at: frame, in: shot)
        return luma.isEmpty ? 0 : luma.reduce(0, +) / Double(luma.count)
    }

    private func inkContrast(at frame: CGRect, in shot: XCUIScreenshot) -> Double {
        var luma = lumas(at: frame, in: shot)
        guard !luma.isEmpty else { return 0 }
        luma.sort()
        let strokes = max(1, luma.count / 200)
        let darkest = luma.prefix(strokes).reduce(0, +) / Double(strokes)
        let brightest = luma.suffix(strokes).reduce(0, +) / Double(strokes)
        let median = luma[luma.count / 2]
        return max(median - darkest, brightest - median)
    }

    /// The brightness of every pixel of a region of a screenshot, 0 to 1.
    private func lumas(at frame: CGRect, in shot: XCUIScreenshot) -> [Double] {
        guard !frame.isEmpty, let image = shot.image.cgImage else { return [] }
        let scale = CGFloat(image.width) / shot.image.size.width
        let rect = CGRect(x: frame.minX * scale, y: frame.minY * scale,
                          width: frame.width * scale, height: frame.height * scale).integral
        guard let crop = image.cropping(to: rect) else { return [] }
        let width = crop.width, height = crop.height
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                                      bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return [] }
        context.draw(crop, in: CGRect(x: 0, y: 0, width: width, height: height))
        var luma = [Double]()
        luma.reserveCapacity(width * height)
        for index in stride(from: 0, to: pixels.count, by: 4) {
            luma.append((0.2126 * Double(pixels[index]) + 0.7152 * Double(pixels[index + 1])
                + 0.0722 * Double(pixels[index + 2])) / 255)
        }
        return luma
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
            RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        } while Date() < deadline
        return condition()
    }
}
