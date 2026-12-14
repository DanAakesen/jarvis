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

        let latestPush = textContaining("Synthetic push reply 120 from the rollover session.")
        XCTAssertTrue(latestPush.waitForExistence(timeout: 10), "Cold reply notification did not display message 120")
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
        let olderRow = scrollUpToFind(
            textContaining("Synthetic paged history 70."),
            in: transcript,
            maxSwipes: 8
        )
        XCTAssertTrue(olderRow.exists, "Prepending earlier messages did not load unified earlier history")
        XCTAssertTrue(
            waitUntil(timeout: 3) { self.jumpToLatestButton.exists },
            "Prepending earlier messages unexpectedly dragged Chat back to the bottom"
        )

        // Warm active Chat reply notification targeting an older message (30) across unified pages.
        postDarwinNotification("com.jarvis.uitests.open-reply-older")
        let olderTarget = textContaining("Synthetic older target 30 in earlier unified history.")
        XCTAssertTrue(olderTarget.waitForExistence(timeout: 10), "Warm reply notification did not jump to older target 30")
        XCTAssertTrue(
            waitUntil(timeout: 4) { self.jumpToLatestButton.exists },
            "Jump to latest button did not appear after jumping to older message 30"
        )

        // Tapping Jump to latest returns cleanly to true bottom and clears the arrow.
        jumpToLatestButton.tap()
        XCTAssertTrue(latestPush.waitForExistence(timeout: 8), "Jump to latest did not return to message 120")
        assertClearsDock(latestPush, dock: dock, context: "after Jump to latest from older notification target")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "Jump to latest button did not clear at true bottom"
        )

        // Warm active Chat proactive notification refreshes unified Chat in place without losing reachability.
        postDarwinNotification("com.jarvis.uitests.open-proactive")
        let proactiveFollowUp = textContaining("Synthetic proactive follow-up")
        XCTAssertTrue(proactiveFollowUp.waitForExistence(timeout: 10), "Warm proactive notification did not refresh active Chat")
        assertClearsDock(proactiveFollowUp, dock: dock, context: "warm proactive notification")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared after warm proactive notification"
        )

        // Warm active Chat missing reply target shows recovery notice while preserving transcript.
        postDarwinNotification("com.jarvis.uitests.open-reply-missing")
        let missingNotice = textContaining("Chat is open, but the exact reply is no longer available in this conversation.")
        XCTAssertTrue(missingNotice.waitForExistence(timeout: 8), "Missing reply target did not surface notice")
        XCTAssertTrue(proactiveFollowUp.exists, "Missing reply target cleared existing unified transcript")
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
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "False jump-to-bottom arrow appeared at initial settled bottom"
        )

        // Send a synthetic prompt while pinned at bottom.
        let input = app.descendants(matching: .any)["chat.input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5), "Chat input did not appear")
        input.tap()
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
        let finalReply = textContaining("Final visual reply bottom marker.")
        let chartTitle = textContaining("Synthetic hourly telemetry")
        let finalTimestamp = app.descendants(matching: .any)["chat.timestamp.45"]
        XCTAssertTrue(finalReply.waitForExistence(timeout: 10), "Final visual reply text did not appear")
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
        let bottomMarker = textContaining("Short list settled bottom marker.")
        XCTAssertTrue(dock.waitForExistence(timeout: 10))
        XCTAssertTrue(bottomMarker.waitForExistence(timeout: 10))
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

    private func textContaining(_ substring: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(
                format: "(elementType == %lu OR elementType == %lu) AND label CONTAINS %@",
                XCUIElement.ElementType.staticText.rawValue,
                XCUIElement.ElementType.textView.rawValue,
                substring
            ))
            .firstMatch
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
            if target.exists && target.isHittable { return target }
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
