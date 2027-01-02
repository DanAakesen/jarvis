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

        let dock = app.otherElements["chat.dock"]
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

        // Scroll to the top of the first unified page: Load earlier messages must exist (no session isolation)
        // and sit completely below the visible sticky Chat header so it is clearly readable and tappable.
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(transcript.waitForExistence(timeout: 5))
        let coldHeaderBottom = visibleHeaderBottom()
        let loadOlder = scrollUpToFind(
            app.buttons["chat.loadOlder"],
            in: transcript,
            belowHeaderBottom: coldHeaderBottom,
            maxSwipes: 18,
            fast: true
        )
        XCTAssertTrue(loadOlder.exists, "Load earlier messages was missing after rollover-session reply notification")
        assertClearsHeaderAndDock(
            loadOlder,
            headerBottom: coldHeaderBottom,
            dock: dock,
            context: "cold reply notification at top of first unified page"
        )
        let page1AnchorRow = userMessageContaining("Synthetic paged history 71.")
        XCTAssertTrue(
            page1AnchorRow.waitForExistence(timeout: 4),
            "Top row 71 of the first unified page should be visible before tapping Load earlier messages"
        )
        assertVisibleInTranscript(
            page1AnchorRow,
            belowHeaderBottom: coldHeaderBottom,
            dock: dock,
            context: "top row 71 before tapping Load earlier messages"
        )

        // Tapping the actual Load earlier messages button prepends page 2, retains reading position at row 71,
        // and does not drag back to the bottom.
        loadOlder.tap()
        XCTAssertTrue(
            waitUntil(timeout: 6) {
                let button = self.app.buttons["chat.loadOlder"]
                return !button.exists || !button.isHittable || button.frame.maxY <= coldHeaderBottom
            },
            "Tapping Load earlier messages did not load an earlier page and move the button above the visible header"
        )
        assertVisibleInTranscript(
            page1AnchorRow,
            belowHeaderBottom: coldHeaderBottom,
            dock: dock,
            context: "reading position anchor row 71 after tapping Load earlier messages"
        )
        XCTAssertTrue(
            waitUntil(timeout: 3) { self.jumpToLatestButton.exists },
            "Prepending earlier messages unexpectedly dragged Chat back to the bottom"
        )
        let olderRow = scrollUpToFind(
            reply(id: "70"),
            in: transcript,
            belowHeaderBottom: coldHeaderBottom,
            maxSwipes: 8
        )
        XCTAssertTrue(
            waitForReply(olderRow, containing: "Synthetic paged history 70.", timeout: 4),
            "Prepending earlier messages did not load unified earlier history row 70"
        )
        assertVisibleInTranscript(
            olderRow,
            belowHeaderBottom: coldHeaderBottom,
            dock: dock,
            context: "newly loaded earlier row 70"
        )

        // Tapping Jump to latest from the prepended page returns cleanly to newest row 120 and clears the arrow.
        jumpToLatestButton.tap()
        XCTAssertTrue(
            waitForReply(latestPush, containing: "Synthetic push reply 120 from the rollover session.", timeout: 8),
            "Jump to latest did not return to message 120 after prepending earlier messages"
        )
        assertClearsDock(latestPush, dock: dock, context: "after Jump to latest from prepended earlier page")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "Jump to latest button did not clear at true bottom"
        )

        // Warm active Chat proactive notification refreshes unified Chat in place without losing reachability
        // or the earlier page cursor (page 3: 1...20 remains unloaded).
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
        let warmHeaderBottom = visibleHeaderBottom()
        assertVisibleInTranscript(
            olderTarget,
            belowHeaderBottom: warmHeaderBottom,
            dock: dock,
            context: "warm reply notification targeting unloaded older message 10"
        )
        XCTAssertTrue(
            waitUntil(timeout: 4) { self.jumpToLatestButton.exists },
            "Jump to latest button did not appear after jumping to older message 10"
        )

        // Verify top-of-transcript header clearance still holds after warm notification opens too.
        let earliestRow = scrollUpToFind(
            userMessageContaining("Synthetic paged history 1."),
            in: transcript,
            belowHeaderBottom: warmHeaderBottom,
            maxSwipes: 6
        )
        XCTAssertTrue(earliestRow.exists, "Earliest unified history row 1 was unreachable after warm reply open")
        assertClearsHeaderAndDock(
            earliestRow,
            headerBottom: warmHeaderBottom,
            dock: dock,
            context: "warm reply notification scrolled to top of unified history"
        )

        // Tapping Jump to latest returns cleanly to the newest message (proactive follow-up) and clears the arrow.
        jumpToLatestButton.tap()
        XCTAssertTrue(
            waitForReply(proactiveFollowUp, containing: "Synthetic proactive follow-up", timeout: 8),
            "Jump to latest did not return to the newest proactive follow-up message"
        )
        assertClearsDock(proactiveFollowUp, dock: dock, context: "after Jump to latest from warm older target")
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "Jump to latest button did not clear at true bottom"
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

        let dock = app.otherElements["chat.dock"]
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
        let finalTimestamp = app.staticTexts["chat.timestamp.45"]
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

        // The keyboard takes the Now bar's room. With nothing to act on there is no bar, and + still opens Activity.
        let hideKeyboard = app.buttons["chat.keyboard.hide"]
        if hideKeyboard.exists { hideKeyboard.tap() }
        XCTAssertFalse(app.buttons["chat.now"].exists, "Now bar showed with nothing to act on")
        app.buttons["chat.plus"].tap()
        let activityEntry = app.buttons["chat.plus.activity"]
        XCTAssertTrue(activityEntry.waitForExistence(timeout: 5), "Activity was missing from the + menu")
        activityEntry.tap()
        let activityDone = app.buttons["chat.notifications.done"]
        XCTAssertTrue(activityDone.waitForExistence(timeout: 5), "Activity did not open from the + menu")
        activityDone.tap()
        XCTAssertTrue(waitUntil(timeout: 5) { !activityDone.exists }, "Activity did not close")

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

        let dock = app.otherElements["chat.dock"]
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

    func testBackgroundToolCallContinuesOffscreenAndRecoversMidToolAndAfterCompletion() {
        launch([
            "--ui-test-navigation",
            "--ui-test-today",
            "--ui-test-chat-feedback",
            "--ui-test-chat-background-tool",
            "--screenshot-screen=chat",
        ])

        let dock = app.otherElements["chat.dock"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")

        let input = app.textViews["chat.input"]
        focusChatInput(input)
        input.typeText("Run synthetic background tool")
        let sendButton = app.buttons["chat.send"]
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Send button did not enable")
        sendButton.tap()

        let stopButton = app.buttons["chat.stop"]
        let liveTools = app.descendants(matching: .any)["chat.tools.live"]
        XCTAssertTrue(stopButton.waitForExistence(timeout: 8), "Stop button did not appear for running tool call")
        XCTAssertTrue(liveTools.waitForExistence(timeout: 8), "Initial live tool activity did not appear")

        // Background #1: press Home, advance the delayed tool offscreen while NO reply exists in history yet, then return.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 6) { self.app.state != .runningForeground },
            "App did not enter background after pressing Home"
        )
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-advance")
        app.activate()
        XCTAssertTrue(
            waitUntil(timeout: 8) { self.app.state == .runningForeground },
            "App did not return to foreground after activate()"
        )

        // Mid-tool return MUST reattach to the live SSE stream (history still has no reply 45).
        XCTAssertTrue(stopButton.waitForExistence(timeout: 8), "Stop button did not return on mid-tool reattach")
        let step2Commentary = reply(id: "update-1")
        XCTAssertTrue(
            waitForReply(step2Commentary, containing: "Offscreen tool step 2 running while away.", timeout: 8),
            "Reattached mid-tool stream did not replay offscreen step 2 progress"
        )
        XCTAssertFalse(reply(id: "45").exists, "Final reply should not exist before offscreen completion")

        // Background #2 (repeated switch): finish the tool offscreen, then return and verify single submission + persisted tools.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 6) { self.app.state != .runningForeground },
            "App did not enter background on second Home press"
        )
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-complete")
        app.activate()
        XCTAssertTrue(
            waitUntil(timeout: 8) { self.app.state == .runningForeground },
            "App did not return to foreground after second activate()"
        )

        let finalReply = reply(id: "45")
        XCTAssertTrue(
            waitForReply(finalReply, containing: "Background synthetic tool complete (submissions: 1).", timeout: 10),
            "Completed offscreen tool reply did not appear or resent more than once"
        )
        XCTAssertTrue(
            waitUntil(timeout: 5) { !stopButton.exists },
            "Stop button stayed visible after completed offscreen tool reply settled"
        )
        let persistedTools = app.buttons["chat.tools.45"]
        XCTAssertTrue(
            persistedTools.waitForExistence(timeout: 6),
            "Completed tool rows were not attached to saved reply 45 after background completion"
        )
        XCTAssertFalse(
            app.buttons["chat.tools.42"].exists,
            "Completed tools should move from user request 42 to assistant reply 45"
        )
        persistedTools.tap()
        let firstCompletedTool = app.descendants(matching: .any)["chat.45.tool.00000000-0000-4000-8000-000000000001"]
        let secondCompletedTool = app.descendants(matching: .any)["chat.45.tool.00000000-0000-4000-8000-000000000002"]
        XCTAssertTrue(
            firstCompletedTool.waitForExistence(timeout: 6),
            "First completed offscreen tool row did not appear under reply 45"
        )
        XCTAssertTrue(
            secondCompletedTool.waitForExistence(timeout: 6),
            "Second completed offscreen tool row did not appear under reply 45"
        )
        assertClearsDock(finalReply, dock: dock, context: "completed offscreen background tool reply")
        assertJumpArrowStaysHidden(context: "completed offscreen background tool reply")
    }

    func testToolCallSurvivesTabSwitchAndBackgroundingAndRespectsExplicitStop() {
        launch([
            "--ui-test-navigation",
            "--ui-test-today",
            "--ui-test-chat-feedback",
            "--ui-test-chat-background-tool",
            "--screenshot-screen=chat",
        ])

        let dock = app.otherElements["chat.dock"]
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), "Chat transcript did not appear")

        let input = app.textViews["chat.input"]
        focusChatInput(input)
        input.typeText("Check offscreen across tabs")
        let sendButton = app.buttons["chat.send"]
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Send button did not enable")
        sendButton.tap()

        let stopButton = app.buttons["chat.stop"]
        XCTAssertTrue(stopButton.waitForExistence(timeout: 8), "Stop button did not appear after sending")

        // Dismiss the composer keyboard so the bottom navigation bar is unobscured on Simulator.
        if hasKeyboardFocus(input) {
            dismissKeyboardByInteractiveScroll(input: input, transcript: transcript, requireJumpArrow: false)
            _ = waitUntil(timeout: 4) { !self.hasKeyboardFocus(input) }
        }

        // Leave Chat for Today (unmounting JarvisChatScreen), then background the app while away from Chat.
        let todayTab = app.buttons["navigation.today"]
        XCTAssertTrue(todayTab.waitForExistence(timeout: 6), "Today tab did not appear")
        todayTab.tap()
        XCTAssertTrue(
            waitUntil(timeout: 6) { !dock.exists },
            "Chat did not unmount after navigating to Today"
        )

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 6) { self.app.state != .runningForeground },
            "App did not enter background while on Today tab"
        )
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-advance")
        app.activate()
        XCTAssertTrue(
            waitUntil(timeout: 8) { self.app.state == .runningForeground },
            "App did not return to foreground on Today tab"
        )

        // Return to Chat: shared recovery must reattach mid-tool and keep explicit owner Stop working.
        let chatTab = app.buttons["navigation.chat"]
        XCTAssertTrue(chatTab.waitForExistence(timeout: 6), "Chat tab did not appear")
        chatTab.tap()
        XCTAssertTrue(dock.waitForExistence(timeout: 8), "Chat dock did not return")
        XCTAssertTrue(stopButton.waitForExistence(timeout: 8), "Stop button did not return after tab switch + background")
        let step2Commentary = reply(id: "update-1")
        XCTAssertTrue(
            waitForReply(step2Commentary, containing: "Offscreen tool step 2 running while away.", timeout: 8),
            "Chat did not reattach to offscreen tool after returning from Today + background"
        )

        // Explicit owner Stop must still cancel the reattached server turn.
        stopButton.tap()
        let stoppedNotice = staticTextContaining("Reply stopped.")
        XCTAssertTrue(stoppedNotice.waitForExistence(timeout: 8), "Explicit Stop did not cancel the reattached turn")
        XCTAssertTrue(
            waitUntil(timeout: 5) { !stopButton.exists },
            "Stop button stayed visible after explicit owner Stop"
        )
    }

    func testImmediateBackgroundBeforeDelayedAckCompletesOffscreenOnce() {
        launch([
            "--ui-test-navigation",
            "--ui-test-chat-feedback",
            "--ui-test-chat-background-tool",
            "--ui-test-chat-delayed-ack",
            "--screenshot-screen=chat",
        ])

        let dock = app.otherElements["chat.dock"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")

        let input = app.textViews["chat.input"]
        focusChatInput(input)
        input.typeText("Background before ack check")
        let sendButton = app.buttons["chat.send"]
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Send button did not enable")
        sendButton.tap()

        let turnStatus = app.buttons["chat.turn.status"]
        XCTAssertTrue(turnStatus.waitForExistence(timeout: 6), "Pre-ack turn status did not appear")

        // Immediately background the app BEFORE the server delivers `event: user`.
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(
            waitUntil(timeout: 6) { self.app.state != .runningForeground },
            "App did not enter background before delayed ack"
        )
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-ack-and-complete")
        XCTAssertNotEqual(
            self.app.state,
            .runningForeground,
            "Delayed ack detach and offscreen completion did not finish while app remained offscreen"
        )
        app.activate()
        XCTAssertTrue(
            waitUntil(timeout: 8) { self.app.state == .runningForeground },
            "App did not return to foreground after delayed ack and offscreen completion"
        )

        let finalReply = reply(id: "45")
        XCTAssertTrue(
            waitForReply(finalReply, containing: "Background synthetic tool complete (submissions: 1).", timeout: 10),
            "Delayed-ack offscreen reply did not appear or submitted more than once"
        )
        let persistedTools = app.buttons["chat.tools.45"]
        XCTAssertTrue(
            persistedTools.waitForExistence(timeout: 6),
            "Completed tool rows were not attached to saved reply 45 after pre-ack backgrounding"
        )
        persistedTools.tap()
        XCTAssertTrue(
            app.descendants(matching: .any)["chat.45.tool.00000000-0000-4000-8000-000000000001"].waitForExistence(timeout: 6),
            "First completed tool did not appear under reply 45"
        )
        XCTAssertTrue(
            app.descendants(matching: .any)["chat.45.tool.00000000-0000-4000-8000-000000000002"].waitForExistence(timeout: 6),
            "Second completed tool did not appear under reply 45"
        )
        assertClearsDock(finalReply, dock: dock, context: "delayed-ack offscreen reply")
        assertJumpArrowStaysHidden(context: "delayed-ack offscreen reply")
    }

    func testFastTabSwitchBeforeAckBlocksDuplicateSendAndRecoversAfterEviction404() {
        launch([
            "--ui-test-navigation",
            "--ui-test-today",
            "--ui-test-chat-feedback",
            "--ui-test-chat-background-tool",
            "--ui-test-chat-delayed-ack",
            "--screenshot-screen=chat",
        ])

        let dock = app.otherElements["chat.dock"]
        let transcript = app.scrollViews["chat.transcript"]
        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), "Chat transcript did not appear")

        let input = app.textViews["chat.input"]
        focusChatInput(input)
        input.typeText("Fast tab switch pre-ack check")
        let sendButton = app.buttons["chat.send"]
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Send button did not enable")
        sendButton.tap()

        let turnStatus = app.buttons["chat.turn.status"]
        XCTAssertTrue(turnStatus.waitForExistence(timeout: 6), "Pre-ack turn status did not appear")

        if hasKeyboardFocus(input) {
            dismissKeyboardByInteractiveScroll(input: input, transcript: transcript, requireJumpArrow: false)
            _ = waitUntil(timeout: 4) { !self.hasKeyboardFocus(input) }
        }

        // Fast tab switch away and right back BEFORE server acknowledgement.
        let todayTab = app.buttons["navigation.today"]
        let chatTab = app.buttons["navigation.chat"]
        XCTAssertTrue(todayTab.waitForExistence(timeout: 6), "Today tab did not appear")
        todayTab.tap()
        XCTAssertTrue(waitUntil(timeout: 6) { !dock.exists }, "Chat did not unmount on Today switch")
        XCTAssertTrue(chatTab.waitForExistence(timeout: 6), "Chat tab did not appear")
        chatTab.tap()
        XCTAssertTrue(dock.waitForExistence(timeout: 8), "Recreated Chat dock did not appear")
        XCTAssertTrue(transcript.waitForExistence(timeout: 8), "Recreated Chat transcript did not appear")

        // The kept conversation is still sending, exactly as if Chat was never left: it shows its pending status, and a
        // typed Send would join this reply rather than post a second turn.
        XCTAssertTrue(
            turnStatus.waitForExistence(timeout: 6),
            "Returned Chat did not show pending status while its submission awaited acknowledgement"
        )
        let recreatedInput = app.textViews["chat.input"]
        focusChatInput(recreatedInput)
        recreatedInput.typeText("x")
        XCTAssertTrue(
            sendButton.waitForExistence(timeout: 4),
            "Returned Chat did not offer to add to the reply it is still sending"
        )
        let stopButton = app.buttons["chat.stop"]
        XCTAssertTrue(stopButton.exists && !stopButton.isEnabled, "Stop should stay disabled pre-ack")
        recreatedInput.typeText(XCUIKeyboardKey.delete.rawValue)

        // Release delayed ack: recreated Chat must immediately reattach mid-tool without waiting for SSE completion.
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-ack")
        XCTAssertTrue(
            waitUntil(timeout: 8) { stopButton.exists && stopButton.isEnabled },
            "Recreated Chat did not reattach immediately after delayed pre-ack arrived"
        )
        let commentary = reply(id: "update-0")
        XCTAssertTrue(
            waitForReply(commentary, containing: "Starting synthetic background check.", timeout: 8),
            "Reattached mid-tool stream did not show initial commentary after delayed ack"
        )

        if hasKeyboardFocus(recreatedInput) {
            dismissKeyboardByInteractiveScroll(input: recreatedInput, transcript: transcript, requireJumpArrow: false)
            _ = waitUntil(timeout: 4) { !self.hasKeyboardFocus(recreatedInput) }
        }

        // Leave Chat again, finish offscreen, and evict the server turn so reattach hits GET /events 404.
        todayTab.tap()
        XCTAssertTrue(waitUntil(timeout: 6) { !dock.exists }, "Chat did not unmount before eviction")
        postDarwinNotificationAndWait("com.jarvis.uitests.bg-tool-complete-and-evict")

        let reattach404 = observeDarwinNotificationOnce("com.jarvis.uitests.bg-tool-reattach-404")
        let historyAfter404 = observeDarwinNotificationOnce("com.jarvis.uitests.bg-tool-history-after-404")
        chatTab.tap()
        XCTAssertTrue(dock.waitForExistence(timeout: 8), "Chat dock did not return after eviction")
        let recoveryOrder = XCTWaiter.wait(
            for: [reattach404.expectation, historyAfter404.expectation],
            timeout: 10,
            enforceOrder: true
        )
        withExtendedLifetime((reattach404.token, historyAfter404.token)) {}
        XCTAssertEqual(
            recoveryOrder,
            .completed,
            "Returning to Chat did not perform GET /events 404 followed by GET /history reconciliation"
        )

        let finalReply = reply(id: "45")
        XCTAssertTrue(
            waitForReply(finalReply, containing: "Background synthetic tool complete (submissions: 1).", timeout: 10),
            "Stale 404 eviction did not reconcile completed offscreen reply from history with single submission"
        )
        XCTAssertTrue(
            waitUntil(timeout: 5) { !stopButton.exists },
            "Stop button stayed visible after eviction history confirmation"
        )
        XCTAssertFalse(
            app.buttons["Retry"].exists,
            "Completed eviction history reconciliation should not offer Retry"
        )
    }

    func testManualScrollBackToBottomClearsArrowAndResumesFollowing() {
        launch([
            "--ui-test-navigation",
            "--ui-test-chat-feedback",
            "--ui-test-chat-manual-return",
            "--screenshot-screen=chat",
        ])

        let dock = app.otherElements["chat.dock"].firstMatch
        let transcript = app.scrollViews["chat.transcript"]
        let finalReply = reply(id: "40")
        let finalTimestamp = app.staticTexts["chat.timestamp.40"].firstMatch

        XCTAssertTrue(dock.waitForExistence(timeout: 10), "Chat dock did not appear")
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), "Chat transcript did not appear")
        XCTAssertTrue(
            waitForReply(finalReply, containing: "long-wrapping-transcript-tail-check", timeout: 10),
            "Standalone multi-line wrapped-link final reply did not appear"
        )
        XCTAssertTrue(finalTimestamp.waitForExistence(timeout: 6), "Final reply timestamp did not appear")
        assertClearsDock(finalReply, dock: dock, context: "initial wrapped-link reply")
        assertClearsDock(finalTimestamp, dock: dock, context: "initial wrapped-link timestamp")
        assertJumpArrowStaysHidden(context: "initial settled bottom")

        // 1. Slow manual scroll up until newer content is hidden, then genuine slow drags back down WITHOUT tapping jump.
        for _ in 0..<4 {
            transcript.swipeDown()
            if jumpToLatestButton.exists { break }
        }
        XCTAssertTrue(
            jumpToLatestButton.waitForExistence(timeout: 5),
            "Jump arrow did not appear when actual newer content was hidden below"
        )
        manuallyScrollBackToBottom(transcript: transcript, finalTimestamp: finalTimestamp, dock: dock, fast: false)
        assertClearsDock(finalReply, dock: dock, context: "after slow manual scroll back down")
        assertClearsDock(finalTimestamp, dock: dock, context: "timestamp after slow manual scroll back down")
        assertJumpArrowStaysHidden(context: "after slow manual scroll back down")

        // 2. Fast fling far into history (past earlier tool rows), then genuine fast flings + bounce settle back down.
        for _ in 0..<5 {
            transcript.swipeDown(velocity: .fast)
        }
        XCTAssertTrue(
            jumpToLatestButton.waitForExistence(timeout: 5),
            "Jump arrow did not appear after flinging up into earlier tool history"
        )
        manuallyScrollBackToBottom(transcript: transcript, finalTimestamp: finalTimestamp, dock: dock, fast: true)
        assertClearsDock(finalReply, dock: dock, context: "after fling/deceleration manual return")
        assertClearsDock(finalTimestamp, dock: dock, context: "timestamp after fling/deceleration manual return")
        assertJumpArrowStaysHidden(context: "after fling/deceleration manual return")

        // 3. Overlay growth/collapse and keyboard open/interactive-dismissal collapse preserve clean bottom state.
        postDarwinNotification("com.jarvis.uitests.toggle-chat-now-bar")
        let nowBar = app.buttons["chat.now"]
        XCTAssertTrue(nowBar.waitForExistence(timeout: 8), "Now bar did not appear after manual return")
        assertClearsDock(finalTimestamp, dock: dock, context: "after Now bar appeared following manual return")
        assertJumpArrowStaysHidden(context: "after Now bar appeared following manual return")

        postDarwinNotification("com.jarvis.uitests.toggle-chat-now-bar")
        XCTAssertTrue(waitUntil(timeout: 6) { !nowBar.exists }, "Now bar did not collapse")
        assertClearsDock(finalTimestamp, dock: dock, context: "after Now bar collapsed")
        assertJumpArrowStaysHidden(context: "after Now bar collapsed")

        let input = app.textViews["chat.input"]
        focusChatInput(input)
        dismissKeyboardByInteractiveScroll(input: input, transcript: transcript, requireJumpArrow: true)
        XCTAssertTrue(
            waitUntil(timeout: 5) { !self.hasKeyboardFocus(input) },
            "Interactive scroll did not dismiss composer keyboard focus before Step 3 manual return "
                + "(keyboards=\(app.keyboards.count), inputFrame=\(input.frame), jumpExists=\(jumpToLatestButton.exists))"
        )
        XCTAssertTrue(
            jumpToLatestButton.waitForExistence(timeout: 5),
            "Jump arrow did not appear after scrolling up and dismissing focused composer"
        )
        manuallyScrollBackToBottom(transcript: transcript, finalTimestamp: finalTimestamp, dock: dock, fast: false)
        assertClearsDock(finalReply, dock: dock, context: "after keyboard collapse and manual scroll back down")
        assertClearsDock(finalTimestamp, dock: dock, context: "timestamp after keyboard collapse and manual return")
        assertJumpArrowStaysHidden(context: "after keyboard collapse and manual return")

        // 4. Next arriving assistant reply is followed automatically without tapping jump.
        postDarwinNotification("com.jarvis.uitests.append-chat-reply")
        let followUpReply = reply(id: "41")
        let followUpTimestamp = app.staticTexts["chat.timestamp.41"].firstMatch
        XCTAssertTrue(
            waitForReply(followUpReply, containing: "Synthetic follow-up after manual return.", timeout: 10),
            "Chat did not resume following new content after manual scroll back to bottom"
        )
        XCTAssertTrue(followUpTimestamp.waitForExistence(timeout: 6), "Follow-up reply timestamp did not appear")
        assertClearsDock(followUpReply, dock: dock, context: "follow-up reply after manual return")
        assertClearsDock(followUpTimestamp, dock: dock, context: "follow-up timestamp after manual return")
        assertJumpArrowStaysHidden(context: "after live follow-up content arrived")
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

    private func dismissKeyboardByInteractiveScroll(
        input: XCUIElement,
        transcript: XCUIElement,
        requireJumpArrow: Bool
    ) {
        let dismissStart = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.28))
        let dismissEnd = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95))
        for _ in 0..<4 {
            if hasKeyboardFocus(input) {
                dismissStart.press(
                    forDuration: 0.05,
                    thenDragTo: dismissEnd,
                    withVelocity: .fast,
                    thenHoldForDuration: 0
                )
                _ = waitUntil(timeout: 2) { !self.hasKeyboardFocus(input) }
            } else if requireJumpArrow && !jumpToLatestButton.exists {
                transcript.swipeDown()
                _ = waitUntil(timeout: 1.5) { self.jumpToLatestButton.exists }
            }
            if !hasKeyboardFocus(input) && (!requireJumpArrow || jumpToLatestButton.exists) {
                break
            }
        }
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

    private func userMessageContaining(_ text: String) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == 'chat.message.user' AND label CONTAINS %@", text))
            .firstMatch
    }

    private func visibleHeaderBottom(file: StaticString = #filePath, line: UInt = #line) -> CGFloat {
        let title = app.staticTexts["page.title"]
        let bell = app.buttons["chat.notifications"]
        XCTAssertTrue(title.waitForExistence(timeout: 5), "Chat header title should be visible", file: file, line: line)
        XCTAssertTrue(bell.waitForExistence(timeout: 5), "Chat header notifications button should be visible", file: file, line: line)
        let headerBottom = max(title.frame.maxY, bell.frame.maxY)
        XCTAssertGreaterThan(headerBottom, 0, "Chat header frame should be non-empty", file: file, line: line)
        return headerBottom
    }

    private func assertClearsHeaderAndDock(
        _ element: XCUIElement,
        headerBottom: CGFloat,
        dock: XCUIElement,
        context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        var lastElementFrame: CGRect = .zero
        var lastDockFrame: CGRect = .zero
        let settled = waitUntil(timeout: 4) {
            guard element.exists, dock.exists else { return false }
            let elementFrame = element.frame
            let dockFrame = dock.frame
            lastElementFrame = elementFrame
            lastDockFrame = dockFrame
            return !elementFrame.isEmpty && !dockFrame.isEmpty
                && elementFrame.minY > headerBottom
                && elementFrame.maxY <= dockFrame.minY + 1.5
        }
        XCTAssertTrue(
            settled,
            "[\(context)] element frame \(lastElementFrame) did not sit strictly below visible Chat header bottom (\(headerBottom)) and above chat.dock top (\(lastDockFrame.minY))",
            file: file,
            line: line
        )
    }

    private func assertVisibleInTranscript(
        _ element: XCUIElement,
        belowHeaderBottom headerBottom: CGFloat,
        dock: XCUIElement,
        context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        var lastElementFrame: CGRect = .zero
        var lastDockFrame: CGRect = .zero
        let visible = waitUntil(timeout: 4) {
            guard element.exists, dock.exists else { return false }
            let elementFrame = element.frame
            let dockFrame = dock.frame
            lastElementFrame = elementFrame
            lastDockFrame = dockFrame
            return !elementFrame.isEmpty && !dockFrame.isEmpty
                && elementFrame.maxY > headerBottom
                && elementFrame.minY < dockFrame.minY
        }
        XCTAssertTrue(
            visible,
            "[\(context)] element frame \(lastElementFrame) was not visible below Chat header bottom (\(headerBottom)) and above dock \(lastDockFrame)",
            file: file,
            line: line
        )
    }

    private func assertClearsDock(_ element: XCUIElement, dock: XCUIElement, context: String) {
        var lastElementFrame: CGRect = .zero
        var lastDockFrame: CGRect = .zero
        let settled = waitUntil(timeout: 4) {
            guard element.exists, dock.exists else { return false }
            let elementFrame = element.frame
            let dockFrame = dock.frame
            lastElementFrame = elementFrame
            lastDockFrame = dockFrame
            return !elementFrame.isEmpty && !dockFrame.isEmpty
                && elementFrame.maxY <= dockFrame.minY + 1.5
        }
        XCTAssertTrue(
            settled,
            "[\(context)] element bottom (\(lastElementFrame.maxY)) clipped under chat.dock top (\(lastDockFrame.minY))"
        )
    }

    private func scrollUpToFind(
        _ target: XCUIElement,
        in scrollView: XCUIElement,
        belowHeaderBottom headerBottom: CGFloat? = nil,
        maxSwipes: Int,
        fast: Bool = false
    ) -> XCUIElement {
        for _ in 0..<maxSwipes {
            if target.exists && target.isHittable {
                let frame = target.frame
                if !frame.isEmpty, headerBottom == nil || frame.minY > (headerBottom ?? 0) {
                    return target
                }
            }
            if fast {
                scrollView.swipeDown(velocity: .fast)
            } else {
                scrollView.swipeDown()
            }
        }
        return target
    }

    private func manuallyScrollBackToBottom(
        transcript: XCUIElement,
        finalTimestamp: XCUIElement,
        dock: XCUIElement,
        fast: Bool
    ) {
        let start = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
        let end = transcript.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        let maxSwipes = fast ? 10 : 12
        for _ in 0..<maxSwipes {
            if finalTimestamp.exists {
                let tsFrame = finalTimestamp.frame
                if !tsFrame.isEmpty, dock.exists {
                    let dockFrame = dock.frame
                    if !dockFrame.isEmpty && tsFrame.maxY <= dockFrame.minY + 1.5 {
                        break
                    }
                }
            }
            if fast {
                transcript.swipeUp(velocity: .fast)
            } else {
                start.press(forDuration: 0.05, thenDragTo: end)
            }
        }
        // Only fast return performs an extra bottom push to exercise rubber-band bounce and deceleration settling;
        // slow manual return stops immediately at first clearance so an extra drag cannot mask a lingering arrow.
        if fast {
            transcript.swipeUp()
        }
    }

    private func assertJumpArrowStaysHidden(
        context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        XCTAssertTrue(
            waitUntil(timeout: 4) { !self.jumpToLatestButton.exists },
            "[\(context)] jump-to-bottom arrow remained visible at settled bottom",
            file: file,
            line: line
        )
        // Confirm the arrow stays gone after deceleration/reflow settles without another tap.
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        XCTAssertFalse(
            jumpToLatestButton.exists,
            "[\(context)] jump-to-bottom arrow reappeared after settling at bottom",
            file: file,
            line: line
        )
    }

    private func postDarwinNotification(_ name: String) {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(rawValue: name as CFString),
            nil, nil, true
        )
    }

    private func observeDarwinNotificationOnce(
        _ name: String
    ) -> (expectation: XCTestExpectation, token: UITestDarwinObserver) {
        let expectation = XCTestExpectation(description: "Darwin notification \(name)")
        let token = UITestDarwinObserver(name: name) {
            expectation.fulfill()
        }
        return (expectation, token)
    }

    private func postDarwinNotificationAndWait(
        _ name: String,
        timeout: TimeInterval = 8,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let doneName = "\(name).done"
        let (expectation, token) = observeDarwinNotificationOnce(doneName)
        postDarwinNotification(name)
        let result = XCTWaiter.wait(for: [expectation], timeout: timeout)
        withExtendedLifetime(token) {}
        XCTAssertEqual(
            result,
            .completed,
            "Timed out waiting for fixture confirmation \(doneName)",
            file: file,
            line: line
        )
    }

    private func waitUntil(timeout: TimeInterval, predicate: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if predicate() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return predicate()
    }
}

private final class UITestDarwinObserver: @unchecked Sendable {
    private let name: String
    private let lock = NSLock()
    private var handler: (@Sendable () -> Void)?

    init(name: String, handler: @escaping @Sendable () -> Void) {
        self.name = name
        self.handler = handler
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            { _, observer, _, _, _ in
                guard let observer else { return }
                Unmanaged<UITestDarwinObserver>.fromOpaque(observer)
                    .takeUnretainedValue().fireOnce()
            },
            name as CFString, nil, .deliverImmediately
        )
    }

    private func fireOnce() {
        lock.lock()
        let action = handler
        handler = nil
        lock.unlock()
        action?()
    }

    deinit {
        CFNotificationCenterRemoveObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            Unmanaged.passUnretained(self).toOpaque(),
            CFNotificationName(rawValue: name as CFString), nil
        )
    }
}
