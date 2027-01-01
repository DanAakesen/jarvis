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

        // Notification arrives while scene is inactive: pause follow and defer the older target.
        XCTAssertEqual(
            state.requestFocus(olderTarget, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertFalse(state.isFollowing)
        XCTAssertEqual(state.pendingOlderFocus, olderTarget)

        // First transition to active schedules the deferred older target once.
        XCTAssertEqual(
            state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        XCTAssertEqual(state.pendingOlderFocus, olderTarget)
        XCTAssertTrue(state.beginOlderFocusPass(for: olderTarget))
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertTrue(state.beginOlderFocusPass(for: olderTarget))
        state.finishOlderFocus(for: olderTarget)
        XCTAssertFalse(state.isFollowing)

        // Later background -> active cycles must never replay the already-applied focus target.
        XCTAssertEqual(state.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)
        XCTAssertNil(state.pendingOlderFocus)
    }

    func testDeactivationBeforePass0ReDefersAndBlocksStaleTaskWhileDeactivationAfterPass0NeverReplays() {
        var state = ChatFollowState()
        let olderTarget = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        // Scheduled while active, then deactivated during Task.yield before pass 0 executes.
        XCTAssertEqual(
            state.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        XCTAssertEqual(state.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(state.pendingOlderFocus, olderTarget)

        // Even if the cancelled task runs after deactivation, live state rejects it without consuming the target.
        XCTAssertFalse(state.beginOlderFocusPass(for: olderTarget))
        XCTAssertEqual(state.pendingOlderFocus, olderTarget)

        // Reactivating re-schedules the unapplied target once.
        XCTAssertEqual(
            state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        XCTAssertTrue(state.beginOlderFocusPass(for: olderTarget))
        XCTAssertNil(state.pendingOlderFocus)

        // Deactivating after pass 0 already executed (before pass 1) must NOT re-defer or replay later.
        XCTAssertEqual(state.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertFalse(state.beginOlderFocusPass(for: olderTarget))
        XCTAssertEqual(state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)
        XCTAssertNil(state.pendingOlderFocus)
    }

    func testDisablingCancelsInFlightAndDeferredOlderFocusAndBlocksStaleTasks() {
        var state = ChatFollowState()
        let olderTarget = ChatFollowState.FocusTarget(revision: 1, messageID: "10")
        let ignoredTarget = ChatFollowState.FocusTarget(revision: 2, messageID: "20")

        XCTAssertEqual(
            state.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        XCTAssertEqual(
            state.enabledChanged(isEnabled: false, isSceneActive: true, followsCarPlayVoice: false),
            .none
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertFalse(state.beginOlderFocusPass(for: olderTarget))

        // Scene changes and new focus requests while disabled never schedule or defer older focus.
        XCTAssertEqual(
            state.requestFocus(ignoredTarget, isSceneActive: false, isEnabled: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertEqual(
            state.scenePhaseChanged(isActive: true, isEnabled: false, followsCarPlayVoice: false),
            .none
        )

        // Re-enabling resets cleanly to following latest and never replays obsolete targets.
        XCTAssertEqual(
            state.enabledChanged(isEnabled: true, isSceneActive: true, followsCarPlayVoice: false),
            .followLatest
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertFalse(state.beginOlderFocusPass(for: olderTarget))
        XCTAssertFalse(state.beginOlderFocusPass(for: ignoredTarget))
    }

    func testNewerFocusSupersedesScheduledAndDeferredOlderFocusAndRejectsStaleTask() {
        var state = ChatFollowState()
        let firstOlder = ChatFollowState.FocusTarget(revision: 1, messageID: "30")
        let secondOlder = ChatFollowState.FocusTarget(revision: 2, messageID: "10")
        let latestTarget = ChatFollowState.FocusTarget(revision: 3, messageID: "120")

        // Active supersession: stale task for firstOlder cannot scroll or clear secondOlder.
        XCTAssertEqual(
            state.requestFocus(firstOlder, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(firstOlder)
        )
        XCTAssertEqual(
            state.requestFocus(secondOlder, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(secondOlder)
        )
        XCTAssertFalse(state.beginOlderFocusPass(for: firstOlder))
        state.finishOlderFocus(for: firstOlder)
        XCTAssertEqual(state.pendingOlderFocus, secondOlder)
        XCTAssertTrue(state.beginOlderFocusPass(for: secondOlder))
        state.finishOlderFocus(for: secondOlder)

        // Inactive supersession: newer older target replaces queued older target.
        XCTAssertEqual(
            state.requestFocus(firstOlder, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(
            state.requestFocus(secondOlder, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(state.pendingOlderFocus, secondOlder)

        // A newer focus on the newest row replaces the queued older row; it is read from its start, not followed.
        XCTAssertEqual(
            state.requestFocus(latestTarget, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(state.pendingOlderFocus, latestTarget)
        XCTAssertFalse(state.isFollowing)
        XCTAssertEqual(
            state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false),
            .scrollToOlder(latestTarget)
        )
        XCTAssertTrue(state.beginOlderFocusPass(for: latestTarget))
        state.finishOlderFocus(for: latestTarget)
        XCTAssertFalse(state.isFollowing)

        // Clearing focus (nil, e.g. proactive refresh) also drops any queued older target.
        XCTAssertEqual(
            state.requestFocus(secondOlder, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertEqual(
            state.requestFocus(nil, isSceneActive: false, followsCarPlayVoice: false),
            .none
        )
        XCTAssertNil(state.pendingOlderFocus)
        XCTAssertEqual(state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)
    }

    func testManualScrollPrependAndCarPlayCancelScheduledAndDeferredOlderFocus() {
        let olderTarget = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        // Manual touch/drag cancels in-flight older focus, blocks its stale task, and never replays after backgrounding.
        var manualState = ChatFollowState()
        XCTAssertEqual(
            manualState.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(olderTarget)
        )
        manualState.scrollPhaseChanged(.tracking)
        manualState.scrollPhaseChanged(.dragging)
        XCTAssertNil(manualState.pendingOlderFocus)
        XCTAssertFalse(manualState.beginOlderFocusPass(for: olderTarget))
        XCTAssertEqual(manualState.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(manualState.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)

        // Prepending earlier history cancels pending/in-flight older focus.
        var prependState = ChatFollowState()
        _ = prependState.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: false)
        prependState.olderMessagesPrepended()
        XCTAssertNil(prependState.pendingOlderFocus)
        XCTAssertFalse(prependState.beginOlderFocusPass(for: olderTarget))
        XCTAssertEqual(prependState.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(prependState.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)

        // CarPlay voice ownership cancels scheduled/deferred older focus and never replays after CarPlay ends.
        var carPlayState = ChatFollowState()
        _ = carPlayState.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: false)
        XCTAssertEqual(
            carPlayState.carPlayVoiceChanged(isActive: true, isSceneActive: true, isEnabled: true),
            .followLatest
        )
        XCTAssertNil(carPlayState.pendingOlderFocus)
        XCTAssertFalse(carPlayState.beginOlderFocusPass(for: olderTarget))
        XCTAssertEqual(
            carPlayState.requestFocus(olderTarget, isSceneActive: true, followsCarPlayVoice: true),
            .none
        )
        XCTAssertEqual(
            carPlayState.carPlayVoiceChanged(isActive: false, isSceneActive: true, isEnabled: true),
            .none
        )
        XCTAssertEqual(carPlayState.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(carPlayState.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .followLatest)
    }

    func testTargetedNewestReplyIsReadFromItsStartAndOnlyBottomActionsResumeFollowing() {
        var state = ChatFollowState()
        let target = ChatFollowState.FocusTarget(revision: 1, messageID: "120")
        let pinned = ChatFollowState.Viewport(offset: 300, top: 0, bottom: 300)
        XCTAssertTrue(state.isFollowing)

        // The newest reply is a tall page: it is targeted like any other row, never followed to the bottom.
        XCTAssertEqual(
            state.requestFocus(target, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(target)
        )
        XCTAssertTrue(state.beginOlderFocusPass(for: target))
        let grown = ChatFollowState.Viewport(offset: 300, top: 0, bottom: 2300)
        let atStart = ChatFollowState.Viewport(offset: 120, top: 0, bottom: 2300)
        XCTAssertFalse(state.viewportChanged(from: pinned, to: grown))
        XCTAssertFalse(state.viewportChanged(from: grown, to: atStart))
        XCTAssertTrue(state.beginOlderFocusPass(for: target))
        state.finishOlderFocus(for: target)

        // The page keeps changing and a reply streams in below: the reader's place does not move.
        let growing = ChatFollowState.Viewport(offset: 120, top: 0, bottom: 2900)
        XCTAssertFalse(state.viewportChanged(from: atStart, to: growing))
        XCTAssertFalse(state.messageArrived())
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // Jump to latest still goes to the bottom, and so does scrolling there by hand.
        var jumped = state
        jumped.jumpedToLatest()
        XCTAssertTrue(jumped.isFollowing)

        var scrolled = state
        scrolled.scrollPhaseChanged(.dragging)
        let end = ChatFollowState.Viewport(offset: 2900, top: 0, bottom: 2900)
        _ = scrolled.viewportChanged(from: growing, to: end)
        XCTAssertTrue(scrolled.isFollowing)
        XCTAssertFalse(scrolled.shouldShowJumpToLatest)
    }

    func testTargetedShortNewestReplyAtTheBottomShowsNoJumpArrow() {
        var state = ChatFollowState()
        let target = ChatFollowState.FocusTarget(revision: 1, messageID: "120")
        XCTAssertEqual(
            state.requestFocus(target, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(target)
        )
        // Scrolling the row's top to the top edge clamps at the bottom, because nothing follows the reply.
        _ = state.viewportChanged(from: latest, to: latest)
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testManualNavigationBetweenFocusPassesIsNeverScrolledAwayAndTheTargetIsNotReArmed() {
        var state = ChatFollowState()
        let target = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        XCTAssertEqual(
            state.requestFocus(target, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(target)
        )
        // Pass 0 lands on the start of the (tall) target, then Dan scrolls on before the settling pass.
        XCTAssertTrue(state.beginOlderFocusPass(for: target))
        state.scrollPhaseChanged(.tracking)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.beginOlderFocusPass(for: target))
        state.scrollPhaseChanged(.idle)
        XCTAssertFalse(state.beginOlderFocusPass(for: target))
        XCTAssertNil(state.pendingOlderFocus)

        // Row heights changing afterwards (a page growing) and a background cycle never replay it.
        XCTAssertEqual(state.scenePhaseChanged(isActive: false, followsCarPlayVoice: false), .none)
        XCTAssertEqual(state.scenePhaseChanged(isActive: true, followsCarPlayVoice: false), .none)
        XCTAssertFalse(state.beginOlderFocusPass(for: target))
    }

    func testAJumpAcrossPagesKeepsItsTargetUntilThePageIsInPlaceAndStopsWhenHistoryIsPrependedLater() {
        var state = ChatFollowState()
        let target = ChatFollowState.FocusTarget(revision: 1, messageID: "10")

        // The reply is on an older page that has just been loaded: focus is requested for the new transcript.
        XCTAssertEqual(
            state.requestFocus(target, isSceneActive: true, followsCarPlayVoice: false),
            .scrollToOlder(target)
        )
        XCTAssertTrue(state.beginOlderFocusPass(for: target))
        XCTAssertTrue(state.beginOlderFocusPass(for: target))
        state.finishOlderFocus(for: target)
        XCTAssertNil(state.pendingOlderFocus)

        // Paging in even older history afterwards keeps the reader's row; it never starts another focus scroll.
        state.olderMessagesPrepended()
        XCTAssertFalse(state.beginOlderFocusPass(for: target))
        XCTAssertFalse(state.isFollowing)
    }

    func testManualReturnViaTrailingPostIdleSettleResumesFollowWithoutTriggeringOnLayoutShrink() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // True late manual settle: .idle fires one frame before the final settled downward geometry.
        let approaching = ChatFollowState.Viewport(offset: 250, top: 0, bottom: 300)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: older, to: approaching))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)

        let settledNearBottom = ChatFollowState.Viewport(offset: 290, top: 0, bottom: 300)
        XCTAssertTrue(state.viewportChanged(from: approaching, to: settledNearBottom))
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.messageArrived())

        // Armed post-idle latch must reject a shrinking bottom (keyboard/Now/tool collapse) even with downward jitter.
        let farOlder = ChatFollowState.Viewport(offset: 100, top: 0, bottom: 300)
        let partialDown = ChatFollowState.Viewport(offset: 240, top: 0, bottom: 300)
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: settledNearBottom, to: farOlder)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: farOlder, to: partialDown)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)

        let collapsedWithJitter = ChatFollowState.Viewport(offset: 240.5, top: 0, bottom: 255)
        XCTAssertFalse(state.viewportChanged(from: partialDown, to: collapsedWithJitter))
        XCTAssertFalse(state.isFollowing)
        XCTAssertFalse(state.viewportChanged(from: collapsedWithJitter, to: .init(offset: 240.5, top: 0, bottom: 300)))
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)
        XCTAssertFalse(state.messageArrived())

        // First post-idle viewport update consumes the latch even when still off bottom so later moves never resume.
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: farOlder, to: partialDown)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        let stillOffBottom = ChatFollowState.Viewport(offset: 250, top: 0, bottom: 300)
        XCTAssertFalse(state.viewportChanged(from: partialDown, to: stillOffBottom))
        XCTAssertFalse(state.isFollowing)
        XCTAssertFalse(state.viewportChanged(from: stillOffBottom, to: settledNearBottom))
        XCTAssertFalse(state.isFollowing)

        // Programmatic move clears the armed latch and never resumes following.
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: farOlder, to: partialDown)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        state.scrollPhaseChanged(.programmatic)
        XCTAssertFalse(state.viewportChanged(from: partialDown, to: settledNearBottom))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)
    }

    func testDirectCoastingFlickDownWithoutDraggingPhaseResumesFollow() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // Fast flick transitions .tracking -> .coasting directly without a .dragging phase.
        state.scrollPhaseChanged(.tracking)
        state.scrollPhaseChanged(.coasting)
        XCTAssertFalse(state.viewportChanged(from: older, to: latest))
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.messageArrived())
    }

    func testBottomRubberBandBounceDuringLateWrappedLinkReflowKeepsFollowAndAligns() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // User flings down past the estimated bottom (rubber-band overscroll), then LazyVStack/UITextView
        // finishes measuring a tall wrapped link so bottom grows while the bounce settles back.
        let overscrolled = ChatFollowState.Viewport(offset: 340, top: 0, bottom: 300)
        let grownDuringBounce = ChatFollowState.Viewport(offset: 299, top: 0, bottom: 360)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: older, to: overscrolled))
        XCTAssertTrue(state.isFollowing)
        state.scrollPhaseChanged(.coasting)
        XCTAssertFalse(state.viewportChanged(from: overscrolled, to: grownDuringBounce))
        XCTAssertTrue(state.isFollowing)

        // On idle, state remains following and requests bottom alignment to the newly measured 360 bottom.
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        let aligned = ChatFollowState.Viewport(offset: 360, top: 0, bottom: 360)
        XCTAssertFalse(state.viewportChanged(from: grownDuringBounce, to: aligned))
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.messageArrived())
    }

    func testReversingUpwardDuringSameDragAfterReachingBottomStillPausesFollow() {
        var state = ChatFollowState()
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))

        // Drag down to bottom, then without lifting finger drag back up into history: must pause follow.
        state.scrollPhaseChanged(.dragging)
        _ = state.viewportChanged(from: older, to: latest)
        XCTAssertTrue(state.isFollowing)
        _ = state.viewportChanged(from: latest, to: older)
        XCTAssertFalse(state.isFollowing)
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.shouldShowJumpToLatest)
    }

    func testConstantBottomReversalWithinToleranceOrInCoastingPausesFollowWithoutSnappingBack() {
        let withinTolerance = ChatFollowState.Viewport(offset: 282, top: 0, bottom: 300)
        let farUp = ChatFollowState.Viewport(offset: 20, top: 0, bottom: 300)

        // Case 1: Drag down 180 -> 300, reverse within 28pt tolerance (300 -> 282) without lifting,
        // then lift into upward .coasting (282 -> 180 -> 20) at unchanged bottom 300.
        var reversedInDrag = ChatFollowState()
        reversedInDrag.scrollPhaseChanged(.dragging)
        _ = reversedInDrag.viewportChanged(from: latest, to: older)
        XCTAssertFalse(reversedInDrag.scrollPhaseChanged(.idle))

        reversedInDrag.scrollPhaseChanged(.dragging)
        XCTAssertFalse(reversedInDrag.viewportChanged(from: older, to: latest))
        XCTAssertTrue(reversedInDrag.isFollowing)
        XCTAssertFalse(reversedInDrag.viewportChanged(from: latest, to: withinTolerance))
        reversedInDrag.scrollPhaseChanged(.coasting)
        XCTAssertFalse(reversedInDrag.viewportChanged(from: withinTolerance, to: older))
        XCTAssertFalse(reversedInDrag.isFollowing)
        XCTAssertFalse(reversedInDrag.viewportChanged(from: older, to: farUp))
        XCTAssertFalse(reversedInDrag.isFollowing)
        XCTAssertFalse(reversedInDrag.scrollPhaseChanged(.idle))
        XCTAssertFalse(reversedInDrag.isFollowing)
        XCTAssertTrue(reversedInDrag.shouldShowJumpToLatest)
        XCTAssertFalse(reversedInDrag.messageArrived())

        // Case 2: Drag down 180 -> 300, then first upward frame arrives only after entering .coasting
        // (300 -> 180 -> 20) at constant bottom 300.
        var reversedInCoast = ChatFollowState()
        reversedInCoast.scrollPhaseChanged(.dragging)
        _ = reversedInCoast.viewportChanged(from: latest, to: older)
        XCTAssertFalse(reversedInCoast.scrollPhaseChanged(.idle))

        reversedInCoast.scrollPhaseChanged(.dragging)
        XCTAssertFalse(reversedInCoast.viewportChanged(from: older, to: latest))
        XCTAssertTrue(reversedInCoast.isFollowing)
        reversedInCoast.scrollPhaseChanged(.coasting)
        XCTAssertFalse(reversedInCoast.viewportChanged(from: latest, to: older))
        XCTAssertFalse(reversedInCoast.isFollowing)
        XCTAssertFalse(reversedInCoast.viewportChanged(from: older, to: farUp))
        XCTAssertFalse(reversedInCoast.isFollowing)
        XCTAssertFalse(reversedInCoast.scrollPhaseChanged(.idle))
        XCTAssertFalse(reversedInCoast.isFollowing)
        XCTAssertTrue(reversedInCoast.shouldShowJumpToLatest)
        XCTAssertFalse(reversedInCoast.messageArrived())
    }

    func testInsetScrollGeometrySlowManualReturnClearsArrowAndResumesFollow() {
        // Real iPhone portrait ScrollGeometry: top safeAreaBar (~110pt) + bottom dock/composer (~210pt),
        // containerHeight excludes contentInsets (874 - 110 - 210 = 554), visibleRect spans full 874pt frame.
        func insetViewport(offsetY: Double, contentHeight: Double = 3_000, bottomInset: Double = 210) -> ChatFollowState.Viewport {
            let topInset = 110.0
            let visibleHeight = 874.0
            let containerHeight = visibleHeight - topInset - bottomInset
            return ChatFollowState.Viewport(
                contentOffsetY: offsetY,
                contentSizeHeight: contentHeight,
                topInset: topInset,
                bottomInset: bottomInset,
                containerHeight: containerHeight,
                visibleOriginY: offsetY,
                visibleHeight: visibleHeight
            )
        }

        // Physical resting bottom: visibleRect.maxY == contentHeight + bottomInset -> offsetY == 3000 + 210 - 874 == 2336.
        let initialEmpty = insetViewport(offsetY: -110, contentHeight: 0)
        let restingBottom = insetViewport(offsetY: 2_336)
        XCTAssertEqual(restingBottom.top, 0, accuracy: 0.001)
        XCTAssertEqual(restingBottom.bottom, 2_446, accuracy: 0.001)
        XCTAssertEqual(restingBottom.offset, 2_446, accuracy: 0.001)
        XCTAssertEqual(restingBottom.distanceFromBottom, 0, accuracy: 0.001)
        XCTAssertTrue(restingBottom.isAtBottom)

        var state = ChatFollowState()
        XCTAssertFalse(state.viewportChanged(from: initialEmpty, to: restingBottom))
        XCTAssertEqual(state.lastViewport, restingBottom)
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)

        // User scrolls up to read history -> arrow appears and follow pauses.
        let readingHistory = insetViewport(offsetY: 1_900)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: restingBottom, to: readingHistory))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // Stopping genuinely away from bottom (60pt > bottomTolerance) keeps arrow visible.
        let stillAway = insetViewport(offsetY: 2_276)
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: readingHistory, to: stillAway))
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)

        // Slow manual drag back to physical bottom (no coasting) clears arrow and resumes following.
        // Settling at bottom after a manual drag returns true from .idle so the view aligns cleanly to bottom.
        state.scrollPhaseChanged(.dragging)
        XCTAssertFalse(state.viewportChanged(from: stillAway, to: restingBottom))
        XCTAssertTrue(state.scrollPhaseChanged(.idle))
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)
        XCTAssertTrue(state.messageArrived())

        // Bottom inset growth (e.g. keyboard or Now bar) while following triggers realignment to the new bottom.
        let keyboardOpened = insetViewport(offsetY: 2_336, bottomInset: 510)
        XCTAssertEqual(keyboardOpened.bottom, 2_746, accuracy: 0.001)
        XCTAssertEqual(keyboardOpened.distanceFromBottom, 300, accuracy: 0.001)
        XCTAssertTrue(state.viewportChanged(from: restingBottom, to: keyboardOpened))
    }

    func testInsetScrollGeometryShortListStaysAtBottomWithoutJumpArrow() {
        // Short conversation (contentHeight 400 < containerHeight 554, even though 400 + bottomInset 210 > 554).
        let initialEmpty = ChatFollowState.Viewport(
            contentOffsetY: -110,
            contentSizeHeight: 0,
            topInset: 110,
            bottomInset: 210,
            containerHeight: 554,
            visibleOriginY: -110,
            visibleHeight: 874
        )
        let shortAtTop = ChatFollowState.Viewport(
            contentOffsetY: -110,
            contentSizeHeight: 400,
            topInset: 110,
            bottomInset: 210,
            containerHeight: 554,
            visibleOriginY: -110,
            visibleHeight: 874
        )
        XCTAssertEqual(shortAtTop.top, 0, accuracy: 0.001)
        XCTAssertEqual(shortAtTop.bottom, 0, accuracy: 0.001)
        XCTAssertEqual(shortAtTop.distanceFromBottom, 0, accuracy: 0.001)
        XCTAssertTrue(shortAtTop.isAtBottom)

        var state = ChatFollowState()
        XCTAssertFalse(state.viewportChanged(from: initialEmpty, to: shortAtTop))
        XCTAssertEqual(state.lastViewport, shortAtTop)
        XCTAssertTrue(state.isFollowing)
        XCTAssertFalse(state.shouldShowJumpToLatest)
    }

    func testInteractiveKeyboardDismissalUpwardMoveDuringTrackingPausesFollowWithoutSnapBack() {
        // Simulates .scrollDismissesKeyboard(.interactively) where SwiftUI reports .tracking while the
        // transcript scrolls up into history and the keyboard shrinks bottomInset.
        let withKeyboard = ChatFollowState.Viewport(offset: 2_746, top: 0, bottom: 2_746)
        let scrolledUpDuringDismiss = ChatFollowState.Viewport(offset: 2_250, top: 0, bottom: 2_482)
        var state = ChatFollowState()
        XCTAssertFalse(state.viewportChanged(from: withKeyboard, to: withKeyboard))

        state.scrollPhaseChanged(.tracking)
        XCTAssertFalse(state.viewportChanged(from: withKeyboard, to: scrolledUpDuringDismiss))
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)
        // Releasing the finger must NOT snap the transcript back to bottom.
        XCTAssertFalse(state.scrollPhaseChanged(.idle))
        XCTAssertFalse(state.isFollowing)
        XCTAssertTrue(state.shouldShowJumpToLatest)
        XCTAssertFalse(state.messageArrived())

        // Even if the shrinking keyboard brings the upward-dragged viewport within bottomTolerance before
        // .idle, upward direction must not falsely resume auto-follow on layout collapse.
        var upwardIntoShrink = ChatFollowState()
        XCTAssertFalse(upwardIntoShrink.viewportChanged(from: withKeyboard, to: withKeyboard))
        upwardIntoShrink.scrollPhaseChanged(.tracking)
        XCTAssertFalse(upwardIntoShrink.viewportChanged(from: withKeyboard, to: scrolledUpDuringDismiss))
        let shrunkNearBottom = ChatFollowState.Viewport(offset: 2_250, top: 0, bottom: 2_265)
        XCTAssertFalse(upwardIntoShrink.viewportChanged(from: scrolledUpDuringDismiss, to: shrunkNearBottom))
        XCTAssertFalse(upwardIntoShrink.scrollPhaseChanged(.idle))
        XCTAssertFalse(upwardIntoShrink.isFollowing)

        // Pure finger rest at bottom while bottom shrinks (no manual upward drag) stays pinned.
        var restedAtBottom = ChatFollowState()
        XCTAssertFalse(restedAtBottom.viewportChanged(from: withKeyboard, to: withKeyboard))
        restedAtBottom.scrollPhaseChanged(.tracking)
        let clampedAtBottom = ChatFollowState.Viewport(offset: 2_482, top: 0, bottom: 2_482)
        XCTAssertFalse(restedAtBottom.viewportChanged(from: withKeyboard, to: clampedAtBottom))
        XCTAssertTrue(restedAtBottom.isFollowing)
        XCTAssertTrue(restedAtBottom.scrollPhaseChanged(.idle))
        XCTAssertTrue(restedAtBottom.isFollowing)
    }

    @MainActor
    func testScrollFramesKeepTheExactViewportAndPublishOnlyWhatTheScreenDraws() {
        let store = ChatFollowStore()
        var previous = ChatFollowState.Viewport(offset: 2_400, top: 0, bottom: 2_400)
        _ = store.viewportChanged(from: previous, to: previous, followsCarPlayVoice: false)
        var published: [ChatFollowState.Presentation] = []
        var stateChanges = 0
        var alignments = 0
        func phase(_ phase: ChatFollowState.Phase) {
            if let changed = store.apply({ $0.scrollPhaseChanged(phase) }).changed { published.append(changed) }
        }

        // Drag up 1,200 points and back down, each half ending in a coast.
        for step in 1...240 {
            if step == 1 || step == 121 {
                phase(.tracking)
                phase(.dragging)
            }
            if step == 61 || step == 181 { phase(.coasting) }
            let offset = 2_400 - Double(step <= 120 ? step : 240 - step) * 10
            let next = ChatFollowState.Viewport(offset: offset, top: 0, bottom: 2_400)
            let before = store.state
            let frame = store.viewportChanged(from: previous, to: next, followsCarPlayVoice: false)
            if store.state != before { stateChanges += 1 }
            if let changed = frame.changed { published.append(changed) }
            if frame.align { alignments += 1 }
            XCTAssertEqual(store.latestViewport, next)
            XCTAssertEqual(store.state.lastViewport, next)
            previous = next
            if step == 120 || step == 240 { phase(.idle) }
        }

        XCTAssertEqual(stateChanges, 240)
        XCTAssertEqual(published.map(\.isFollowing), [false, true])
        XCTAssertEqual(published.map(\.showsJumpToLatest), [true, false])
        XCTAssertEqual(alignments, 0)
    }

    @MainActor
    func testPinnedGrowingReplyAlignsWithoutRedrawingAndBoundsRetries() {
        let store = ChatFollowStore()
        var settled = ChatFollowState.Viewport(offset: 1_000, top: 0, bottom: 1_000)
        var published = 0
        var alignments = 0
        func frame(_ next: ChatFollowState.Viewport) {
            let result = store.viewportChanged(from: settled, to: next, followsCarPlayVoice: false)
            if result.changed != nil { published += 1 }
            if result.align { alignments += 1 }
            settled = next
        }

        for step in 1...30 {
            let bottom = 1_000 + Double(step) * 20
            frame(.init(offset: bottom - 20, top: 0, bottom: bottom))
            frame(.init(offset: bottom, top: 0, bottom: bottom))
        }
        XCTAssertEqual(alignments, 30)
        XCTAssertEqual(published, 0)

        alignments = 0
        for offset in [1_590.0, 1_591, 1_590, 1_591, 1_590] { frame(.init(offset: offset, top: 0, bottom: 1_600)) }
        XCTAssertEqual(alignments, 3)
    }

    @MainActor
    func testRenderCacheMakesEachValueOnceUntilItIsEvicted() {
        let cache = ChatRenderCache<String, Int>(limit: 2)
        var made = 0
        func value(_ key: String) -> Int {
            cache.value(for: key) {
                made += 1
                return made
            }
        }

        XCTAssertEqual([value("a"), value("a"), value("b"), value("a")], [1, 1, 2, 1])
        XCTAssertEqual(made, 2)
        XCTAssertEqual([value("c"), value("b"), value("a")], [3, 2, 4])
    }
}
