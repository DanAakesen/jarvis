import XCTest
@testable import JarvisCore

final class JarvisCarPlayPresentationTests: XCTestCase {
    private func outcome(
        _ state: VoiceSessionState,
        connection: VoiceConnectionPresentationState = .connected,
        starting: Bool = false,
        audioReady: Bool = true,
        signInRequired: Bool = false,
        microphoneDenied: Bool = false
    ) -> JarvisCarPlayPresentation.VoiceOutcome {
        JarvisCarPlayPresentation.voiceOutcome(
            state: state,
            connection: connection,
            starting: starting,
            audioReady: audioReady,
            signInRequired: signInRequired,
            microphoneDenied: microphoneDenied
        )
    }

    func testVoiceOutcomeStartingRecoversFromEarlierFailureAndStaleFlags() {
        XCTAssertEqual(outcome(.failed, starting: true), .active(.connecting))
        XCTAssertEqual(outcome(.failed, connection: .lost, starting: true), .active(.connecting))
        XCTAssertEqual(outcome(.failed, starting: true, signInRequired: true), .active(.connecting))
        XCTAssertEqual(outcome(.failed, starting: true, microphoneDenied: true), .active(.connecting))
        XCTAssertEqual(outcome(.idle, starting: true, microphoneDenied: true), .active(.connecting))
        XCTAssertEqual(outcome(.ended, starting: true, signInRequired: true), .active(.connecting))

        // Once performStart completes (starting: false), terminal flags and failures route to alerts.
        XCTAssertEqual(outcome(.failed, starting: false), .alert(.voiceUnavailable))
        XCTAssertEqual(outcome(.failed, starting: false, microphoneDenied: true), .alert(.microphoneUnavailable))
        XCTAssertEqual(outcome(.failed, starting: false, signInRequired: true), .alert(.signInRequired))
    }

    func testLoopFramePairsWrapSmoothlyAndScaleDuration() {
        for state in JarvisCarPlayPresentation.VoiceState.allCases {
            let pairs = state.loopFramePairs(frameCount: 10)
            XCTAssertEqual(pairs.count, 10)
            XCTAssertEqual(pairs[0].blend, 0, accuracy: 0.0001)
            XCTAssertGreaterThan(pairs[9].blend, 0.85)
            XCTAssertLessThan(pairs[9].blend, 1.0)
            let base = state.loopDuration(motionScale: 1.0)
            let half = state.loopDuration(motionScale: 0.5)
            XCTAssertEqual(half, min(5.0, base * 2), accuracy: 0.0001)
            let fast = state.loopDuration(motionScale: 1.5)
            XCTAssertEqual(fast, max(0.3, base / 1.5), accuracy: 0.0001)
        }
    }

    func testVoiceAudioInterruptionBeganAndEndedWithAndWithoutShouldResume() {
        var machine = VoiceAudioInterruptionStateMachine()
        XCTAssertEqual(machine.apply(.interruptionBegan), .none)

        machine.apply(.sessionStarted)
        XCTAssertEqual(machine.apply(.interruptionBegan), .pauseAndStartTimeout)
        XCTAssertTrue(machine.isInterrupted)
        XCTAssertEqual(machine.apply(.interruptionBegan), .none)
        XCTAssertEqual(machine.apply(.interruptionEnded(shouldResume: true)), .resume(reactivateSession: true))
        XCTAssertFalse(machine.isInterrupted)

        XCTAssertEqual(machine.apply(.interruptionBegan), .pauseAndStartTimeout)
        XCTAssertEqual(machine.apply(.interruptionEnded(shouldResume: false)), .resume(reactivateSession: false))
        XCTAssertFalse(machine.isInterrupted)
    }

    func testVoiceAudioInterruptionNeverEndsAndEndedAfterCallEnded() {
        var timedOut = VoiceAudioInterruptionStateMachine()
        timedOut.apply(.sessionStarted)
        XCTAssertEqual(timedOut.apply(.interruptionBegan), .pauseAndStartTimeout)
        XCTAssertEqual(timedOut.apply(.interruptionTimedOut), .endCall)
        XCTAssertFalse(timedOut.isInterrupted)
        XCTAssertEqual(timedOut.apply(.interruptionEnded(shouldResume: true)), .none)

        var endedByOwner = VoiceAudioInterruptionStateMachine()
        endedByOwner.apply(.sessionStarted)
        XCTAssertEqual(endedByOwner.apply(.interruptionBegan), .pauseAndStartTimeout)
        endedByOwner.apply(.sessionEnded)
        XCTAssertFalse(endedByOwner.isInterrupted)
        XCTAssertEqual(endedByOwner.apply(.interruptionEnded(shouldResume: true)), .none)
        XCTAssertEqual(endedByOwner.apply(.interruptionEnded(shouldResume: false)), .none)
        XCTAssertEqual(endedByOwner.apply(.interruptionTimedOut), .none)
    }

    func testVoiceOutcomeRoutesActiveStatesAndTerminalAlerts() {
        XCTAssertEqual(outcome(.ended, starting: true), .active(.connecting))
        XCTAssertEqual(outcome(.ended), .ended)
        XCTAssertEqual(outcome(.listening, audioReady: false), .active(.connecting))
        XCTAssertEqual(outcome(.listening), .active(.listening))
        XCTAssertEqual(outcome(.thinking), .active(.thinking))
        XCTAssertEqual(outcome(.speaking), .active(.speaking))
        XCTAssertEqual(outcome(.connecting, connection: .retrying), .active(.reconnecting))
        XCTAssertEqual(outcome(.reconnecting(attempt: 3), connection: .lost), .active(.reconnecting))
        XCTAssertEqual(outcome(.failed, connection: .lost), .alert(.voiceUnavailable))
        XCTAssertEqual(outcome(.failed), .alert(.voiceUnavailable))
        XCTAssertEqual(outcome(.listening, signInRequired: true), .alert(.signInRequired))
        XCTAssertEqual(outcome(.listening, microphoneDenied: true), .alert(.microphoneUnavailable))
    }

    func testMuteSwitchesActionButtonWithoutChangingVoiceState() {
        XCTAssertEqual(JarvisCarPlayPresentation.VoiceState.connecting.actionKinds(isMuted: false), [.end])
        XCTAssertEqual(JarvisCarPlayPresentation.VoiceState.listening.actionKinds(isMuted: false), [.mute, .end])
        XCTAssertEqual(JarvisCarPlayPresentation.VoiceState.listening.actionKinds(isMuted: true), [.unmute, .end])
        XCTAssertEqual(JarvisCarPlayPresentation.VoiceState.speaking.actionKinds(isMuted: true), [.unmute, .end])
        XCTAssertEqual(JarvisCarPlayPresentation.VoiceState.reconnecting.actionKinds(isMuted: false), [.retry, .end])
    }

    func testClampSectionsEnforcesMaximumItemCountAcrossSections() {
        let sections: [JarvisCarPlayPresentation.ListSection<Int>] = [
            .init(header: "Schedule", items: [1, 2, 3]),
            .init(header: "Tasks", items: [4, 5, 6]),
        ]
        let clamped = JarvisCarPlayPresentation.clampSections(sections, maximumItemCount: 4)
        XCTAssertEqual(clamped.count, 2)
        XCTAssertEqual(clamped[0].items, [1, 2, 3])
        XCTAssertEqual(clamped[1].items, [4])

        let tighter = JarvisCarPlayPresentation.clampSections(sections, maximumItemCount: 2)
        XCTAssertEqual(tighter.count, 1)
        XCTAssertEqual(tighter[0].items, [1, 2])
        XCTAssertTrue(JarvisCarPlayPresentation.clampSections(sections, maximumItemCount: 0).isEmpty)
    }

    func testTodayHeaderSubtitleAndDetailRows() {
        XCTAssertEqual(
            JarvisCarPlayPresentation.todayHeaderSubtitle(
                nextEventTitle: "Design sync",
                nextEventTime: "14:00",
                dueTaskCount: 2,
                isLater: false
            ),
            "14:00 Design sync · 2 tasks due"
        )
        XCTAssertEqual(
            JarvisCarPlayPresentation.todayHeaderSubtitle(
                nextEventTitle: nil,
                nextEventTime: nil,
                dueTaskCount: 0,
                isLater: false
            ),
            "All clear today"
        )
        let noteItems = JarvisCarPlayPresentation.noteDetailItems(
            title: "Workshop",
            location: "Projects",
            excerptLines: Array(repeating: "Line", count: 15)
        )
        XCTAssertEqual(noteItems.count, 10)
        XCTAssertEqual(noteItems.first?.title, "Workshop")
        XCTAssertEqual(noteItems.first?.detail, "Projects")
    }

    func testDeadlineUsesVaultDateIncludingAcrossYearBoundary() {
        let today = "2027-01-01"
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: "2026-12-31", time: "15:00", today: today), "Overdue · 31 Dec 2026 · 15:00")
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: today, time: nil, today: today), "Due today")
        XCTAssertEqual(JarvisCarPlayPresentation.taskDeadline(date: "2027-01-02", time: "", today: today), "Due tomorrow")
        XCTAssertNil(JarvisCarPlayPresentation.taskDeadline(date: nil, time: nil, today: today))
    }

    func testNoteExpansionSkipsVaultMetadataAndWrapsItsBody() {
        let text = "---\nprivate: metadata\n---\n# Workshop\nBring the board and the drawings to the workshop. Check the measurements."
        let lines = JarvisCarPlayPresentation.noteExcerpt(text)
        XCTAssertGreaterThan(lines.count, 1)
        XCTAssertEqual(lines.joined(separator: " "), "Bring the board and the drawings to the workshop. Check the measurements.")
        XCTAssertEqual(JarvisCarPlayPresentation.noteExcerpt(""), ["Empty note"])
        let table = "# Workshop\n\n## **Parts**\n\n| Part | Qty |\n| --- | --- |\n| Bolt | 3 |"
        XCTAssertEqual(JarvisCarPlayPresentation.noteExcerpt(table).joined(separator: " "), "Parts Part · Qty Bolt · 3")
    }
}
