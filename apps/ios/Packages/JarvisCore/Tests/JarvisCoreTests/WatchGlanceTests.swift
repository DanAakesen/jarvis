import XCTest
@testable import JarvisCore

final class WatchGlanceTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        return calendar
    }

    /// 08:00 UTC, so "earlier today" and "yesterday" are unambiguous.
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func health(steps: Int? = 3_603, hourly: [Int]? = [0, 0, 0, 0, 0, 0, 120, 900, 1_400, 1_183],
                        age: TimeInterval = 120, tasks: Int? = nil) -> WatchHealthSnapshot {
        var value = WatchHealthSnapshot(now: now.addingTimeInterval(-age), calendar: calendar)
        value.steps = steps
        value.stepGoal = 8_000
        value.hourlySteps = hourly
        value.tasksToday = tasks
        return value
    }

    private func dashboard(age: TimeInterval = 60, brief: WatchBriefSummary? = nil,
                           agenda: [JarvisTodayCalendarEntry]? = [], tasks: Int? = nil) -> WatchDashboardSnapshot {
        var value = WatchDashboardSnapshot(now: now.addingTimeInterval(-age), calendar: calendar)
        value.agenda = agenda
        value.brief = brief
        value.todayTasks = tasks.map { WatchTaskPreviewList(tasks: [], totalCount: $0) }
        return value
    }

    private func brief(_ text: String, highlights: [String] = [], age: TimeInterval = 300,
                       state: String = "generated") -> WatchBriefSummary {
        WatchBriefSummary(text: text, highlights: highlights, generatedAt: now.addingTimeInterval(-age), state: state)
    }

    private func event(_ title: String, start: TimeInterval, length: TimeInterval = 1_800) -> JarvisTodayCalendarEntry {
        .init(id: title, title: title, start: now.addingTimeInterval(start), end: now.addingTimeInterval(start + length))
    }

    private func glance(health: WatchHealthSnapshot? = nil, dashboard: WatchDashboardSnapshot? = nil,
                        signedOut: Bool = false) -> WatchGlance {
        WatchGlance(health: health, dashboard: dashboard, isSignedOut: signedOut, now: now, calendar: calendar)
    }

    // MARK: Briefing

    func testBriefingIsTheFirstSentenceOfTheRealBriefWithItsHighlights() {
        let text = "Design review is at 09:00. Two tasks are due today."
        let value = glance(dashboard: dashboard(brief: brief(text, highlights: ["09:00", "Two tasks are due today"])))
        XCTAssertEqual(value.briefing.headline, "Design review is at 09:00.")
        XCTAssertEqual(value.briefing.highlights, ["09:00"])
        XCTAssertNil(value.briefing.headlineAsOf)
        XCTAssertFalse(value.briefing.isEmpty)
    }

    func testLongBriefIsCutAtAWordAndShortOnesAreKept() throws {
        let text = "A very long opening sentence keeps going without a single full stop for a good while so it must be cut."
        let headline = try XCTUnwrap(glance(dashboard: dashboard(brief: brief(text))).briefing.headline)
        XCTAssertTrue(headline.hasSuffix("…"))
        XCTAssertLessThanOrEqual(headline.count, WatchGlance.headlineLimit)
        let kept = String(headline.dropLast())
        XCTAssertTrue(text.hasPrefix(kept))
        XCTAssertEqual(text[text.index(text.startIndex, offsetBy: kept.count)], " ")

        XCTAssertEqual(WatchGlance.firstSentence(of: "Ready? Go.", limit: 80), "Ready?")
        XCTAssertEqual(WatchGlance.firstSentence(of: "Leave at 09.30 sharp", limit: 80), "Leave at 09.30 sharp")
        XCTAssertNil(WatchGlance.firstSentence(of: "  \n ", limit: 80))
    }

    func testStaleBriefShowsItsAgeButAnotherDaysOrUnusableBriefIsNeverShown() {
        let aged = glance(dashboard: dashboard(brief: brief("Rain after lunch.", age: 3_600)))
        XCTAssertEqual(aged.briefing.headline, "Rain after lunch.")
        XCTAssertEqual(aged.briefing.headlineAsOf, now.addingTimeInterval(-3_600))

        let yesterday = glance(dashboard: dashboard(brief: brief("Rain after lunch.", age: 86_400)))
        XCTAssertNil(yesterday.briefing.headline)
        let unavailable = glance(dashboard: dashboard(brief: brief("Rain after lunch.", state: "unavailable")))
        XCTAssertNil(unavailable.briefing.headline)
        let future = glance(dashboard: dashboard(brief: brief("Rain after lunch.", age: -3_600)))
        XCTAssertNil(future.briefing.headline)
        XCTAssertNil(glance(dashboard: dashboard(brief: brief("   "))).briefing.headline)
    }

    func testNextEventLineNothingPlannedAndUnknownAgendaAreDistinct() {
        let upcoming = glance(dashboard: dashboard(agenda: [event("Past", start: -7_200), event("Review", start: 720)]))
        XCTAssertEqual(upcoming.briefing.eventLine(at: now), "Review · in 12 min")
        let running = glance(dashboard: dashboard(agenda: [event("Review", start: -300)]))
        XCTAssertEqual(running.briefing.eventLine(at: now), "Review · Now")
        let done = glance(dashboard: dashboard(agenda: [event("Past", start: -7_200)]))
        XCTAssertEqual(done.briefing.next, .nothingPlanned)
        XCTAssertEqual(done.briefing.eventLine(at: now), "Nothing planned")

        let unknown = glance(dashboard: dashboard(agenda: nil))
        XCTAssertEqual(unknown.briefing.next, .unavailable)
        XCTAssertNil(unknown.briefing.eventLine(at: now))
        XCTAssertTrue(unknown.briefing.isEmpty)
        XCTAssertTrue(glance().briefing.isEmpty)
    }

    // MARK: Steps

    func testStepsCarryTheCumulativeSeriesAndFillTheGraphWidth() throws {
        let steps = try XCTUnwrap(glance(health: health()).steps)
        XCTAssertEqual(steps.count, 3_603)
        XCTAssertEqual(steps.cumulative, [0, 0, 0, 0, 0, 0, 120, 1_020, 2_420, 3_603])
        XCTAssertEqual(steps.goal, 8_000)
        XCTAssertTrue(steps.isCurrent)
        XCTAssertTrue(steps.hasGraph)
        XCTAssertEqual(steps.graphPoints.first, .init(x: 0, y: 0))
        XCTAssertEqual(steps.graphPoints.last, .init(x: 1, y: 1))
        XCTAssertEqual(steps.graphPoints.count, 10)
    }

    func testStepsStaleStaysVisibleButYesterdayAndMissingCountsDoNot() throws {
        let stale = try XCTUnwrap(glance(health: health(age: 3_000)).steps)
        XCTAssertFalse(stale.isCurrent)
        XCTAssertEqual(stale.asOf, now.addingTimeInterval(-3_000))

        XCTAssertNil(glance(health: health(age: 86_400)).steps)
        XCTAssertNil(glance(health: health(steps: nil)).steps)
        XCTAssertNil(glance().steps)
    }

    func testOneHourOrNoHourlySeriesShowsTheNumberWithoutAGraph() throws {
        let one = try XCTUnwrap(glance(health: health(hourly: [400])).steps)
        XCTAssertFalse(one.hasGraph)
        XCTAssertTrue(one.graphPoints.isEmpty)
        let none = try XCTUnwrap(glance(health: health(hourly: nil)).steps)
        XCTAssertFalse(none.hasGraph)
        XCTAssertEqual(none.count, 3_603)
        let long = try XCTUnwrap(glance(health: health(hourly: Array(repeating: 10, count: 30))).steps)
        XCTAssertEqual(long.cumulative.count, 24)
    }

    // MARK: Tasks

    func testTaskCountPrefersACurrentSourceAndNeverGoesNegative() throws {
        let fromDashboard = try XCTUnwrap(glance(health: health(tasks: 9), dashboard: dashboard(tasks: 3)).tasks)
        XCTAssertEqual(fromDashboard.open, 3)
        XCTAssertTrue(fromDashboard.isCurrent)

        let staleDashboard = glance(health: health(tasks: 5), dashboard: dashboard(age: 3_000, tasks: 3))
        XCTAssertEqual(staleDashboard.tasks?.open, 5)
        XCTAssertEqual(staleDashboard.tasks?.isCurrent, true)

        let bothStale = glance(health: health(age: 4_000, tasks: 5), dashboard: dashboard(age: 3_000, tasks: 3))
        XCTAssertEqual(bothStale.tasks?.open, 3)
        XCTAssertEqual(bothStale.tasks?.isCurrent, false)

        XCTAssertEqual(glance(health: health(tasks: -2)).tasks?.open, 0)
        XCTAssertNil(glance(health: health(), dashboard: dashboard()).tasks)
        XCTAssertEqual(glance(dashboard: dashboard(tasks: 0)).tasks?.open, 0)
    }

    // MARK: Session

    func testSignedOutShowsNothingPersonal() {
        let value = glance(health: health(tasks: 4),
                           dashboard: dashboard(brief: brief("Review at 09:00."), agenda: [event("Review", start: 600)], tasks: 4),
                           signedOut: true)
        XCTAssertEqual(value.session, .signedOut)
        XCTAssertNil(value.steps)
        XCTAssertNil(value.tasks)
        XCTAssertNil(value.briefing.headline)
        XCTAssertTrue(value.briefing.isEmpty)
        XCTAssertEqual(glance().session, .signedIn)
    }

    func testStaleDataIsMarkedOnlyForWhatIsShown() {
        XCTAssertFalse(glance(health: health(), dashboard: dashboard(brief: brief("Rain."), agenda: [])).hasStaleData)
        XCTAssertTrue(glance(health: health(age: 3_000)).hasStaleData)
        XCTAssertTrue(glance(dashboard: dashboard(age: 3_000, tasks: 2)).hasStaleData)
        XCTAssertTrue(glance(dashboard: dashboard(age: 3_000, agenda: [])).hasStaleData)
        XCTAssertFalse(glance().hasStaleData)
        XCTAssertFalse(glance(health: health(age: 3_000), signedOut: true).hasStaleData)
    }

    // MARK: Battery and motion

    func testBatteryIsKnownOnlyWhenTheSystemReportsALevel() throws {
        XCTAssertNil(WatchBatteryStatus(level: -1, isCharging: false))
        XCTAssertNil(WatchBatteryStatus(level: .nan, isCharging: false))
        XCTAssertEqual(WatchBatteryStatus(level: 0.78, isCharging: false)?.percent, 78)
        XCTAssertEqual(WatchBatteryStatus(level: 1.4, isCharging: false)?.percent, 100)
        XCTAssertEqual(WatchBatteryStatus(level: 0, isCharging: false)?.percent, 0)

        XCTAssertEqual(WatchBatteryStatus(level: 0.2, isCharging: false)?.isLow, true)
        XCTAssertEqual(WatchBatteryStatus(level: 0.2, isCharging: true)?.isLow, false)
        XCTAssertEqual(WatchBatteryStatus(level: 0.21, isCharging: false)?.isLow, false)

        XCTAssertEqual(WatchBatteryStatus(level: 0.78, isCharging: false)?.symbolName, "battery.75")
        XCTAssertEqual(WatchBatteryStatus(level: 0.05, isCharging: false)?.symbolName, "battery.0")
        XCTAssertEqual(WatchBatteryStatus(level: 0.05, isCharging: true)?.symbolName, "battery.100.bolt")
        XCTAssertEqual(WatchBatteryStatus(level: 0.78, isCharging: true)?.spokenDescription, "Battery 78 percent, charging")
    }

    func testOrbMovesOnlyWhileTheWatchIsInUseAndTheGlanceIsInView() {
        let healthy = WatchBatteryStatus(level: 0.8, isCharging: false)
        func orb(active: Bool = true, onScreen: Bool = true, dim: Bool = false, reduce: Bool = false,
                 lowPower: Bool = false, battery: WatchBatteryStatus? = healthy) -> WatchGlanceMotion.Orb {
            WatchGlanceMotion.orb(isSceneActive: active, isOnScreen: onScreen, isLuminanceReduced: dim,
                                  reduceMotion: reduce, isLowPowerMode: lowPower, battery: battery)
        }
        XCTAssertEqual(orb(), .live)
        XCTAssertEqual(orb(battery: nil), .live)
        XCTAssertEqual(orb(active: false), .still)
        XCTAssertEqual(orb(onScreen: false), .still)
        XCTAssertEqual(orb(dim: true), .still)
        XCTAssertEqual(orb(reduce: true), .still)
        XCTAssertEqual(orb(lowPower: true), .still)
        XCTAssertEqual(orb(battery: WatchBatteryStatus(level: 0.15, isCharging: false)), .still)
        XCTAssertEqual(orb(battery: WatchBatteryStatus(level: 0.15, isCharging: true)), .live)
    }

    func testDimmedGlanceHidesPersonalTextButKeepsTheCounts() {
        XCTAssertEqual(WatchGlancePrivacy.visibility(isLuminanceReduced: false),
                       .init(showsBriefing: true, showsCounts: true))
        XCTAssertEqual(WatchGlancePrivacy.visibility(isLuminanceReduced: true),
                       .init(showsBriefing: false, showsCounts: true))
    }

    func testOrbBreathesGentlyAndALowerMotionSettingAlwaysWins() {
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: 1), WatchGlanceMotion.gentleScale)
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: 2), WatchGlanceMotion.gentleScale)
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: 0.25), 0.25)
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: 0), 0)
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: -1), 0)
        XCTAssertEqual(WatchGlanceMotion.orbScale(profileScale: .nan), WatchGlanceMotion.gentleScale)
    }

    // MARK: Navigation

    func testProposalOpensChatHealthTasksAndTheBriefAndAHostCanChangeEachPart() {
        let proposal = WatchGlanceConfiguration.proposal
        XCTAssertEqual(proposal.orb.route(voiceActive: true), .chat)
        XCTAssertEqual(proposal.orb.route(voiceActive: false), .startChat)
        XCTAssertEqual(proposal.steps.route(voiceActive: false), .health)
        XCTAssertEqual(proposal.tasks.route(voiceActive: false), .tasks)
        XCTAssertEqual(proposal.briefing.route(voiceActive: false), .brief)

        var changed = proposal
        changed.briefing = .agenda
        changed.steps = .off
        XCTAssertEqual(changed.briefing.route(voiceActive: false), .agenda)
        XCTAssertNil(changed.steps.route(voiceActive: false))
        XCTAssertEqual(changed.tasks, proposal.tasks)
    }
}
