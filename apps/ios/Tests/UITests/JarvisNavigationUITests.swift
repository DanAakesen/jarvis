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
        openMore()
        holdInPlace()
        pinNotes()
    }

    /// Opens every page the navigation reaches (#2435: Usage, Proactive and Notes crashed on open): Home and Chat
    /// from the bar, each page in the More wheel, and Settings from its wheel row. After each one the app must still be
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
        tapElement("settings.row.deployments")
        _ = element("settings.back").waitForExistence(timeout: 5)
        picture("design-settings-back")
        // From a pushed Settings page, More and a wheel title still reach another page.
        openFromWheel("navigation.calendar", picture: nil)
        _ = element("calendar.days").waitForExistence(timeout: 10)
        if !element("calendar.days").exists { attachTree("settings-subpage-to-calendar") }
        picture("design-settings-subpage-to-calendar")
        // Settings opens on its own first page again (the pushed page is gone), and Role models opens from Models.
        tapIcon("more")
        _ = moreSheet.waitForExistence(timeout: 5)
        openSettings("design-again")
        picture("design-settings-again")
        tapElement("settings.group.models")
        tapElement("settings.row.roleModels")
        if !element("settings.back").waitForExistence(timeout: 5) { attachTree("role-models-not-open") }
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
        let valuesButton = element("voice.window.values")
        let closeButton = element("voice.window.close")
        let stateRow = element("voice.state")
        let currentCaption = element("voice.captions.current")
        let historyToggle = app.buttons["voice.captions.history"].firstMatch
        let endButton = element("voice.end")
        XCTAssertTrue(chart.waitForExistence(timeout: 5), "Hourly forecast chart missing")
        XCTAssertTrue(valuesButton.waitForExistence(timeout: 5), "Show values action missing")
        XCTAssertTrue(closeButton.waitForExistence(timeout: 5), "Close content action missing")
        XCTAssertTrue(stateRow.waitForExistence(timeout: 5), "Working state row missing")
        XCTAssertTrue(element("voice.panel.previous").waitForExistence(timeout: 5),
                      "Previous result note missing during genuine follow-up Working")
        XCTAssertTrue(currentCaption.waitForExistence(timeout: 5), "Current caption missing")
        XCTAssertTrue(historyToggle.waitForExistence(timeout: 5), "Receded earlier caption toggle missing")
        XCTAssertTrue(endButton.waitForExistence(timeout: 5), "Voice end control missing")
        _ = waitUntil(timeout: 5) {
            let gap = closeButton.frame.minY - chart.frame.maxY
            return gap >= -2 && gap <= 56
                && closeButton.frame.maxY <= stateRow.frame.minY + 4
                && stateRow.frame.maxY <= currentCaption.frame.minY + 4
                && endButton.frame.minY - currentCaption.frame.maxY < 220
        }
        let ccOnChartGap = closeButton.frame.minY - chart.frame.maxY
        XCTAssertGreaterThanOrEqual(ccOnChartGap, -2, "Chart must not overlap the action row (CC on)")
        XCTAssertLessThanOrEqual(ccOnChartGap, 56,
                                 "Compact chart must fit tightly above Show values / Close content without a dead gap (CC on, gap=\(ccOnChartGap))")
        XCTAssertLessThanOrEqual(abs(valuesButton.frame.midY - closeButton.frame.midY), 12,
                                 "Show values and Close content should share one row at standard text size")
        XCTAssertLessThanOrEqual(closeButton.frame.maxY, stateRow.frame.minY + 4,
                                 "Window action row must not overlap the Working state row")
        XCTAssertLessThanOrEqual(stateRow.frame.maxY, currentCaption.frame.minY + 4,
                                 "Working state row must not overlap captions")
        XCTAssertLessThanOrEqual(currentCaption.frame.maxY, endButton.frame.minY,
                                 "Short compact captions must stay above the Voice control row")
        XCTAssertLessThan(endButton.frame.minY - currentCaption.frame.maxY, 220,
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
        _ = waitUntil(timeout: 4) {
            streamingCaption.frame.height > compactScroll.frame.height
                && streamingCaption.frame.minY < compactScroll.frame.minY
                && streamingCaption.frame.maxY <= compactScroll.frame.maxY + 8
                && compactScroll.frame.maxY <= endButton.frame.minY + 4
        }
        XCTAssertGreaterThan(streamingCaption.frame.height, compactScroll.frame.height,
                             "Long single-entry live caption should overflow the compact caption viewport")
        XCTAssertLessThan(streamingCaption.frame.minY, compactScroll.frame.minY,
                          "Compact live caption should scroll upward as the single entry grows")
        XCTAssertLessThanOrEqual(streamingCaption.frame.maxY, compactScroll.frame.maxY + 8,
                                 "Newest streamed caption line must remain visible at the bottom of the compact viewport")
        XCTAssertLessThanOrEqual(compactScroll.frame.maxY, endButton.frame.minY + 4,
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
        let ccOffClose = element("voice.window.close")
        let ccOffState = element("voice.state")
        XCTAssertTrue(ccOffChart.waitForExistence(timeout: 5), "Hourly forecast chart missing with CC off")
        XCTAssertTrue(ccOffClose.waitForExistence(timeout: 5), "Close content action missing with CC off")
        XCTAssertTrue(ccOffState.waitForExistence(timeout: 5), "Working state row missing with CC off")
        XCTAssertFalse(element("voice.captions.current").exists, "Captions should stay hidden when CC is off")
        XCTAssertFalse(element("voice.panel.previous").exists,
                       "Fresh chart with CC off must not be labelled Previous result")
        _ = waitUntil(timeout: 5) {
            let gap = ccOffClose.frame.minY - ccOffChart.frame.maxY
            return gap >= -2 && gap <= 56 && ccOffState.frame.maxY <= ccOffChart.frame.minY + 4
        }
        let ccOffChartGap = ccOffClose.frame.minY - ccOffChart.frame.maxY
        XCTAssertGreaterThanOrEqual(ccOffChartGap, -2, "Chart must not overlap the action row (CC off)")
        XCTAssertLessThanOrEqual(ccOffChartGap, 56,
                                 "Compact chart must fit tightly above actions with CC off (gap=\(ccOffChartGap))")
        XCTAssertLessThanOrEqual(ccOffState.frame.maxY, ccOffChart.frame.minY + 4,
                                 "Working state row must not overlap the chart when CC is off")
        picture("design-voice-weather-cc-off")
    }

    /// Verifies reserved Working row, window actions, and receded captions at Accessibility Large Dynamic Type.
    func testVoiceWeatherWindowAccessibilityLargeText() {
        app.terminate()
        app.launchArguments = Self.voiceWeatherBaseArguments + [
            "--screenshot-voice-followup",
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityL",
        ]
        app.launch()
        XCTAssertTrue(element("voice.panel").waitForExistence(timeout: 30), "Voice weather window missing at AccessibilityL")
        let largeValues = element("voice.window.values")
        let largeClose = element("voice.window.close")
        let largeState = element("voice.state")
        let largeCaption = element("voice.captions.current")
        let largeEnd = element("voice.end")
        XCTAssertTrue(largeValues.waitForExistence(timeout: 5), "Show values missing at AccessibilityL")
        XCTAssertTrue(largeClose.waitForExistence(timeout: 5), "Close content missing at AccessibilityL")
        XCTAssertTrue(largeState.waitForExistence(timeout: 5), "Working state row missing at AccessibilityL")
        XCTAssertTrue(largeCaption.waitForExistence(timeout: 5), "Current caption missing at AccessibilityL")
        XCTAssertTrue(largeEnd.waitForExistence(timeout: 5), "End control missing at AccessibilityL")
        _ = waitUntil(timeout: 5) {
            largeState.frame.height >= 34
                && largeClose.frame.maxY <= largeState.frame.minY + 4
                && largeState.frame.maxY <= largeCaption.frame.minY + 4
                && largeState.frame.maxY <= largeEnd.frame.minY
        }
        XCTAssertGreaterThanOrEqual(largeState.frame.height, 34,
                                    "Working row must have unclipped room at AccessibilityL")
        XCTAssertLessThanOrEqual(largeClose.frame.maxY, largeState.frame.minY + 4,
                                 "Window actions must not overlap Working at AccessibilityL")
        XCTAssertLessThanOrEqual(largeState.frame.maxY, largeCaption.frame.minY + 4,
                                 "Working must not overlap captions at AccessibilityL")
        XCTAssertLessThanOrEqual(largeState.frame.maxY, largeEnd.frame.minY,
                                 "Working must stay cleanly above controls at AccessibilityL")
        picture("design-voice-weather-large")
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
        for mode in ["agenda", "days", "month"] {
            let tab = element("calendar.mode.\(mode)").frame
            XCTAssertTrue(tabs.frame.insetBy(dx: -1, dy: -1).contains(tab),
                          "The \(mode) tab is cut: \(tab) in \(tabs.frame)")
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
        XCTAssertEqual(middle.frame.midY, bounds.midY, accuracy: 4,
                       "More did not open on its middle title at the centre of the screen: \(middle.frame) in \(bounds)")
        XCTAssertTrue(element("navigation.calendar").label.hasSuffix("current page"), "The current page is not marked")
        // The accent light stays inside its own row (#2455): where the row above begins, the strip behind the title
        // is as dark as the same strip far from the light.
        let shot = XCUIScreen.main.screenshot()
        let edge = middle.frame.midY - 32 // half the wheel's 64 pt row pitch
        let lit = meanLuma(at: CGRect(x: middle.frame.minX + 10, y: edge - 2, width: 160, height: 4), in: shot)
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

    /// Real-tap regression for Notes Back placement and open-note editor toolbar legibility (#2498, #2530):
    /// 1. Nested Notes folders show one shared floating Back button on the left just above the Notes bar (no back at
    ///    root, no duplicate chevron in the bar) and step up one folder per tap.
    /// 2. Pushed open note (`JarvisNotePageView`) floats Back on the left just above its Pin/More bar and returns to
    ///    the same nested folder.
    /// 3. Modal open-note editor (`JarvisNoteEditorSheet`, from a pinned Home note) floats Back on the left above
    ///    Linked notes and the frosted formatting toolbar, never overlaps the tools, dismisses cleanly when untouched,
    ///    and asks before discarding an unsaved edit without silently saving or losing the draft.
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
        XCTAssertTrue(screen(.notes).waitForExistence(timeout: 15), "Notes did not open from More")
        XCTAssertTrue(element("notes.scroll").waitForExistence(timeout: 15), "Notes list did not load")
        XCTAssertFalse(element("notes.folder.up").exists, "Folder Back must not appear at the vault root")
        XCTAssertTrue(element("notes.tags").waitForExistence(timeout: 5), "Tags button must appear at the vault root")
        XCTAssertTrue(element("notes.plus").waitForExistence(timeout: 5), "Floating + must appear on Notes")

        tapElement("notes.folder.Work")
        XCTAssertTrue(element("notes.folder.Work/Projects").waitForExistence(timeout: 10), "Work folder did not open")
        tapElement("notes.folder.Work/Projects")
        XCTAssertTrue(element("notes.note.Work/Projects/release.md").waitForExistence(timeout: 10),
                      "Nested Work/Projects folder did not open")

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

        // 2. Pushed open note (`JarvisNotePageView`): floating Back on the left above Pin/More, returns to folder.
        tapElement("notes.note.Work/Projects/release.md")
        let noteBack = element("note.back")
        let notePin = element("note.pin")
        XCTAssertTrue(noteBack.waitForExistence(timeout: 10), "Floating Back missing on opened note")
        XCTAssertTrue(notePin.waitForExistence(timeout: 10), "Pin action missing in open-note bottom bar")
        XCTAssertTrue(element("note.more").exists, "More menu missing in open-note bottom bar")
        XCTAssertLessThan(noteBack.frame.midX, bounds.midX, "Open-note Back must sit on the left: \(noteBack.frame)")
        XCTAssertLessThanOrEqual(noteBack.frame.maxY, notePin.frame.minY + 1,
                                 "Open-note Back must float above its bottom bar: \(noteBack.frame) vs \(notePin.frame)")
        XCTAssertFalse(noteBack.frame.intersects(notePin.frame), "Open-note Back must not overlap Pin")
        picture("notes-open-note-back")

        tapElement("note.back")
        XCTAssertTrue(element("notes.note.Work/Projects/release.md").waitForExistence(timeout: 10),
                      "Open-note Back must return to the nested folder the note was opened from")

        // Step up one folder at a time: Work/Projects -> Work -> root (Back disappears).
        tapElement("notes.folder.up")
        XCTAssertTrue(element("notes.folder.Work/Projects").waitForExistence(timeout: 5),
                      "Folder Back must move up one level to Work")
        XCTAssertTrue(element("notes.folder.up").exists, "Folder Back must stay visible in Work")
        tapElement("notes.folder.up")
        XCTAssertTrue(waitUntil(timeout: 5) { !self.element("notes.folder.up").exists },
                      "Folder Back must disappear once back at the vault root")
        XCTAssertTrue(element("notes.tags").waitForExistence(timeout: 5), "Tags button must return at the vault root")

        // 3. Return to Home and open a pinned note into JarvisNoteEditorSheet.
        tapIcon("today")
        XCTAssertTrue(screen(.today).waitForExistence(timeout: 10), "Home did not reopen from Notes")
        let homeScroll = element("today.list")
        XCTAssertTrue(homeScroll.waitForExistence(timeout: 10), "Home scroll container did not appear")
        let pinnedIdentifier = "today.pin.Work/Planning agenda.md"
        let pinnedTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(pinnedTile.waitForExistence(timeout: 10), "Synthetic pinned note tile did not appear on Home")
        XCTAssertTrue(pinnedTile.isHittable, "Synthetic pinned note tile must be hittable on Home")
        XCTAssertTrue(pinnedTile.label.localizedCaseInsensitiveContains("Planning agenda"),
                      "Synthetic pinned note tile must be populated with its note title: \(pinnedTile.label)")
        pinnedTile.tap()

        let editorBack = element("editor.back")
        let editorToolbar = element("editor.toolbar")
        let linkedNotes = element("editor.linkedNotes")
        let editorBody = app.textViews.matching(identifier: "editor.body").firstMatch
        XCTAssertTrue(editorBack.waitForExistence(timeout: 10), "Floating Back missing in open-note editor")
        XCTAssertTrue(editorToolbar.waitForExistence(timeout: 10), "Formatting toolbar missing in open-note editor")
        XCTAssertTrue(linkedNotes.waitForExistence(timeout: 10), "Linked notes missing in open-note editor")
        XCTAssertTrue(editorBody.waitForExistence(timeout: 10), "Note body editor missing in open-note editor")
        XCTAssertTrue(element("sheet.confirm").exists, "Save checkmark must remain intact in open-note editor")
        XCTAssertTrue(element("sheet.cancel").exists, "Close button must remain intact in open-note editor")

        let baselineBodies = editorBodyTexts()
        XCTAssertFalse(baselineBodies.isEmpty, "Note body editor must expose baseline text")
        XCTAssertTrue(baselineBodies.joined(separator: "\n").contains("For Monday 13:00"),
                      "Opened pinned note must show its synthetic body text")

        XCTAssertLessThan(editorBack.frame.midX, bounds.midX, "Editor Back must float on the left: \(editorBack.frame)")
        XCTAssertLessThanOrEqual(editorBack.frame.maxY, linkedNotes.frame.minY + 1,
                                 "Editor Back must sit above Linked notes: \(editorBack.frame) vs \(linkedNotes.frame)")
        XCTAssertLessThanOrEqual(linkedNotes.frame.maxY, editorToolbar.frame.minY + 1,
                                 "Linked notes must sit above formatting toolbar: \(linkedNotes.frame) vs \(editorToolbar.frame)")
        XCTAssertFalse(editorBack.frame.intersects(editorToolbar.frame), "Editor Back must not overlap formatting toolbar")
        XCTAssertFalse(linkedNotes.frame.intersects(editorToolbar.frame), "Linked notes must not overlap formatting toolbar")
        for tool in ["editor.heading", "editor.bold", "editor.italic", "editor.checklist", "editor.link", "editor.format"] {
            let button = element(tool)
            XCTAssertTrue(button.exists, "Editor tool \(tool) is missing")
            XCTAssertTrue(editorToolbar.frame.insetBy(dx: -2, dy: -2).contains(button.frame),
                          "Editor tool \(tool) overflows toolbar: \(button.frame) in \(editorToolbar.frame)")
        }
        picture("notes-editor-sheet-toolbar")

        // Untouched Back dismisses cleanly back to Home without prompting.
        tapElement("editor.back")
        XCTAssertTrue(waitUntil(timeout: 5) { !editorToolbar.exists && self.screen(.today).exists },
                      "Clean Back in open-note editor must return to Home")

        // Dirty edit: Keep editing preserves the draft, Discard returns without persisting.
        let reopenPinnedTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(reopenPinnedTile.isHittable, "Pinned note tile must remain hittable before dirty edit")
        reopenPinnedTile.tap()
        XCTAssertTrue(editorToolbar.waitForExistence(timeout: 10), "Open-note editor did not reopen")
        XCTAssertTrue(editorBody.waitForExistence(timeout: 5), "Note body missing on reopen")
        tapElement("editor.heading")
        XCTAssertTrue(waitUntil(timeout: 5) { self.editorBodyTexts() != baselineBodies },
                      "Tapping Heading must update the open-note body text")
        let dirtyBodies = editorBodyTexts()
        XCTAssertTrue(dirtyBodies.last?.hasSuffix("## ") == true,
                      "Heading tap must insert the markdown heading prefix: \(dirtyBodies)")
        XCTAssertTrue(editorBack.waitForExistence(timeout: 5), "Editor Back must remain reachable after formatting")
        tapElement("editor.back")
        let keepEditing = app.buttons["Keep editing"]
        let discard = app.buttons["Discard"]
        XCTAssertTrue(keepEditing.waitForExistence(timeout: 5), "Dirty Back must offer Keep editing")
        XCTAssertTrue(discard.exists, "Dirty Back must offer Discard")
        keepEditing.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !keepEditing.exists }, "Discard sheet did not close on Keep editing")
        XCTAssertTrue(editorToolbar.exists, "Keep editing must leave the open-note editor open with the draft")
        XCTAssertEqual(editorBodyTexts(), dirtyBodies, "Keep editing must preserve the unsaved body text")

        tapElement("editor.back")
        XCTAssertTrue(discard.waitForExistence(timeout: 5), "Second dirty Back must still confirm discard")
        discard.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !editorToolbar.exists && self.screen(.today).exists },
                      "Confirming Discard must return to Home")

        // Reopening confirms Discard did not persist the edit and Back is clean again.
        let verifyTile = revealPinnedTile(pinnedIdentifier, in: homeScroll, bounds: bounds)
        XCTAssertTrue(verifyTile.isHittable, "Pinned note tile must remain hittable after Discard")
        verifyTile.tap()
        XCTAssertTrue(editorToolbar.waitForExistence(timeout: 10), "Open-note editor did not reopen after Discard")
        XCTAssertTrue(editorBody.waitForExistence(timeout: 5), "Note body missing after Discard")
        XCTAssertEqual(editorBodyTexts(), baselineBodies, "Discarded edit must not persist when reopening the note")
        tapElement("editor.back")
        XCTAssertTrue(waitUntil(timeout: 5) { !editorToolbar.exists && self.screen(.today).exists },
                      "Reopened note after Discard must dismiss cleanly on Back")
        XCTAssertFalse(discard.exists, "Clean Back after Discard must not show a discard confirmation")
    }

    private func editorBodyTexts() -> [String] {
        let bodies = app.textViews.matching(identifier: "editor.body")
        return (0..<bodies.count).map { (bodies.element(boundBy: $0).value as? String) ?? "" }
    }

    private func revealPinnedTile(_ identifier: String, in scroll: XCUIElement, bounds: CGRect) -> XCUIElement {
        // Resolve the actual Button action target so the test proves the tappable tile itself exposes its note title.
        let tile = app.buttons.matching(identifier: identifier).firstMatch
        _ = tile.waitForExistence(timeout: 5)
        for _ in 0..<6 {
            if tile.exists && tile.isHittable && tile.frame.maxY <= bounds.maxY - 120 { break }
            scroll.swipeUp(velocity: .default)
            _ = waitUntil(timeout: 0.4) { tile.exists && tile.isHittable && tile.frame.maxY <= bounds.maxY - 120 }
        }
        return tile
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
