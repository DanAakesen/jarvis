import XCTest
@testable import JarvisCore

final class WatchGlanceReturnTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_700_000_000)
    private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

    private func blockers(voice: Bool = false, startingVoice: Bool = false, dictating: Bool = false,
                          replyInFlight: Bool = false, moved: Bool = false, draft: String = "", unsent: Bool = false,
                          editing: Bool = false, capturing: Bool = false) -> WatchGlanceReturn.Blockers {
        .init(voiceActive: voice, startingVoice: startingVoice, dictating: dictating, replyInFlight: replyInFlight,
              conversationMoved: moved, draft: draft, hasUnsentMessage: unsent, isEditing: editing, isCapturing: capturing)
    }

    func testReturnsToTheGlanceOnTheWakeAfterTwoQuietMinutes() {
        var gate = WatchGlanceReturn()
        gate.attentionLost(at: at(0))
        XCTAssertEqual(gate.attentionRegained(at: at(WatchGlanceReturn.idleInterval), blockers: []), .returnToGlance)
        XCTAssertEqual(WatchGlanceReturn.idleInterval, 120)
    }

    func testAShorterPauseStaysAndTheNextPauseStartsItsOwnClock() {
        var gate = WatchGlanceReturn()
        gate.attentionLost(at: at(0))
        XCTAssertEqual(gate.attentionRegained(at: at(119), blockers: []), .stay)
        // Ten seconds of the first pause must not count towards the second.
        gate.attentionLost(at: at(200))
        XCTAssertEqual(gate.attentionRegained(at: at(300), blockers: []), .stay)
        gate.attentionLost(at: at(400))
        XCTAssertEqual(gate.attentionRegained(at: at(520), blockers: []), .returnToGlance)
    }

    func testDimmingThenLeavingTheForegroundDoesNotRestartTheClock() {
        var gate = WatchGlanceReturn()
        XCTAssertFalse(gate.isAway)
        gate.attentionLost(at: at(0))
        gate.attentionLost(at: at(90))
        XCTAssertTrue(gate.isAway)
        XCTAssertEqual(gate.attentionRegained(at: at(130), blockers: []), .returnToGlance)
        XCTAssertFalse(gate.isAway)
    }

    func testAWakeWithoutALossAndAClockThatMovedBackStay() {
        var gate = WatchGlanceReturn()
        XCTAssertEqual(gate.attentionRegained(at: at(10_000), blockers: []), .stay)
        gate.attentionLost(at: at(500))
        XCTAssertEqual(gate.attentionRegained(at: at(100), blockers: []), .stay)
    }

    func testAnythingStillGoingOnKeepsThePageAndTheBlockedWakeUsesUpThePause() {
        let going: [WatchGlanceReturn.Blockers] = [
            blockers(voice: true), blockers(startingVoice: true), blockers(replyInFlight: true), blockers(moved: true),
            blockers(dictating: true), blockers(capturing: true),
            blockers(draft: "Remind me to"), blockers(unsent: true), blockers(editing: true),
        ]
        for blocked in going {
            XCTAssertFalse(blocked.isEmpty)
            var gate = WatchGlanceReturn()
            gate.attentionLost(at: at(0))
            XCTAssertEqual(gate.attentionRegained(at: at(600), blockers: blocked), .stay)
            // The next wake a moment later is a new pause, not the old one continuing.
            XCTAssertEqual(gate.attentionRegained(at: at(601), blockers: []), .stay)
        }
    }

    func testBlockersNameTheWorkTheyProtect() {
        XCTAssertEqual(blockers(voice: true, replyInFlight: true), .conversation)
        XCTAssertEqual(blockers(dictating: true, capturing: true), .capture)
        XCTAssertEqual(blockers(draft: "Hi", unsent: true), .draft)
        XCTAssertEqual(blockers(editing: true), .editing)
        XCTAssertEqual(blockers(voice: true, draft: "Hi", editing: true), [.conversation, .draft, .editing])
    }

    func testAnEmptyOrBlankDraftIsNotWork() {
        XCTAssertTrue(blockers(draft: "").isEmpty)
        XCTAssertTrue(blockers(draft: "  \n ").isEmpty)
    }

    func testTheOrbLinkKeepsAPageWithWorkInProgressAndOtherwiseBringsTheGlance() {
        let working: [WatchGlanceReturn.Blockers] = [
            blockers(voice: true), blockers(startingVoice: true), blockers(replyInFlight: true),
            blockers(dictating: true), blockers(capturing: true),
            blockers(draft: "Remind me to"), blockers(unsent: true), blockers(editing: true),
        ]
        for blocked in working {
            XCTAssertEqual(WatchGlanceReturn.glanceLink(blockers: blocked, isOnHome: false), .stay)
            // Home has no page to cut off, so the glance still goes to its top.
            XCTAssertEqual(WatchGlanceReturn.glanceLink(blockers: blocked, isOnHome: true), .returnToGlance)
        }
        XCTAssertEqual(WatchGlanceReturn.glanceLink(blockers: [], isOnHome: false), .returnToGlance)
    }

    func testAStepperPickerOrChoiceChangedOnItsOwnIsUnsavedWorkAndAFormLeftAsFoundIsNot() {
        XCTAssertFalse(WatchLiftInput(exercise: "", kilograms: 0, reps: 8, sets: 3).hasChanges(since: .blank))
        for changed in [WatchLiftInput(exercise: "", kilograms: 2.5, reps: 8, sets: 3),
                        WatchLiftInput(exercise: "", kilograms: 0, reps: 9, sets: 3),
                        WatchLiftInput(exercise: "", kilograms: 0, reps: 8, sets: 2)] {
            XCTAssertTrue(changed.hasChanges(since: .blank))
        }
        // An edit is measured against the lift it opened with, so putting a value back is no longer work.
        let squat = WatchLiftInput(exercise: "Squat", kilograms: 80, reps: 5, sets: 5)
        XCTAssertFalse(WatchLiftInput(exercise: "Squat", kilograms: 80, reps: 5, sets: 5).hasChanges(since: squat))
        XCTAssertTrue(WatchLiftInput(exercise: "Squat", kilograms: 82.5, reps: 5, sets: 5).hasChanges(since: squat))

        XCTAssertFalse(WatchFactoryDraft(projectID: "p", title: "", request: "", agent: .codex).hasEntry(defaultAgent: .codex))
        XCTAssertTrue(WatchFactoryDraft(projectID: "p", title: "", request: "", agent: .copilot).hasEntry(defaultAgent: .codex))
        XCTAssertTrue(WatchFactoryDraft(projectID: "p", title: "Fix", request: "", agent: .codex).hasEntry(defaultAgent: .codex))

        XCTAssertFalse(WatchTaskDraft().hasChanges(since: nil, remindAtDue: false))
        var manual = WatchTaskDraft(); manual.mode = .manual
        XCTAssertTrue(manual.hasChanges(since: nil, remindAtDue: false))
        var due = WatchTaskDraft(); due.fields.due = "2027-01-16"
        XCTAssertTrue(due.hasChanges(since: nil, remindAtDue: false))
        var high = WatchTaskDraft(); high.fields.priority = .high
        XCTAssertTrue(high.hasChanges(since: nil, remindAtDue: false))

        let task = VaultTask(id: "a", text: "Call dentist", done: false, dueDate: "2027-01-15", dueTime: "09:00", dueAt: nil,
                             priority: .normal, path: "Personal/Tasks.md", line: 3, heading: nil, version: "v1")
        XCTAssertFalse(WatchTaskDraft(editing: task).hasChanges(since: task, remindAtDue: false))
        var later = WatchTaskDraft(editing: task); later.fields.time = nil
        XCTAssertTrue(later.hasChanges(since: task, remindAtDue: false))
        XCTAssertTrue(WatchTaskDraft(editing: task).hasChanges(since: task, remindAtDue: true))
    }

    func testALinkThatArrivesBeforeTheWakeWinsAndOneThatArrivesAfterIsNotUndone() {
        var gate = WatchGlanceReturn()
        gate.attentionLost(at: at(0))
        gate.receivedDestination()
        XCTAssertEqual(gate.attentionRegained(at: at(600), blockers: []), .stay)

        // The link comes second: the wake already returned to the glance, and the link then opens its own page.
        gate.attentionLost(at: at(1_000))
        XCTAssertEqual(gate.attentionRegained(at: at(1_300), blockers: []), .returnToGlance)
        gate.receivedDestination()
        XCTAssertEqual(gate.attentionRegained(at: at(1_301), blockers: []), .stay)
    }
}
