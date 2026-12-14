import XCTest
@testable import JarvisCore

final class VoiceOrbPresentationTests: XCTestCase {
    func testEverySessionStateMapsToTheDrawnOrbState() {
        let expected: [(VoiceSessionState, JarvisFilamentOrbState)] = [
            (.idle, .connecting), (.connecting, .connecting), (.listening, .listening), (.thinking, .thinking),
            (.speaking, .speaking), (.reconnecting(attempt: 2), .reconnecting), (.failed, .error), (.ended, .off),
        ]
        for (voiceState, orbState) in expected {
            XCTAssertEqual(VoiceOrbPresentation.orbState(for: voiceState), orbState, "\(voiceState)")
        }
    }

    func testARunningToolActsAndAHiddenOrBlockedScreenOverridesTheSession() {
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .thinking, isRunningTool: true), .acting)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .speaking, isRunningTool: true), .speaking)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .listening, isBlocked: true), .error)
        XCTAssertEqual(VoiceOrbPresentation.orbState(for: .listening, isHidden: true), .off)
    }

    func testTheStateLineSaysWorkingWhileAToolRunsAlsoOnceJarvisSpeaks() {
        // #2498 test 11: the workspace step ran while Jarvis said it was pulling the weather up.
        func working(_ state: VoiceSessionState, tool: Bool = true, ready: Bool = true, muted: Bool = false) -> Bool {
            VoiceOrbPresentation.showsWorking(state, isRunningTool: tool, isAudioReady: ready, isMuted: muted)
        }
        XCTAssertTrue(working(.speaking))
        XCTAssertTrue(working(.thinking))
        XCTAssertTrue(working(.listening))
        XCTAssertFalse(working(.speaking, tool: false))
        XCTAssertFalse(working(.listening, muted: true))
        XCTAssertFalse(working(.listening, ready: false))
        let stopped: [VoiceSessionState] = [.idle, .connecting, .reconnecting(attempt: 1), .failed, .ended]
        for state in stopped { XCTAssertFalse(working(state), "\(state)") }
    }

    func testTheOrbFollowsPlaybackWhileSpeakingAndTheMicrophoneWhileListening() {
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .speaking, isMuted: false, playback: 0.4, capture: 0.9), 0.4)
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .listening, isMuted: false, playback: 0.4, capture: 0.9), 0.9)
        XCTAssertNil(VoiceOrbPresentation.audioLevel(for: .listening, isMuted: true, playback: 0.4, capture: 0.9))
        XCTAssertNil(VoiceOrbPresentation.audioLevel(for: .thinking, isMuted: false, playback: 0.4, capture: 0.9))
        XCTAssertEqual(VoiceOrbPresentation.audioLevel(for: .speaking, isMuted: false, playback: 3, capture: 0), 1)
    }

    func testTheStageSizesFollowTheDesign() {
        let plain = VoiceStageLayout.make(hasWindow: false, captionsVisible: true)
        XCTAssertEqual(plain.orbDiameter, 320)
        XCTAssertEqual(plain.orbOpacity, 1)
        let behind = VoiceStageLayout.make(hasWindow: true, captionsVisible: true)
        XCTAssertEqual(behind.orbDiameter, 320)
        XCTAssertEqual(behind.orbOpacity, 0.16)
        XCTAssertEqual(behind.orbBlur, 1.5)
        XCTAssertEqual(VoiceStageLayout.make(hasWindow: false, captionsVisible: false).orbDiameter, 340)
        let small = VoiceStageLayout.make(hasWindow: true, captionsVisible: false)
        XCTAssertEqual(small.orbDiameter, 216)
        XCTAssertEqual(small.orbOpacity, 1)
        XCTAssertEqual(small.windowTop, 250)
    }

    func testTheStageFillsTheHeightDownToTheControls() {
        let tall = 700.0, widest = 361.0
        let off = VoiceStageLayout.fitting(hasWindow: false, captionsVisible: false,
                                           availableHeight: tall, maximumOrbDiameter: widest)
        XCTAssertEqual(off.orbDiameter, widest)
        // Orb and state line sit in the middle of the free height, with the same gap above and below.
        let end = off.orbTopMargin + off.orbDiameter + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight
        XCTAssertEqual(tall - end, off.orbTopMargin - VoiceStageLayout.make(hasWindow: false, captionsVisible: false).orbTopMargin,
                       accuracy: 0.001)
        let small = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: false,
                                             availableHeight: tall, maximumOrbDiameter: widest)
        XCTAssertEqual(small.windowTop + small.windowHeight, tall + VoiceStageLayout.columnTopInset, accuracy: 0.001)
        let behind = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: true,
                                              availableHeight: tall, maximumOrbDiameter: widest)
        XCTAssertGreaterThan(behind.windowHeight, VoiceStageLayout.standardWindowHeight)
        XCTAssertLessThanOrEqual(behind.orbDiameter, widest)
        // The captions below the window never start above its bottom edge.
        let columnTop = behind.orbDiameter + behind.orbBottomMargin + VoiceStageLayout.columnGap
            + VoiceStageLayout.stateHeight + VoiceStageLayout.columnGap + VoiceStageLayout.columnTopInset
        XCTAssertGreaterThanOrEqual(columnTop, behind.windowTop + behind.windowHeight)
    }

    func testAShortWindowClosesTheStageUpAroundItInsteadOfLeavingAGap() {
        let tall = 700.0, widest = 361.0, content = 150.0
        // Captions off: the window keeps its height, the orb above takes the room up to its size without a window,
        // and what is left is the same above the orb and below the window.
        let base = VoiceStageLayout.make(hasWindow: true, captionsVisible: false)
        let off = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: false, availableHeight: tall,
                                           maximumOrbDiameter: widest, windowContentHeight: content)
        XCTAssertEqual(off.windowHeight, content)
        XCTAssertEqual(off.orbDiameter, VoiceStageLayout.make(hasWindow: false, captionsVisible: false).orbDiameter)
        let below = tall + VoiceStageLayout.columnTopInset - off.windowTop - off.windowHeight
        XCTAssertEqual(below, off.orbTopMargin - base.orbTopMargin, accuracy: 0.001)
        // The window still starts as far under the state line as drawn.
        let stateBottom = VoiceStageLayout.columnTopInset + off.orbTopMargin + off.orbDiameter + off.orbBottomMargin
            + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight
        let drawnGap = base.windowTop - (VoiceStageLayout.columnTopInset + base.orbTopMargin + base.orbDiameter
            + base.orbBottomMargin + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight)
        XCTAssertEqual(off.windowTop - stateBottom, drawnGap, accuracy: 0.001)

        // Captions on: the state line and captions follow right under the window; the dimmed orb fits behind it.
        let on = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: true, availableHeight: tall,
                                          maximumOrbDiameter: widest, windowContentHeight: 200)
        XCTAssertEqual(on.windowHeight, 200)
        XCTAssertEqual(VoiceStageLayout.columnTopInset + on.orbTopMargin + on.orbDiameter + on.orbBottomMargin,
                       on.windowTop + on.windowHeight, accuracy: 0.001)

        // Content taller than the default CC-off slot reclaims orb space down to `minimumOrbDiameterWithWindow` while
        // preserving the drawn gap below Working and ending cleanly above the bottom controls.
        let reclaimed = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: false, availableHeight: tall,
                                                 maximumOrbDiameter: widest, windowContentHeight: 2_000)
        XCTAssertEqual(reclaimed.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow, accuracy: 0.001)
        XCTAssertGreaterThan(reclaimed.windowHeight, base.windowHeight)
        XCTAssertEqual(reclaimed.windowTop + reclaimed.windowHeight, tall + VoiceStageLayout.columnTopInset, accuracy: 0.001)
        let reclaimedStateBottom = VoiceStageLayout.columnTopInset + reclaimed.orbTopMargin + reclaimed.orbDiameter
            + reclaimed.orbBottomMargin + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight
        XCTAssertEqual(reclaimed.windowTop - reclaimedStateBottom, drawnGap, accuracy: 0.001)

        let large = VoiceStageLayout.fitting(hasWindow: true, captionsVisible: false, availableHeight: tall,
                                             maximumOrbDiameter: widest, stateLineHeight: 44)
        XCTAssertEqual(large.windowTop, base.windowTop + 24)
        XCTAssertEqual(large.windowTop + large.windowHeight, tall + VoiceStageLayout.columnTopInset, accuracy: 0.001)
    }

    func testCaptionsOffAtAccessibilityLargeReclaimsOrbSpaceToFitChartWithoutClipping() {
        let base = VoiceStageLayout.make(hasWindow: true, captionsVisible: false)
        let drawnGap = base.windowTop - (VoiceStageLayout.columnTopInset + base.orbTopMargin + base.orbDiameter
            + base.orbBottomMargin + VoiceStageLayout.columnGap + VoiceStageLayout.stateHeight)
        let accessibilityStateHeight = 42.0

        // 393 pt and 402 pt iPhone Pro / Pro Max heights at AccessibilityL: a ~474–496 pt chart + pager exceeds the
        // default ~414–428 pt CC-off slot when the 216 pt orb stays unshrunk.
        for (available, widest, content) in [(656.0, 361.0, 474.0), (670.0, 370.0, 496.0)] {
            let unmeasured = VoiceStageLayout.fitting(
                hasWindow: true,
                captionsVisible: false,
                availableHeight: available,
                maximumOrbDiameter: widest,
                windowContentHeight: nil,
                stateLineHeight: accessibilityStateHeight
            )
            let fitted = VoiceStageLayout.fitting(
                hasWindow: true,
                captionsVisible: false,
                availableHeight: available,
                maximumOrbDiameter: widest,
                windowContentHeight: content,
                stateLineHeight: accessibilityStateHeight
            )
            XCTAssertLessThan(unmeasured.windowHeight, content)
            XCTAssertEqual(fitted.windowHeight, content, accuracy: 0.001)
            XCTAssertGreaterThanOrEqual(fitted.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow - 0.001)
            XCTAssertLessThan(fitted.orbDiameter, unmeasured.orbDiameter)
            XCTAssertEqual(fitted.windowTop + fitted.windowHeight, available + VoiceStageLayout.columnTopInset, accuracy: 0.001)
            let stateBottom = VoiceStageLayout.columnTopInset + fitted.orbTopMargin + fitted.orbDiameter
                + fitted.orbBottomMargin + VoiceStageLayout.columnGap + accessibilityStateHeight
            XCTAssertEqual(fitted.windowTop - stateBottom, drawnGap, accuracy: 0.001)
        }

        // Expanded hourly values exceed even the reclaimed slot: orb stops at safe minimum and controls stay protected.
        let expanded = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: false,
            availableHeight: 656.0,
            maximumOrbDiameter: 361.0,
            windowContentHeight: 920.0,
            stateLineHeight: accessibilityStateHeight
        )
        XCTAssertEqual(expanded.orbDiameter, VoiceStageLayout.minimumOrbDiameterWithWindow, accuracy: 0.001)
        XCTAssertEqual(expanded.windowTop + expanded.windowHeight, 656.0 + VoiceStageLayout.columnTopInset, accuracy: 0.001)
    }

    func testCompactCaptionsMinimumHeightScalesForDynamicTypeAndProtectsReadableLines() {
        // Standard Dynamic Type preserves the 96 pt baseline unchanged.
        let standard = VoiceCaptionLayout.compactMinimumHeight(
            scaledOlderFontSize: 13,
            scaledCurrentFontSize: 18
        )
        XCTAssertEqual(standard, VoiceStageLayout.compactCaptionsMinHeight, accuracy: 0.001)

        // Non-finite or non-positive inputs safely fall back to the baseline.
        XCTAssertEqual(
            VoiceCaptionLayout.compactMinimumHeight(scaledOlderFontSize: .nan, scaledCurrentFontSize: 18),
            VoiceStageLayout.compactCaptionsMinHeight,
            accuracy: 0.001
        )
        XCTAssertEqual(
            VoiceCaptionLayout.compactMinimumHeight(scaledOlderFontSize: 13, scaledCurrentFontSize: .infinity),
            VoiceStageLayout.compactCaptionsMinHeight,
            accuracy: 0.001
        )

        // AccessibilityL (27.2/34.9 pt at iOS 1.94x body scale) and AX5 reserve enough vertical space for the history
        // toggle + at least one full readable current line above bottom controls.
        let accessibilityL = VoiceCaptionLayout.compactMinimumHeight(
            scaledOlderFontSize: 27.2,
            scaledCurrentFontSize: 34.9
        )
        XCTAssertGreaterThan(accessibilityL, VoiceStageLayout.compactCaptionsMinHeight)
        let ax5 = VoiceCaptionLayout.compactMinimumHeight(
            scaledOlderFontSize: 40.5,
            scaledCurrentFontSize: 56
        )
        XCTAssertGreaterThan(ax5, accessibilityL)

        // With Show values expanded at AccessibilityL (tall measured content), CC ON caps the window so the history
        // row and readable current line stay intact above the bottom controls while expanded values stay scrollable.
        let available = 656.0
        let stateHeight = 42.0
        let expandedCCOn = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: true,
            availableHeight: available,
            maximumOrbDiameter: 361.0,
            windowContentHeight: 920.0,
            stateLineHeight: stateHeight,
            compactCaptionsMinimumHeight: accessibilityL
        )
        let remainingCaptions = (available + VoiceStageLayout.columnTopInset)
            - (expandedCCOn.windowTop + expandedCCOn.windowHeight)
            - VoiceStageLayout.columnGap - stateHeight - VoiceStageLayout.stateToCaptionsGap
        XCTAssertGreaterThanOrEqual(remainingCaptions, accessibilityL - 0.001)
        XCTAssertGreaterThan(expandedCCOn.windowHeight, 480, "Expanded values window must remain generously scrollable")
    }

    func testStageLayoutReservesRoomForWorkingAndCompactCaptionsAtLargeText() {
        let available = 640.0
        let widest = 361.0
        let largeStateHeight = 64.0

        // Captions on with a tall/expanded-values window: the window is capped so Working and compact captions stay
        // unclipped below it, and the dimmed orb block aligns cleanly with the window bottom.
        let capped = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: true,
            availableHeight: available,
            maximumOrbDiameter: widest,
            windowContentHeight: 520,
            stateLineHeight: largeStateHeight
        )
        let windowBottom = capped.windowTop + capped.windowHeight
        let orbBottom = VoiceStageLayout.columnTopInset + capped.orbTopMargin + capped.orbDiameter + capped.orbBottomMargin
        XCTAssertEqual(orbBottom, windowBottom, accuracy: 0.001)
        let remainingBelowWindow = (available + VoiceStageLayout.columnTopInset) - windowBottom
        let minimumNeeded = VoiceStageLayout.columnGap + largeStateHeight
            + VoiceStageLayout.stateToCaptionsGap + VoiceStageLayout.compactCaptionsMinHeight
        XCTAssertGreaterThanOrEqual(remainingBelowWindow, minimumNeeded - 0.001)

        // Captions on with a compact summary chart: keeps the measured compact height without dead vertical space.
        let compact = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: true,
            availableHeight: available,
            maximumOrbDiameter: widest,
            windowContentHeight: 240,
            stateLineHeight: largeStateHeight
        )
        XCTAssertEqual(compact.windowHeight, 240)
        XCTAssertEqual(
            VoiceStageLayout.columnTopInset + compact.orbTopMargin + compact.orbDiameter + compact.orbBottomMargin,
            compact.windowTop + compact.windowHeight,
            accuracy: 0.001
        )

        // Captions off with large Working state row: window never extends past availableHeight.
        let ccOff = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: false,
            availableHeight: available,
            maximumOrbDiameter: widest,
            windowContentHeight: nil,
            stateLineHeight: largeStateHeight
        )
        XCTAssertLessThanOrEqual(ccOff.windowTop + ccOff.windowHeight, available + VoiceStageLayout.columnTopInset + 0.001)

        // AccessibilityL hourly chart (#2550): when a measured compact summary needs more than the nominal
        // standardWindowHeight + shift (~445 pt) and unused vertical space exists above Working + compact captions,
        // the window grows to fit the full chart and action row instead of clipping the lower plot and x-axis.
        let proAvailable = 680.0
        let accessibilityStateHeight = 42.0
        let accessibilityChartContent = 496.0
        let baselineWithoutMeasurement = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: true,
            availableHeight: proAvailable,
            maximumOrbDiameter: widest,
            windowContentHeight: nil,
            stateLineHeight: accessibilityStateHeight
        )
        let grownForChart = VoiceStageLayout.fitting(
            hasWindow: true,
            captionsVisible: true,
            availableHeight: proAvailable,
            maximumOrbDiameter: widest,
            windowContentHeight: accessibilityChartContent,
            stateLineHeight: accessibilityStateHeight
        )
        XCTAssertLessThan(baselineWithoutMeasurement.windowHeight, accessibilityChartContent)
        XCTAssertEqual(grownForChart.windowHeight, accessibilityChartContent, accuracy: 0.001)
        XCTAssertEqual(
            VoiceStageLayout.columnTopInset + grownForChart.orbTopMargin + grownForChart.orbDiameter + grownForChart.orbBottomMargin,
            grownForChart.windowTop + grownForChart.windowHeight,
            accuracy: 0.001
        )
        let remainingForStateAndCaptions = (proAvailable + VoiceStageLayout.columnTopInset)
            - (grownForChart.windowTop + grownForChart.windowHeight)
        let reservedForAccessibilityL = VoiceStageLayout.columnGap + accessibilityStateHeight
            + VoiceStageLayout.stateToCaptionsGap + VoiceStageLayout.compactCaptionsMinHeight
        XCTAssertGreaterThanOrEqual(remainingForStateAndCaptions, reservedForAccessibilityL - 0.001)
    }

    func testAPhoneAsShortAsTheDesignKeepsTheDesignSizes() {
        for captions in [true, false] {
            for window in [true, false] {
                XCTAssertEqual(
                    VoiceStageLayout.fitting(hasWindow: window, captionsVisible: captions,
                                             availableHeight: 400, maximumOrbDiameter: 361),
                    VoiceStageLayout.make(hasWindow: window, captionsVisible: captions)
                )
            }
        }
    }

    func testReconnectCountsAreCappedAtThePolicyMaximum() {
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 2))?.attempt, 2)
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 2))?.maximum, 8)
        XCTAssertEqual(VoiceOrbPresentation.reconnectAttempt(.reconnecting(attempt: 12))?.attempt, 8)
        XCTAssertNil(VoiceOrbPresentation.reconnectAttempt(.listening))
    }

    func testOrbColoursComeFromTheTokens() {
        let tokens = JarvisDesignTokens.colors(theme: .orange, mode: .dark)
        let colors = JarvisFilamentOrbColors(tokens: tokens)
        XCTAssertEqual(colors.accent.red, tokens.accent.red)
        XCTAssertEqual(colors.critical.blue, tokens.critical.blue)
        XCTAssertTrue(colors.isDark)
    }
}
