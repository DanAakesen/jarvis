import Foundation
import XCTest
@testable import JarvisCore

final class JarvisCalendarRecurrenceDraftTests: XCTestCase {
    func testCalendarColoursLandOnAllowedHuesAndNeutral() {
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#8e44ad"), 1, "purple is mapped to blue")
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#00bcd4"), 1, "cyan is mapped to blue")
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#e67c73"), 2)
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#33b679"), 3)
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#f6bf26"), 0)
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: "#8a8a8a"), JarvisCalendarColour.neutral)
        XCTAssertEqual(JarvisCalendarColour.slot(forHex: nil, fallbackIndex: 5), 1)
    }

    func testNextDatesFollowTheRepeatAndItsEnd() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 7, hour: 9)))
        var draft = JarvisCalendarRecurrenceDraft()
        draft.choose(.weekly, anchor: anchor, calendar: calendar)
        let days = draft.nextDates(after: anchor, count: 3, calendar: calendar).map { calendar.component(.day, from: $0) }
        XCTAssertEqual(days, [14, 21, 28])

        draft.setEnd(.afterCount)
        draft.setCount(2)
        XCTAssertEqual(draft.nextDates(after: anchor, count: 3, calendar: calendar).count, 1)
        XCTAssertTrue(JarvisCalendarRecurrenceDraft().nextDates(after: anchor, count: 3, calendar: calendar).isEmpty)
    }

    func testTimedUntilIncludesTheWholeSelectedLocalDayAcrossDST() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 29, hour: 10)))
        var draft = JarvisCalendarRecurrenceDraft()
        draft.choose(.daily)
        draft.setEnd(.onDate)
        draft.setUntil(start, calendar: calendar)

        let rules = try XCTUnwrap(draft.payload(allDay: false, calendar: calendar))
        XCTAssertEqual(rules, ["RRULE:FREQ=DAILY;UNTIL=20260329T215959Z"])
    }

    func testSwitchingToNeverClearsBothCountAndUntil() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 1)))
        var draft = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=WEEKLY;COUNT=4"], anchor: anchor, calendar: calendar)
        draft.setEnd(.never)

        XCTAssertEqual(draft.payload(allDay: false, calendar: calendar), ["RRULE:FREQ=WEEKLY"])
    }

    func testSwitchingToOnDateDefaultsToTheCurrentEventDate() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 6, day: 18, hour: 10)))
        var draft = JarvisCalendarRecurrenceDraft()
        draft.choose(.weekly)

        draft.setEnd(.onDate, anchor: anchor, calendar: calendar)

        XCTAssertEqual(calendar.startOfDay(for: draft.until ?? .distantPast), calendar.startOfDay(for: anchor))
        XCTAssertTrue(draft.valid(anchor: anchor, calendar: calendar))
        XCTAssertEqual(draft.payload(allDay: true, calendar: calendar), ["RRULE:FREQ=WEEKLY;UNTIL=20260618"])
    }

    func testUntouchedProviderRuleIsOmittedFromWrite() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 1)))
        let providerRules = ["RRULE:FREQ=HOURLY;INTERVAL=3", "EXDATE:20260126T090000Z"]
        let draft = JarvisCalendarRecurrenceDraft(rules: providerRules, anchor: anchor, calendar: calendar)

        XCTAssertEqual(draft.choice, .other)
        XCTAssertNil(draft.payload(allDay: false, calendar: calendar))
    }

    func testIntervalEditPreservesCustomClausesButFrequencyChangeDropsOldSelectors() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 1)))
        var intervalEdit = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=MONTHLY;BYDAY=-1MO"], anchor: anchor, calendar: calendar)
        intervalEdit.setInterval(2)
        XCTAssertEqual(intervalEdit.payload(allDay: false, calendar: calendar),
                       ["RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=-1MO"])

        var frequencyEdit = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=MONTHLY;BYDAY=-1MO"], anchor: anchor, calendar: calendar)
        frequencyEdit.choose(.weekly)
        XCTAssertEqual(frequencyEdit.payload(allDay: false, calendar: calendar),
                       ["RRULE:FREQ=WEEKLY"])
    }

    func testWeeklyWeekdaysRemainPreservedUntilExplicitlyReplaced() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let monday = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 5)))
        var draft = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=WEEKLY;BYDAY=1MO"], anchor: monday, calendar: calendar)
        XCTAssertTrue(draft.hasCustomWeekdayClauses)
        XCTAssertEqual(draft.weekdays, [2])
        XCTAssertNil(draft.payload(allDay: false, calendar: calendar))

        draft.replaceCustomWeekdays()
        XCTAssertEqual(draft.payload(allDay: false, calendar: calendar), ["RRULE:FREQ=WEEKLY;BYDAY=MO"])
    }

    func testDateOnlyUntilParsesAndReencodesInTheSeriesTimeZone() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 2, hour: 10)))

        let allDayRule = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=DAILY;UNTIL=20261102"], anchor: anchor, calendar: calendar)
        XCTAssertEqual(calendar.component(.day, from: try XCTUnwrap(allDayRule.until)), 2)
        XCTAssertEqual(allDayRule.payload(allDay: false, calendar: calendar, convertingDateKind: true),
                       ["RRULE:FREQ=DAILY;UNTIL=20261103T075959Z"])

        let timedRule = JarvisCalendarRecurrenceDraft(rules: ["RRULE:FREQ=DAILY;UNTIL=20261103T075959Z"], anchor: anchor, calendar: calendar)
        XCTAssertEqual(timedRule.payload(allDay: true, calendar: calendar, convertingDateKind: true),
                       ["RRULE:FREQ=DAILY;UNTIL=20261102"])
    }

    func testWeekdayEditPreservesProviderCountIntervalAndAdditionalRules() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 5)))
        let extraRule = "RRULE:FREQ=YEARLY;BYMONTH=7;BYMONTHDAY=1"
        let exception = "EXDATE:20260126T090000Z"
        let primary = "RRULE:FREQ=WEEKLY;INTERVAL=120;BYDAY=MO;COUNT=1200"
        var draft = JarvisCalendarRecurrenceDraft(rules: [primary, extraRule, exception], anchor: anchor, calendar: calendar)
        draft.setWeekdays([2, 4])

        XCTAssertEqual(draft.payload(allDay: false, calendar: calendar), [
            "RRULE:FREQ=WEEKLY;INTERVAL=120;BYDAY=MO,WE;COUNT=1200", extraRule, exception,
        ])
    }

    func testIntervalEditPreservesExactUntilInstant() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 1, day: 5)))
        var draft = JarvisCalendarRecurrenceDraft(
            rules: ["RRULE:FREQ=DAILY;UNTIL=20260105T100200Z"], anchor: anchor, calendar: calendar
        )
        draft.setInterval(2)

        XCTAssertEqual(draft.payload(allDay: false, calendar: calendar), ["RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20260105T100200Z"])
    }

    func testUnrecognizedUntilSurvivesAChangeToAnotherRepeatField() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/Los_Angeles"))
        let anchor = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 11, day: 2)))
        var draft = JarvisCalendarRecurrenceDraft(
            rules: ["RRULE:FREQ=DAILY;UNTIL=20261102T090000-0800"], anchor: anchor, calendar: calendar
        )
        XCTAssertEqual(draft.end, .other)
        draft.setInterval(2)

        XCTAssertEqual(draft.payload(allDay: false, calendar: calendar),
                       ["RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261102T090000-0800"])
    }

    func testWorkCalendarSwitchIsHiddenLockedWhenFreeAndSentOnlyWhenChanged() {
        let start = Date(timeIntervalSince1970: 1_797_238_800)
        let end = start.addingTimeInterval(3_600)
        // No field from the server: no switch, nothing sent.
        let plain = CalendarEventDraft(JarvisTodayCalendarEntry(id: "e1", title: "Lunch", start: start, end: end))
        XCTAssertEqual(JarvisWorkMirrorSwitch(draft: plain, base: plain, isPrimaryCalendar: true), .hidden)
        XCTAssertNil(JarvisWorkMirrorSwitch.change(draft: plain, base: plain, isPrimaryCalendar: true))
        // Busy: the event's own value, sent only once he changes it.
        let base = CalendarEventDraft(JarvisTodayCalendarEntry(id: "e2", title: "Review", start: start, end: end,
                                                               calendarId: "primary", transparency: "busy", workMirror: true))
        var draft = base
        XCTAssertEqual(JarvisWorkMirrorSwitch(draft: draft, base: base, isPrimaryCalendar: true), .editable(isOn: true))
        XCTAssertNil(JarvisWorkMirrorSwitch.change(draft: draft, base: base, isPrimaryCalendar: true))
        draft.workMirror = false
        XCTAssertEqual(JarvisWorkMirrorSwitch.change(draft: draft, base: base, isPrimaryCalendar: true), false)
        // Shown as free: off, not changeable, never sent.
        draft.busy = false
        XCTAssertEqual(JarvisWorkMirrorSwitch(draft: draft, base: base, isPrimaryCalendar: true), .lockedFree)
        XCTAssertNil(JarvisWorkMirrorSwitch.change(draft: draft, base: base, isPrimaryCalendar: true))
        // A new event on the main calendar goes to the work calendar unless he turns it off; elsewhere no switch.
        var fresh = CalendarEventDraft(start: start)
        fresh.workMirror = true
        XCTAssertNil(JarvisWorkMirrorSwitch.change(draft: fresh, base: nil, isPrimaryCalendar: true))
        fresh.workMirror = false
        XCTAssertEqual(JarvisWorkMirrorSwitch.change(draft: fresh, base: nil, isPrimaryCalendar: true), false)
        XCTAssertEqual(JarvisWorkMirrorSwitch(draft: fresh, base: nil, isPrimaryCalendar: false), .hidden)
    }

    func testCalendarEventMoveEligibilityBlocksReadOnlyAndConcurrentInteractions() {
        XCTAssertTrue(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e1", isReadOnly: false, activeDragID: nil, isHoldingBlankSlot: false, isEditorOpen: false
        ))
        XCTAssertFalse(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e1", isReadOnly: true, activeDragID: nil, isHoldingBlankSlot: false, isEditorOpen: false
        ), "read-only timed events must never arm the move recogniser")
        XCTAssertTrue(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e1", isReadOnly: false, activeDragID: "e1", isHoldingBlankSlot: false, isEditorOpen: false
        ), "the actively dragged event stays enabled while moving")
        XCTAssertFalse(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e2", isReadOnly: false, activeDragID: "e1", isHoldingBlankSlot: false, isEditorOpen: false
        ), "a second event cannot start a concurrent move")
        XCTAssertFalse(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e1", isReadOnly: false, activeDragID: nil, isHoldingBlankSlot: true, isEditorOpen: false
        ))
        XCTAssertFalse(JarvisCalendarEventMove.canRecognizeMove(
            eventID: "e1", isReadOnly: false, activeDragID: nil, isHoldingBlankSlot: false, isEditorOpen: true
        ))
    }

    func testCalendarEventMoveTapCooldownBlocksReleaseBounceOnly() {
        let endedAt = Date(timeIntervalSince1970: 1_797_240_000)
        XCTAssertTrue(JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: nil, isHoldingBlankSlot: false, now: endedAt, lastMoveEndedAt: .distantPast, cooldown: 0.35
        ))
        XCTAssertFalse(JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: "e1", isHoldingBlankSlot: false, now: endedAt.addingTimeInterval(1), lastMoveEndedAt: .distantPast, cooldown: 0.35
        ))
        XCTAssertFalse(JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: nil, isHoldingBlankSlot: true, now: endedAt.addingTimeInterval(1), lastMoveEndedAt: .distantPast, cooldown: 0.35
        ))
        XCTAssertFalse(JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: nil, isHoldingBlankSlot: false, now: endedAt.addingTimeInterval(0.15), lastMoveEndedAt: endedAt, cooldown: 0.35
        ), "lifting after a hold must not immediately trigger tap-to-open")
        XCTAssertTrue(JarvisCalendarEventMove.canOpenOnTap(
            activeDragID: nil, isHoldingBlankSlot: false, now: endedAt.addingTimeInterval(0.4), lastMoveEndedAt: endedAt, cooldown: 0.35
        ))
    }

    func testCalendarEventMoveSnapsQuarterHoursAndDaysAndIgnoresReadOnlyOrNoOp() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 6, day: 18, hour: 11, minute: 0)))

        XCTAssertNil(JarvisCalendarEventMove.targetStart(
            from: start, translationWidth: 0, translationHeight: 80, columnWidth: 70, hourHeight: 40,
            isReadOnly: true, calendar: calendar
        ), "read-only events never produce a move target")
        XCTAssertNil(JarvisCalendarEventMove.targetStart(
            from: start, translationWidth: 4, translationHeight: 3, columnWidth: 70, hourHeight: 40,
            isReadOnly: false, calendar: calendar
        ), "dropping in place without crossing a snap threshold is a no-op")

        let moved = try XCTUnwrap(JarvisCalendarEventMove.targetStart(
            from: start, translationWidth: 72, translationHeight: 50, columnWidth: 70, hourHeight: 40,
            isReadOnly: false, calendar: calendar
        ))
        let parts = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: moved)
        XCTAssertEqual(parts.day, 19)
        XCTAssertEqual(parts.hour, 12)
        XCTAssertEqual(parts.minute, 15)
    }

    func testMoveSessionCancelsOnDateChangeRestoresScrollTapAndIgnoresLateCallbacks() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 6, day: 18, hour: 11, minute: 0)))
        let now = Date(timeIntervalSince1970: 1_797_240_000)

        var session = JarvisCalendarEventMoveSession()
        let firstToken = try XCTUnwrap(session.beginMove(eventID: "e1", isReadOnly: false, isEditorOpen: false))
        XCTAssertTrue(session.isHandlingInteraction)
        XCTAssertFalse(session.canOpenOnTap(now: now, cooldown: 0.35))
        XCTAssertTrue(session.updateMove(token: firstToken, eventID: "e1", translationWidth: 0, translationHeight: 60))

        // Selected day / visible window changes while hold-drag is active (block may vanish without `.cancelled`).
        let previousReset = session.resetGeneration
        XCTAssertTrue(session.cancelInteraction())
        XCTAssertFalse(session.isHandlingInteraction, "scroll and paging locks must release immediately on date change")
        XCTAssertNil(session.activeEventID)
        XCTAssertEqual(session.translationHeight, 0)
        XCTAssertGreaterThan(session.resetGeneration, previousReset, "resetGeneration must advance to abort mounted recognisers")
        XCTAssertTrue(session.canOpenOnTap(now: now, cooldown: 0.35), "ordinary tap must be restored immediately after cancellation")

        // A late `.changed` or `.ended` callback from the invalidated recogniser must produce no write and no stuck state.
        XCTAssertFalse(session.updateMove(token: firstToken, eventID: "e1", translationWidth: 70, translationHeight: 80))
        XCTAssertNil(session.endMove(
            token: firstToken, eventID: "e1", translationWidth: 70, translationHeight: 80,
            start: start, columnWidth: 70, hourHeight: 40, isReadOnly: false, calendar: calendar, now: now
        ), "late callback after date-change cancellation must never trigger a move write")
        XCTAssertFalse(session.isHandlingInteraction)
        XCTAssertTrue(session.canOpenOnTap(now: now, cooldown: 0.35), "late callback must not impose a tap cooldown")

        // Starting a newer interaction must not be reset or disturbed by an even later callback from the old token.
        let secondToken = try XCTUnwrap(session.beginMove(eventID: "e2", isReadOnly: false, isEditorOpen: false))
        XCTAssertNotEqual(firstToken, secondToken)
        XCTAssertTrue(session.updateMove(token: secondToken, eventID: "e2", translationWidth: 0, translationHeight: 40))
        XCTAssertNil(session.endMove(
            token: firstToken, eventID: "e1", translationWidth: nil, translationHeight: nil,
            start: start, columnWidth: 70, hourHeight: 40, isReadOnly: false, calendar: calendar, now: now
        ))
        XCTAssertEqual(session.activeEventID, "e2", "stale cancel/end must never reset a newer interaction")
        XCTAssertEqual(session.translationHeight, 40)

        let moved = try XCTUnwrap(session.endMove(
            token: secondToken, eventID: "e2", translationWidth: 0, translationHeight: 40,
            start: start, columnWidth: 70, hourHeight: 40, isReadOnly: false, calendar: calendar, now: now
        ))
        XCTAssertEqual(calendar.component(.hour, from: moved), 12)
        XCTAssertFalse(session.isHandlingInteraction)
        XCTAssertFalse(session.canOpenOnTap(now: now.addingTimeInterval(0.1), cooldown: 0.35), "normal move release keeps tap cooldown")
    }

    func testMoveSessionCancelsWhenRefreshRemovesDraggedEventOrBlockDisappears() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let start = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 6, day: 18, hour: 11, minute: 0)))
        let now = Date(timeIntervalSince1970: 1_797_240_000)

        var session = JarvisCalendarEventMoveSession()
        let token = try XCTUnwrap(session.beginMove(eventID: "dragged", isReadOnly: false, isEditorOpen: false))
        XCTAssertTrue(session.updateMove(token: token, eventID: "dragged", translationWidth: 0, translationHeight: 80))

        // Refresh keeping the dragged event in visible movable slots preserves the active drag.
        XCTAssertFalse(session.reconcileVisibleTimedEvents(["dragged", "other"]))
        XCTAssertEqual(session.activeEventID, "dragged")
        XCTAssertTrue(session.isHandlingInteraction)

        // Refresh removing the dragged event (deleted, moved off-window, all-day, or read-only) cancels immediately.
        let resetBefore = session.resetGeneration
        XCTAssertTrue(session.reconcileVisibleTimedEvents(["other"]))
        XCTAssertFalse(session.isHandlingInteraction)
        XCTAssertNil(session.activeEventID)
        XCTAssertGreaterThan(session.resetGeneration, resetBefore)
        XCTAssertTrue(session.canOpenOnTap(now: now, cooldown: 0.35))

        // Late callback from removed block cannot commit a stale write.
        XCTAssertNil(session.endMove(
            token: token, eventID: "dragged", translationWidth: 0, translationHeight: 80,
            start: start, columnWidth: 70, hourHeight: 40, isReadOnly: false, calendar: calendar, now: now
        ))

        // Active block `.onDisappear` also releases interaction cleanly without affecting a different active event.
        let secondToken = try XCTUnwrap(session.beginMove(eventID: "other", isReadOnly: false, isEditorOpen: false))
        XCTAssertFalse(session.handleBlockDisappear(eventID: "dragged"), "disappearance of an unrelated block must not cancel active drag")
        XCTAssertEqual(session.activeEventID, "other")
        XCTAssertTrue(session.handleBlockDisappear(eventID: "other"))
        XCTAssertFalse(session.isHandlingInteraction)
        XCTAssertNil(session.endMove(
            token: secondToken, eventID: "other", translationWidth: 0, translationHeight: 40,
            start: start, columnWidth: 70, hourHeight: 40, isReadOnly: false, calendar: calendar, now: now
        ))

        // Blank-slot hold interrupted by date change ignores late end so no unintended create fires.
        let blankToken = try XCTUnwrap(session.beginBlankHold(isEditorOpen: false))
        XCTAssertTrue(session.isHandlingInteraction)
        XCTAssertTrue(session.cancelInteraction())
        XCTAssertFalse(session.isHandlingInteraction)
        XCTAssertFalse(session.isActiveBlankHold(token: blankToken))
        XCTAssertFalse(session.endBlankHold(token: blankToken))
    }
}
