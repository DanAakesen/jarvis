import XCTest
@testable import JarvisCore

final class ChatFollowStateTests: XCTestCase {
    private let latest = ChatFollowState.Viewport(offset: 300, top: 0, bottom: 300)
    private let older = ChatFollowState.Viewport(offset: 180, top: 0, bottom: 300)

    func testVoiceAppendFollowsBeforeAndAfterLayoutEvenIfProgrammaticScrollReportsOffsets() {
        var state = ChatFollowState()
        XCTAssertTrue(state.messageArrived())
        XCTAssertFalse(state.scrollPhaseChanged(.programmatic))
        XCTAssertFalse(state.viewportChanged(from: latest, to: older))
        // Programmatic scroll did not pause following; settling above bottom while pinned requests alignment.
        XCTAssertTrue(state.shouldFollow)
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.viewportChanged(from: latest, to: .init(offset: 300, top: 0, bottom: 480)))
        XCTAssertTrue(state.messageArrived())
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testGestureKeepsOlderRowsInPlaceWhenVoiceAppendsAndJumpResumesFollowing() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.tracking)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.messageArrived())
        XCTAssertFalse(state.shouldShowJumpToLatest)
        state.scrollPhaseChanged(.coasting)
        XCTAssertFalse(state.viewportChanged(from: latest, to: older))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.messageArrived())
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // A layout shrink or programmatic adjustment is not a swipe back to the bottom: it never resumes
        // auto-following, while suppressing a false arrow whenever the viewport is already at true bottom.
        let shrunkAtBottom = ChatFollowState.Viewport(offset: 180, top: 0, bottom: 180)
        XCTAssertFalse(state.viewportChanged(from: older, to: shrunkAtBottom))
        XCTAssertFalse(state.shouldFollow)
        XCTAssertFalse(state.shouldShowJumpToLatest)
        state.scrollPhaseChanged(.programmatic)
        XCTAssertFalse(state.viewportChanged(from: shrunkAtBottom, to: latest))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.shouldFollow)
        XCTAssertFalse(state.shouldShowJumpToLatest)

        // When newer content grows past the held offset, the reader stays in place and the jump arrow returns.
        XCTAssertFalse(state.viewportChanged(from: shrunkAtBottom, to: older))
        XCTAssertFalse(state.messageArrived())
        XCTAssertTrue(state.shouldShowJumpToLatest)

        state.jumpedToLatest()
        XCTAssertTrue(state.messageArrived())
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testTouchAndLayoutChangesAloneNeverPauseFollowingAfterRelease() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.tracking)
        XCTAssertFalse(state.messageArrived())
        XCTAssertFalse(state.viewportChanged(from: latest, to: .init(offset: 300, top: 0, bottom: 500)))
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.messageArrived())
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testGrowingReplyDoesNotCountAsScrollingAwayEvenDuringADrag() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.messageArrived())
        XCTAssertFalse(state.viewportChanged(from: latest, to: .init(offset: 300, top: 0, bottom: 500)))
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldFollow)
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testManualReturnNearBottomResumesFollowing() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.messageArrived())
        XCTAssertTrue(state.shouldShowJumpToLatest)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: older, to: .init(offset: 280, top: 0, bottom: 300))
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.messageArrived())
    }

    func testSendAndKeyboardResumeAfterUserScrollAndSelection() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        state.scrollPhaseChanged(.idle)
        state.selectionChanged(messageID: "message", isSelected: true)
        XCTAssertFalse(state.messageArrived())
        state.keyboardOpened()
        XCTAssertTrue(state.messageArrived())
        state.selectionChanged(messageID: "message", isSelected: true)
        XCTAssertFalse(state.messageArrived())
        state.messageSent()
        XCTAssertTrue(state.messageArrived())
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testNotificationOpeningKeepsExactMessageInViewAndOffersLatest() {
        var state = ChatFollowState()
        state.notificationMessageOpened()
        XCTAssertFalse(state.messageArrived())
        XCTAssertTrue(state.shouldShowJumpToLatest)
        state.jumpedToLatest()
        XCTAssertTrue(state.shouldFollow)
    }

    func testEndingSelectionAtTheLatestRowClearsThePendingJump() {
        var state = ChatFollowState()
        state.selectionChanged(messageID: "reply", isSelected: true)
        state.messageArrived()
        XCTAssertTrue(state.shouldShowJumpToLatest)

        state.selectionChanged(messageID: "reply", isSelected: false)
        XCTAssertTrue(state.shouldFollow)
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testShortListAndNotificationAtTrueBottomNeverShowFalseJumpArrow() {
        var shortList = ChatFollowState()
        let shortViewport = ChatFollowState.Viewport(offset: 0, top: 0, bottom: 0)
        shortList.notificationMessageOpened()
        XCTAssertFalse(shortList.viewportChanged(from: shortViewport, to: shortViewport))
        XCTAssertFalse(shortList.shouldShowJumpToLatest)
        XCTAssertTrue(shortList.isAtBottom)

        var latestPush = ChatFollowState()
        latestPush.notificationMessageOpened()
        XCTAssertFalse(latestPush.viewportChanged(from: latest, to: latest))
        XCTAssertFalse(latestPush.shouldShowJumpToLatest)

        // When the notification targets an older message above bottom tolerance, Jump to latest is shown.
        XCTAssertFalse(latestPush.viewportChanged(from: latest, to: older))
        XCTAssertTrue(latestPush.shouldShowJumpToLatest)
    }

    func testDockNowBarAndLateVisualReflowKeepPinnedBottomAlignedWithoutDraggingReader() {
        var pinned = ChatFollowState()
        XCTAssertFalse(pinned.viewportChanged(from: latest, to: latest))
        XCTAssertFalse(pinned.needsBottomAlignment)

        // Now bar appears or a chart/image reflows after streaming ends, increasing effective bottom by 56pt.
        let withNowBar = ChatFollowState.Viewport(offset: 300, top: 0, bottom: 356)
        XCTAssertTrue(pinned.viewportChanged(from: latest, to: withNowBar))
        XCTAssertTrue(pinned.needsBottomAlignment)
        XCTAssertFalse(pinned.shouldShowJumpToLatest)

        // Once aligned to the new measured effective bottom, residual alignment and arrow are both clear.
        let aligned = ChatFollowState.Viewport(offset: 356, top: 0, bottom: 356)
        XCTAssertFalse(pinned.viewportChanged(from: withNowBar, to: aligned))
        XCTAssertFalse(pinned.needsBottomAlignment)
        XCTAssertFalse(pinned.shouldShowJumpToLatest)

        // Small residual offset drift (> followAlignmentTolerance) during LazyVStack reflow still realigns.
        let drifted = ChatFollowState.Viewport(offset: 344, top: 0, bottom: 356)
        XCTAssertTrue(pinned.viewportChanged(from: aligned, to: drifted))

        // While reading older messages, the same Now bar/chart growth never pulls the owner back to bottom.
        var readingOlder = ChatFollowState()
        readingOlder.scrollPhaseChanged(.dragging)
        XCTAssertFalse(readingOlder.viewportChanged(from: latest, to: older))
        XCTAssertFalse(readingOlder.scrollPhaseChanged(.idle))
        XCTAssertFalse(readingOlder.viewportChanged(from: older, to: .init(offset: 180, top: 0, bottom: 356)))
        XCTAssertFalse(readingOlder.shouldFollow)
        XCTAssertTrue(readingOlder.shouldShowJumpToLatest)
    }

    func testScrollingUpWhileStreamingGrowsPausesFollowingImmediately() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        // Content bottom grows from 300 to 360 in the same frame the user drags up from 300 to 220.
        let draggedUpDuringGrowth = ChatFollowState.Viewport(offset: 220, top: 0, bottom: 360)
        XCTAssertFalse(state.viewportChanged(from: latest, to: draggedUpDuringGrowth))
        XCTAssertFalse(state.isFollowing)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)
        XCTAssertFalse(state.messageArrived())
    }

    func testOlderMessagesPrependedKeepsReaderAnchoredWithoutPullingToBottom() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: latest, to: older))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))

        state.olderMessagesPrepended()
        let afterPrepend = ChatFollowState.Viewport(offset: 680, top: 0, bottom: 1100)
        XCTAssertFalse(state.viewportChanged(from: older, to: afterPrepend))
        XCTAssertFalse(state.shouldFollow)
        XCTAssertTrue(state.shouldShowJumpToLatest)
    }

    func testCoastingToWithinBottomToleranceResumesFollowAndClearsArrow() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: latest, to: older))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)

        state.scrollPhaseChanged(.dragging)
        state.scrollPhaseChanged(.coasting)
        let settledNearBottom = ChatFollowState.Viewport(
            offset: 300 - ChatFollowState.bottomTolerance + 4,
            top: 0,
            bottom: 300
        )
        XCTAssertFalse(state.viewportChanged(from: older, to: settledNearBottom))
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testInactiveOlderFocusRunsExactlyOnceOnSceneActivationAndNeverReplays() {
        var state = ChatFollowState()
        let olderTarget = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        // Notification arrives while scene is inactive: pause follow and queue the older target.
        XCTAssertEqual(
            state.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertFalse(state.isFollowing)
        XCTAssertEqual(state.pendingOlderFocus, olderTarget)

        // First transition to active consumes the pending older target once.
        XCTAssertEqual(state.sceneActivated(followsCarPlayVoice: false), .scrollToOlder(olderTarget))
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertFalse(state.isFollowing)

        // Later background -> active cycles must never replay the already-applied focus target.
        XCTAssertEqual(state.sceneActivated(followsCarPlayVoice: false), .none)
        XCTAssertNil(state.pendingOlderFocus)
    }

    func testNewerFocusSupersedesPendingOlderFocusWhileInactive() {
        var state = ChatFollowState()
        let firstOlder = ChatFollowState.FocusTarget(revision: 1, messageID: "30")
        let secondOlder = ChatFollowState.FocusTarget(revision: 2, messageID: "10")
        let latestTarget = ChatFollowState.FocusTarget(revision: 3, messageID: "120")

        XCTAssertEqual(
            state.requestFocus(firstOlder, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(
            state.requestFocus(secondOlder, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(state.pendingOlderFocus, secondOlder)

        // A newer focus targeting the latest row clears the pending older row and resumes following on activation.
        XCTAssertEqual(
            state.requestFocus(latestTarget, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertTrue(state.isFollowing)
        XCTAssertEqual(state.sceneActivated(followsCarPlayVoice: false), .followLatest)

        // Clearing focus (nil, e.g. proactive refresh) also drops any queued older target.
        XCTAssertEqual(
            state.requestFocus(secondOlder, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(
            state.requestFocus(nil, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertEqual(state.sceneActivated(followsCarPlayVoice: false), .none)
    }

    func testManualScrollPrependAndCarPlayCancelPendingOlderFocus() {
        let olderTarget = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        // Manual touch/drag cancels pending older focus.
        var manualState = ChatFollowState()
        _ = manualState.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false)
        manualState.scrollPhaseChanged(.tracking)
        XCTAssertNil(manualState.pendingOlderFocus)
        XCTAssertEqual(manualState.sceneActivated(followsCarPlayVoice: false), .none)

        // Prepending earlier history cancels pending older focus.
        var prependState = ChatFollowState()
        _ = prependState.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false)
        prependState.olderMessagesPrepended()
        XCTAssertNil(prependState.pendingOlderFocus)
        XCTAssertEqual(prependState.sceneActivated(followsCarPlayVoice: false), .none)

        // CarPlay voice ownership ignores new older focus and cancels any pending older focus on activation.
        var carPlayState = ChatFollowState()
        _ = carPlayState.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: false, followsCarPlayVoice: false)
        XCTAssertEqual(carPlayState.sceneActivated(followsCarPlayVoice: true), .followLatest)
        XCTAssertNil(carPlayState.pendingOlderFocus)
        XCTAssertEqual(
            carPlayState.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: true, followsCarPlayVoice: true),
            .none
        )
        XCTAssertNil(carPlayState.pendingOlderFocus)

        // Mid-yield deactivation re-defers an unapplied older focus once unless CarPlay or manual scroll intervened.
        var midYield = ChatFollowState()
        XCTAssertEqual(
            midYield.requestFocus(olderTarget, latestMessageID: "120", isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        midYield.deferOlderFocusIfUnapplied(olderTarget, followsCarPlayVoice: false)
        XCTAssertEqual(midYield.pendingOlderFocus, olderTarget)
        XCTAssertEqual(midYield.sceneActivated(followsCarPlayVoice: false), .scrollToOlder(olderTarget))
        XCTAssertEqual(midYield.sceneActivated(followsCarPlayVoice: false), .none)
    }
}
