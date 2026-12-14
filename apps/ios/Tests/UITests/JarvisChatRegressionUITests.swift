import CoreFoundation
import XCTest

/// Synthetic end-to-end Simulator tap and geometry regressions for iPhone Chat:
/// - #91: reply and proactive notification opens preserve unified history, Load earlier messages,
///   cross-page targeting, prepend anchoring, and missing-target recovery without relaunching Chat.
/// - #92: live tool/visual final replies, Now-bar height changes, manual scrolling, Jump to latest,
///   and short lists stay aligned above `chat.dock` with no false jump-to-bottom arrow.
final class JarvisChatRegressionUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
    }

    func testNotificationOpenPreservesLoadEarlierAndPagingContinuity() {
        // Cold launch from Home via reply notification pointing to rollover session 99 (message 120).
        launch([
            "--ui-test-navigation",
            "--ui-test-today",
            "--ui-test-chat-feedback",
            "--ui-test-chat-paged",
            "--ui-test-chat-reply-notification=99:120",
        ])

        let dock = app.descendants(matching: .any)["chat.dock"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear after cold reply notification")

        let latestPush = reply(id: "120")
        XCTAssertTrue(
            waitForReply(latestPush, containing: "Synthetic push reply 120 from the rollover session.", timeout: 10),
            "Cold reply notification did not display message 120"
        )
        assertClearsDock(latestPush, dock: dock, context: "cold reply notification on latest message")
        XCTAssertTrue(
            waitUntil(timeout: 3) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared when cold reply notification landed on the latest row"
        )

        // Scroll to the top of the first unified page: Load earlier messages must exist (no session isolation).
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(transcript.waitForExistence(timeout: 5))
        let loadOlder = scrollUpToFind(app.buttons["chat.loadOlder"], in: transcript, maxSwipes: 18, fast: true)
        XCTAssertTrue(loadOlder.exists, "Load earlier messages was missing after rollover-session reply notification")

        // Tapping Load earlier messages prepends page 2 without dragging back to the bottom.
        loadOlder.tap()
        XCTAssertTrue(
            waitUntil(timeout: 6) {
                let button = self.app.buttons["chat.loadOlder"]
                return !button.exists || !button.isHittable || button.frame.maxY < transcript.frame.minY
            },
            "Prepending earlier messages did not anchor above the newly loaded unified page"
        )
        let olderRow = scrollUpToFind(reply(id: "70"), in: transcript, maxSwipes: 8)
        XCTAssertTrue(
            waitForReply(olderRow, containing: "Synthetic paged history 70.", timeout: 4),
            "Prepending earlier messages did not load unified earlier history row 70"
        )
        XCTAssertTrue(
            waitUntil(timeout: 3) { self.jumpToLatestButton.exists },
            "Prepending earlier messages unexpectedly dragged Chat back to the bottom"
        )

        // Warm active Chat reply notification targeting a genuinely unloaded older message (10, in page 3: 1...20).
        let olderTarget = reply(id: "10")
        XCTAssertFalse(
            olderTarget.exists,
            "Older target 10 should still be unloaded before warm reply notification walks unified page 3"
        )
        postDarwinNotification("com.jarvis.uitests.open-reply-older")
        XCTAssertTrue(
            waitForReply(olderTarget, containing: "Synthetic older target 10 in earlier unified history.", timeout: 10),
            "Warm reply notification did not walk earlier unified history and jump to older target 10"
        )
        assertVisibleInTranscript(
            olderTarget,
            transcript: transcript,
            dock: dock,
            context: "warm reply notification targeting unloaded older message 10"
        )
        XCTAssertTrue(
            waitUntil(timeout: 4) { self.jumpToLatestButton.exists },
            "Jump to latest button did not appear after jumping to older message 10"
        )

        // Tapping Jump to latest returns cleanly to true bottom and clears the arrow.
        jumpToLatestButton.tap()
        XCTAssertTrue(
            waitForReply(latestPush, containing: "Synthetic push reply 120 from the rollover session.", timeout: 8),
            "Jump to latest did not return to message 120"
        )
        assertClearsDock(latestPush, dock: dock, context: "after Jump to latest from older notification target")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "Jump to latest button did not clear at true bottom"
        )

        // Warm active Chat proactive notification refreshes unified Chat in place without losing reachability.
        postDarwinNotification("com.jarvis.uitests.open-proactive")
        let proactiveFollowUp = replyContaining("Synthetic proactive follow-up")
        XCTAssertTrue(
            waitForReply(proactiveFollowUp, containing: "Synthetic proactive follow-up", timeout: 10),
            "Warm proactive notification did not refresh active Chat"
        )
        assertClearsDock(proactiveFollowUp, dock: dock, context: "warm proactive notification")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared after warm proactive notification"
        )

        // Warm active Chat missing reply target shows recovery notice while preserving transcript.
        postDarwinNotification("com.jarvis.uitests.open-reply-missing")
        let missingNotice = staticTextContaining(
            "Chat is open, but the exact reply is no longer available in this conversation."
        )
        XCTAssertTrue(missingNotice.waitForExistence(timeout: 8), "Missing reply target did not surface notice")
        XCTAssertTrue(
            proactiveFollowUp.exists && !proactiveFollowUp.frame.isEmpty,
            "Missing reply target cleared existing unified transcript"
        )
    }

    func testLiveVisualAndToolReplyClearsDockAndOverlayChanges() {
        launch([
            "--ui-test-navigation",
            "--ui-test-chat-feedback",
            "--ui-test-chat-follow",
            "--screenshot-screen=chat",
        ])

        let dock = app.descendants(matching: .any)["chat.dock"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")
        let initialBottom = reply(id: "40")
        XCTAssertTrue(
            waitForReply(initialBottom, containing: "Synthetic history 40.", timeout: 10),
            "Initial settled history row 40 did not appear"
        )
        assertClearsDock(initialBottom, dock: dock, context: "initial settled bottom")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared at initial settled bottom"
        )

        // Send a synthetic prompt while pinned at bottom.
        let input = app.textViews["chat.input"]
        focusChatInput(input)
        input.typeText("Show synthetic telemetry")
        let sendButton = app.buttons["chat.send"]
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Send button did not enable")
        sendButton.tap()

        // Grow live tools, then settle into a completed tool + chart block + multi-line final reply.
        postDarwinNotification("com.jarvis.uitests.acknowledge-chat-feedback")
        postDarwinNotification("com.jarvis.uitests.tools-chat-feedback")
        let liveTools = app.descendants(matching: .any)["chat.tools.live"]
        XCTAssertTrue(liveTools.waitForExistence(timeout: 8), "Live tools list did not appear")

        postDarwinNotification("com.jarvis.uitests.finish-chat-visual-reply")
        let finalReply = reply(id: "45")
        let chartTitle = staticTextContaining("Synthetic hourly telemetry")
        let finalTimestamp = app.descendants(matching: .any)["chat.timestamp.45"]
        XCTAssertTrue(
            waitForReply(finalReply, containing: "Final visual reply bottom marker.", timeout: 10),
            "Final visual reply text did not appear"
        )
        XCTAssertTrue(
            replyText(finalReply).contains("Final visual reply line 1."),
            "Final visual reply was missing its opening line"
        )
        XCTAssertTrue(chartTitle.waitForExistence(timeout: 6), "Final visual chart block did not appear")
        XCTAssertTrue(finalTimestamp.waitForExistence(timeout: 6), "Final reply timestamp did not appear")

        assertClearsDock(finalReply, dock: dock, context: "final visual reply text")
        assertClearsDock(finalTimestamp, dock: dock, context: "final visual reply bottom edge")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared after tool/visual reply settled at bottom"
        )

        // Dynamic Now bar appearing while pinned must keep the final reply completely above the taller dock.
        postDarwinNotification("com.jarvis.uitests.toggle-chat-now-bar")
        let nowBar = app.buttons["chat.now"]
        XCTAssertTrue(nowBar.waitForExistence(timeout: 8), "Now bar did not appear on overlay change")
        assertClearsDock(finalTimestamp, dock: dock, context: "after Now bar appeared while pinned")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared after Now bar grew while pinned"
        )

        // Manual scroll up pauses following; overlay change while reading older rows must NOT drag back.
        let transcript = app.scrollViews["chat.transcript"]
        for _ in 0..<4 {
            transcript.swipeDown()
            if jumpToLatestButton.exists { break }
        }
        XCTAssertTrue(jumpToLatestButton.waitForExistence(timeout: 5), "Jump to latest did not appear after manual scroll up")

        postDarwinNotification("com.jarvis.uitests.toggle-chat-now-bar")
        XCTAssertTrue(waitUntil(timeout: 6) { !nowBar.exists }, "Now bar did not collapse on second toggle")
        XCTAssertTrue(
            jumpToLatestButton.exists,
            "Overlay change while reading older messages unexpectedly dragged Chat back to the bottom"
        )

        // Tapping Jump to latest returns to true bottom above dock and clears the arrow reliably.
        jumpToLatestButton.tap()
        XCTAssertTrue(finalTimestamp.waitForExistence(timeout: 8))
        assertClearsDock(finalTimestamp, dock: dock, context: "after tapping Jump to latest")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "Jump to latest button stayed visible after returning to true bottom"
        )
    }

    func testShortListHasNoFalseJumpArrow() {
        launch([
            "--ui-test-navigation",
            "--ui-test-chat-feedback",
            "--ui-test-chat-short",
            "--screenshot-screen=chat",
        ])

        let dock = app.descendants(matching: .any)["chat.dock"]
        let bottomMarker = reply(id: "3")
        XCTAssertTrue(dock.waitForExistence(timeout: 10))
        XCTAssertTrue(
            waitForReply(bottomMarker, containing: "Short list settled bottom marker.", timeout: 10),
            "Short list bottom marker reply did not appear"
        )
        assertClearsDock(bottomMarker, dock: dock, context: "short list bottom marker")
        XCTAssertTrue(
            waitUntil(timeout: 3) { !self.jumpToLatestButton.exists },
            "Short list showed a false jump-to-bottom arrow"
        )
    }

    private var jumpToLatestButton: XCUIElement {
        app.buttons["chat.jumpToLatest"]
    }

    private func launch(_ arguments: [String]) {
        app.launchArguments = arguments
        app.launch()
    }

    private func staticTextContaining(_ substring: String) -> XCUIElement {
        app.staticTexts
            .matching(NSPredicate(format: "label CONTAINS %@", substring))
            .firstMatch
    }

    private func reply(id: String) -> XCUIElement {
        app.textViews["chat.reply.\(id)"]
    }

    private func replyContaining(_ substring: String) -> XCUIElement {
        // Selectable chat replies expose their text in UITextView.value with no label; scope to chat.reply.*
        // identifiers so chat.input and unrelated text views can never match.
        app.textViews
            .matching(NSPredicate(
                format: "identifier BEGINSWITH 'chat.reply.' AND value CONTAINS %@",
                substring
            ))
            .firstMatch
    }

    private func replyText(_ element: XCUIElement) -> String {
        (element.value as? String) ?? ""
    }

    private func hasKeyboardFocus(_ element: XCUIElement) -> Bool {
        guard element.exists else { return false }
        let selector = NSSelectorFromString("hasKeyboardFocus")
        if element.responds(to: selector),
           let focused = element.value(forKey: "hasKeyboardFocus") as? Bool {
            return focused
        }
        let plus = app.buttons["chat.plus"]
        let expanded = plus.exists && !plus.frame.isEmpty && !element.frame.isEmpty
            && plus.frame.minY >= element.frame.maxY - 2
        return app.keyboards.firstMatch.exists || expanded
    }

    private func focusChatInput(_ input: XCUIElement) {
        XCTAssertTrue(input.waitForExistence(timeout: 5), "Chat input did not appear")
        XCTAssertTrue(
            waitUntil(timeout: 5) { input.exists && input.isHittable && !input.frame.isEmpty },
            "Chat input was not hittable before typing"
        )
        for _ in 0..<2 {
            input.tap()
            if waitUntil(timeout: 4) { self.hasKeyboardFocus(input) } {
                return
            }
        }
        XCTFail("Chat input did not acquire keyboard focus after tapping (frame: \(input.frame))")
    }

    private func waitForReply(_ element: XCUIElement, containing expected: String, timeout: TimeInterval) -> Bool {
        waitUntil(timeout: timeout) {
            element.exists && !element.frame.isEmpty && self.replyText(element).contains(expected)
        }
    }

    private func assertVisibleInTranscript(
        _ element: XCUIElement,
        transcript: XCUIElement,
        dock: XCUIElement,
        context: String
    ) {
        let visible = waitUntil(timeout: 4) {
            element.exists && transcript.exists && dock.exists
                && !element.frame.isEmpty && !dock.frame.isEmpty
                && element.frame.maxY > transcript.frame.minY
                && element.frame.minY < dock.frame.minY
        }
        XCTAssertTrue(
            visible,
            "[\(context)] element frame \(element.frame) was not visible inside transcript \(transcript.frame) above dock \(dock.frame)"
        )
    }

    private func assertClearsDock(_ element: XCUIElement, dock: XCUIElement, context: String) {
        let settled = waitUntil(timeout: 4) {
            element.exists && dock.exists && !element.frame.isEmpty && !dock.frame.isEmpty
                && element.frame.maxY <= dock.frame.minY + 1.5
        }
        XCTAssertTrue(
            settled,
            "[\(context)] element bottom (\(element.frame.maxY)) clipped under chat.dock top (\(dock.frame.minY))"
        )
    }

    private func scrollUpToFind(
        _ target: XCUIElement,
        in scrollView: XCUIElement,
        maxSwipes: Int,
        fast: Bool = false
    ) -> XCUIElement {
        for _ in 0..<maxSwipes {
            if target.exists && !target.frame.isEmpty && target.isHittable { return target }
            if fast {
                scrollView.swipeDown(velocity: .fast)
            } else {
                scrollView.swipeDown()
            }
        }
        return target
    }

    private func postDarwinNotification(_ name: String) {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(rawValue: name as CFString),
            nil, nil, true
        )
    }

    private func waitUntil(timeout: TimeInterval, predicate: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if predicate() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        return predicate()
    }
}
