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

    private func dashboard(age: TimeInterval = 60, brief: WatchBriefSummary? = nil, home: WatchHomeBriefing? = nil,
                           agenda: [JarvisTodayCalendarEntry]? = [], tasks: Int? = nil) -> WatchDashboardSnapshot {
        var value = WatchDashboardSnapshot(now: now.addingTimeInterval(-age), calendar: calendar)
        value.agenda = agenda
        value.brief = brief
        value.homeBriefing = home
        value.todayTasks = tasks.map { WatchTaskPreviewList(tasks: [], totalCount: $0) }
        return value
    }

    /// The Daily brief (`/home/brief`), which the glance must not show.
    private func brief(_ text: String, highlights: [String] = [], age: TimeInterval = 300,
                       state: String = "generated") -> WatchBriefSummary {
        WatchBriefSummary(text: text, highlights: highlights, generatedAt: now.addingTimeInterval(-age), state: state)
    }

    private func message(_ id: String, _ headline: String, highlights: [String] = [],
                         expiresIn: TimeInterval = 1_800) -> JarvisHomeBriefingWidgetData.Entry {
        .init(id: id, revision: "1", headline: headline, highlights: highlights, expiresAt: now.addingTimeInterval(expiresIn))
    }

    /// The Home briefing (`/home/briefing`) as the iPhone's store hands it over.
    private func home(_ entries: [JarvisHomeBriefingWidgetData.Entry], status: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.Status = .ok,
                      state: JarvisHomeBriefingWidgetData.State = .ready, readAge: TimeInterval = 60,
                      sentAge: TimeInterval = 60, bodies: [WatchHomeBriefing.Body] = []) -> WatchHomeBriefing {
        WatchHomeBriefing(
            section: .init(status: status, value: .init(generatedAt: now.addingTimeInterval(-readAge), state: state,
                                                        serverGeneratedAt: now.addingTimeInterval(-readAge), entries: entries)),
            bodies: bodies, sentAt: now.addingTimeInterval(-sentAge))
    }

    private func body(_ id: String, _ text: String, revision: String = "1") -> WatchHomeBriefing.Body {
        .init(id: id, revision: revision, text: text)
    }

    private func event(_ title: String, start: TimeInterval, length: TimeInterval = 1_800) -> JarvisTodayCalendarEntry {
        .init(id: title, title: title, start: now.addingTimeInterval(start), end: now.addingTimeInterval(start + length))
    }

    private func glance(health: WatchHealthSnapshot? = nil, dashboard: WatchDashboardSnapshot? = nil,
                        signedOut: Bool = false) -> WatchGlance {
        WatchGlance(health: health, dashboard: dashboard, isSignedOut: signedOut, now: now, calendar: calendar)
    }

    // MARK: Briefing

    func testBriefingIsTheHomeBriefingMessageNotTheDailyBrief() {
        let daily = brief("Daily brief: rain after lunch. Pack a coat.", highlights: ["rain"])
        let homeMessage = home([message("a", "Design review is at 09:00.", highlights: ["09:00", "Not in the headline"])])
        let value = glance(dashboard: dashboard(brief: daily, home: homeMessage))
        XCTAssertEqual(value.briefing.headline, "Design review is at 09:00.")
        XCTAssertEqual(value.briefing.highlights, ["09:00"])
        XCTAssertFalse(value.briefing.isEmpty)

        // The Daily brief alone is not the Home briefing: the glance says nothing rather than borrowing it.
        let dailyOnly = glance(dashboard: dashboard(brief: daily, agenda: nil))
        XCTAssertNil(dailyOnly.briefing.headline)
        XCTAssertTrue(dailyOnly.briefing.isEmpty)
    }

    func testHomeMessageIsShownWholeAndInServerOrder() throws {
        let long = "A very long opening sentence keeps going without a single full stop for a good while and then some more words follow until it ends. Second sentence."
        let value = glance(dashboard: dashboard(home: home([message("a", "  \(long)\n"), message("b", "Later message.")])))
        XCTAssertEqual(try XCTUnwrap(value.briefing.headline), long)
    }

    func testExpiryDismissalAndReplacementMoveOnToWhatThePhoneNowShows() {
        let two = home([message("a", "First.", expiresIn: 600), message("b", "Second.", expiresIn: 3_000)])
        XCTAssertEqual(glance(dashboard: dashboard(home: two)).briefing.headline, "First.")

        // The first message expires: the next live one is shown, in the same order the iPhone shows them.
        let later = WatchGlance(health: nil, dashboard: dashboard(home: two), isSignedOut: false,
                                now: now.addingTimeInterval(900), calendar: calendar)
        XCTAssertEqual(later.briefing.headline, "Second.")

        // Dismissed: the iPhone hands over a copy without it, and a copy with nothing left shows no message.
        let dismissed = home([message("b", "Second.", expiresIn: 3_000)], sentAge: 5)
        XCTAssertEqual(glance(dashboard: dashboard(home: dismissed)).briefing.headline, "Second.")
        let emptied = home([], state: .empty, sentAge: 5)
        let none = glance(dashboard: dashboard(home: emptied, agenda: nil))
        XCTAssertNil(none.briefing.headline)
        XCTAssertTrue(none.briefing.isEmpty)

        let allExpired = WatchGlance(health: nil, dashboard: dashboard(home: two), isSignedOut: false,
                                     now: now.addingTimeInterval(4_000), calendar: calendar)
        XCTAssertNil(allExpired.briefing.headline)
    }

    func testAnUnconfirmedOrOverdueHomeBriefingIsNeverShownAsCurrent() {
        let entries = [message("a", "Design review is next.", expiresIn: 7_200)]
        XCTAssertEqual(glance(dashboard: dashboard(home: home(entries))).briefing.headline, "Design review is next.")
        // A read two refresh intervals old, a failed read and an unreachable server may all hide a dismissal.
        XCTAssertNil(glance(dashboard: dashboard(home: home(entries, readAge: 3_700))).briefing.headline)
        XCTAssertNil(glance(dashboard: dashboard(home: home(entries, status: .error))).briefing.headline)
        XCTAssertNil(glance(dashboard: dashboard(home: home(entries, status: .offline))).briefing.headline)
        // Nothing read yet, which is also what the iPhone hands over after a sign-out or an account change.
        let unread = WatchHomeBriefing(section: .init(), sentAt: now)
        XCTAssertNil(glance(dashboard: dashboard(home: unread)).briefing.headline)
        XCTAssertNil(glance(dashboard: dashboard(home: home([message("a", "   ")]))).briefing.headline)
        XCTAssertNil(glance(dashboard: dashboard(home: home([], state: .unavailable))).briefing.headline)
    }

    func testTheNewerHandOverWinsInEitherArrivalOrderSoARefreshAfterDismissalSticks() {
        let before = home([message("a", "First."), message("b", "Second.")], sentAge: 30)
        let after = home([message("b", "Second.")], sentAge: 5)
        XCTAssertEqual(WatchHomeBriefing.newer(before, after), after)
        XCTAssertEqual(WatchHomeBriefing.newer(after, before), after)
        XCTAssertEqual(WatchHomeBriefing.newer(nil, before), before)
        XCTAssertEqual(WatchHomeBriefing.newer(before, nil), before)
        XCTAssertNil(WatchHomeBriefing.newer(nil, nil))
        // The dismissal leaves the read time alone, so only the hand-over time can tell the two apart.
        XCTAssertEqual(before.section.value?.generatedAt, after.section.value?.generatedAt)

        let kept = WatchHomeBriefing.newer(before, after)
        XCTAssertEqual(glance(dashboard: dashboard(home: kept)).briefing.headline, "Second.")
    }

    func testHomeBriefingTravelsWithTheDashboardAndAnOlderPayloadStillDecodes() throws {
        let value = dashboard(home: home([message("a", "Design review is next.", highlights: ["Design review"])]))
        let decoded = try JSONDecoder().decode(WatchDashboardSnapshot.self, from: JSONEncoder().encode(value))
        XCTAssertEqual(decoded, value)

        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        object.removeValue(forKey: "homeBriefing")
        let older = try JSONDecoder().decode(WatchDashboardSnapshot.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertNil(older.homeBriefing)
        XCTAssertNil(glance(dashboard: older).briefing.headline)
    }

    func testTheWireLimitDropsLaterMessagesBeforeTheCurrentOne() throws {
        let many = (0..<400).map { message("m\($0)", String(repeating: "Long headline. ", count: 12), expiresIn: 1_800 + Double($0)) }
        var value = dashboard(home: home(many, bodies: many.map { body($0.id, String(repeating: "é", count: 400)) }))
        value.agenda = []
        let bounded = try value.bounded()
        let kept = try XCTUnwrap(bounded.homeBriefing?.section.value?.entries)
        XCTAssertFalse(kept.isEmpty)
        XCTAssertEqual(kept.first?.id, "m0")
        XCTAssertLessThan(kept.count, many.count)
        XCTAssertLessThanOrEqual(try JSONEncoder().encode(bounded).count, WatchLimits.payloadBytes)
        // A message that is dropped takes its text with it, and the first message keeps its text.
        let texts = try XCTUnwrap(bounded.homeBriefing?.bodies)
        XCTAssertEqual(Set(texts.map(\.id)), Set(kept.map(\.id)))
        XCTAssertTrue(texts.contains { $0.id == "m0" })
    }

    // MARK: Home message page

    func testTheTapOpensTheHomeMessageWithItsFullTextNotTheDailyBrief() throws {
        let daily = brief("Daily brief: rain after lunch. Pack a coat.", highlights: ["rain"])
        let text = "Your design review starts at 09:00 in the studio. Bring last week's notes."
        let briefing = home([message("a", "Design review is at 09:00.", highlights: ["09:00", "notes"])],
                            bodies: [body("a", "  \(text)\n")])
        let value = dashboard(brief: daily, home: briefing)

        let page = try XCTUnwrap(value.homeBriefing).page(opened: nil, now: now)
        guard case .current(let shown) = page else { return XCTFail("Expected the current message, got \(page)") }
        XCTAssertEqual(shown.headline, "Design review is at 09:00.")
        XCTAssertEqual(shown.body, text)
        XCTAssertFalse(shown.body?.contains("rain") ?? true)
        // The page is the one the glance's headline came from.
        XCTAssertEqual(glance(dashboard: value).briefing.headline, shown.headline)
        // Highlights are accented where they occur, by the iPhone card's rule.
        XCTAssertEqual(shown.runs.headline.filter(\.isAccent).map(\.text), ["09:00"])
        XCTAssertEqual(shown.runs.body.filter(\.isAccent).map(\.text), ["notes"])
    }

    func testTextIsPairedOnlyWithTheRevisionItBelongsToAndAnEmptyTextIsNone() throws {
        let briefing = home([message("a", "First."), message("b", "Second.")],
                            bodies: [body("a", "Old text.", revision: "0"), body("b", "   ")])
        guard case .current(let first) = briefing.page(opened: nil, now: now) else { return XCTFail("Expected a message") }
        XCTAssertNil(first.body, "text of another revision is never shown")
        guard case .current(let second) = briefing.page(opened: .init(id: "b", revision: "1"), now: now) else {
            return XCTFail("Expected a message")
        }
        XCTAssertNil(second.body)
    }

    func testAMessageThatChangesWhileThePageIsOpenIsNeverShownAsTheOneThatWasOpened() throws {
        let opened = JarvisHomeBriefingRef(id: "a", revision: "1")
        let before = home([message("a", "First."), message("b", "Second.")],
                          bodies: [body("a", "First text."), body("b", "Second text.")])
        guard case .current(let same) = before.page(opened: opened, now: now) else { return XCTFail("Expected a message") }
        XCTAssertEqual(same.body, "First text.")

        // The iPhone hands over a copy without it: dismissed or replaced. The page says so and shows what is current.
        let dismissed = home([message("b", "Second.")], sentAge: 5, bodies: [body("b", "Second text.")])
        guard case .gone(let current) = dismissed.page(opened: opened, now: now) else { return XCTFail("Expected a gone message") }
        XCTAssertEqual(current?.headline, "Second.")
        XCTAssertEqual(current?.body, "Second text.")

        // Dismissed with nothing left: nothing is shown as current.
        let emptied = home([], state: .empty, sentAge: 5)
        XCTAssertEqual(emptied.page(opened: opened, now: now), .gone(current: nil))
        XCTAssertEqual(emptied.page(opened: nil, now: now), .empty)

        // The message expires while the next one is still live: the page does not claim the first is current.
        let expiring = home([message("a", "First.", expiresIn: 600), message("b", "Second.", expiresIn: 3_000)],
                            bodies: [body("a", "First text."), body("b", "Second text.")])
        guard case .gone(let next) = expiring.page(opened: opened, now: now.addingTimeInterval(900)) else {
            return XCTFail("Expected an expired message")
        }
        XCTAssertEqual(next?.headline, "Second.")
        // A message that is still live stays on the page even when an earlier one has expired.
        guard case .current(let kept) = expiring.page(opened: .init(id: "b", revision: "1"), now: now.addingTimeInterval(900)) else {
            return XCTFail("Expected the pinned message")
        }
        XCTAssertEqual(kept.body, "Second text.")

        // A new revision of the same message is shown and said to be the latest version.
        let revised = JarvisHomeBriefingWidgetData.Entry(
            id: "a", revision: "2", headline: "First, revised.", highlights: [], expiresAt: now.addingTimeInterval(1_800))
        let voted = home([revised], sentAge: 5, bodies: [body("a", "Revised text.", revision: "2")])
        guard case .revised(let latest) = voted.page(opened: opened, now: now) else { return XCTFail("Expected a revision") }
        XCTAssertEqual(latest.body, "Revised text.")
    }

    func testThePageClaimsNothingFromAnOverdueFailedOrUnreadBriefing() {
        let entries = [message("a", "Design review is next.", expiresIn: 7_200)]
        let opened = JarvisHomeBriefingRef(id: "a", revision: "1")
        for briefing in [
            home(entries, readAge: 3_700), home(entries, status: .error), home(entries, status: .offline),
            WatchHomeBriefing(section: .init(), sentAt: now),
        ] {
            XCTAssertEqual(briefing.page(opened: opened, now: now), .notCurrent)
            XCTAssertEqual(briefing.page(opened: nil, now: now), .notCurrent)
        }
        // A server that cannot say, and a message with no visible text, are not an empty briefing either.
        XCTAssertEqual(home([], state: .unavailable).page(opened: nil, now: now), .notCurrent)
        XCTAssertEqual(home([message("a", "   ")]).page(opened: nil, now: now), .notCurrent)
    }

    func testTheFullTextTravelsWithTheDashboardAndAnOlderCopyWithoutItStillDecodes() throws {
        let value = dashboard(home: home([message("a", "Design review is next.")], bodies: [body("a", "Full text.")]))
        let decoded = try JSONDecoder().decode(WatchDashboardSnapshot.self, from: JSONEncoder().encode(value))
        XCTAssertEqual(decoded.homeBriefing?.bodies, [body("a", "Full text.")])

        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        var briefing = try XCTUnwrap(object["homeBriefing"] as? [String: Any])
        briefing.removeValue(forKey: "bodies")
        object["homeBriefing"] = briefing
        let older = try JSONDecoder().decode(WatchDashboardSnapshot.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertEqual(older.homeBriefing?.bodies, [])
        guard case .current(let shown) = try XCTUnwrap(older.homeBriefing).page(opened: nil, now: now) else {
            return XCTFail("Expected a message")
        }
        XCTAssertNil(shown.body, "a copy without text opens the headline and says the full message is on the iPhone")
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

    func testTaskCountIsTheNewestCurrentReadingAndNeverGoesNegative() throws {
        let dashboardNewer = try XCTUnwrap(glance(health: health(tasks: 9), dashboard: dashboard(tasks: 3)).tasks)
        XCTAssertEqual(dashboardNewer.open, 3)
        XCTAssertTrue(dashboardNewer.isCurrent)

        // A task completed on the Watch refreshes one snapshot first; the older reading must not win just for being the dashboard's.
        let healthNewer = glance(health: health(age: 30, tasks: 2), dashboard: dashboard(age: 600, tasks: 3))
        XCTAssertEqual(healthNewer.tasks?.open, 2)
        XCTAssertEqual(healthNewer.tasks?.isCurrent, true)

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
                           dashboard: dashboard(brief: brief("Review at 09:00."), home: home([message("a", "Review at 09:00.")]),
                                                agenda: [event("Review", start: 600)], tasks: 4),
                           signedOut: true)
        XCTAssertEqual(value.session, .signedOut)
        XCTAssertNil(value.steps)
        XCTAssertNil(value.tasks)
        XCTAssertNil(value.briefing.headline)
        XCTAssertTrue(value.briefing.isEmpty)
        XCTAssertEqual(glance().session, .signedIn)
    }

    func testStaleDataIsMarkedOnlyForWhatIsShown() {
        XCTAssertFalse(glance(health: health(), dashboard: dashboard(home: home([message("a", "Rain.")]), agenda: [])).hasStaleData)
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

        XCTAssertEqual(WatchBatteryStatus(level: 0.78, isCharging: false)?.symbolName, "battery.75")
        XCTAssertEqual(WatchBatteryStatus(level: 0.05, isCharging: false)?.symbolName, "battery.0")
        XCTAssertEqual(WatchBatteryStatus(level: 0.05, isCharging: true)?.symbolName, "battery.100.bolt")
        XCTAssertEqual(WatchBatteryStatus(level: 0.78, isCharging: true)?.spokenDescription, "Battery 78 percent, charging")
    }

    func testOrbMovesOnlyWhileTheWatchIsInUseAndTheGlanceIsInView() {
        func orb(active: Bool = true, onScreen: Bool = true, dim: Bool = false, reduce: Bool = false,
                 lowPower: Bool = false) -> WatchGlanceMotion.Orb {
            WatchGlanceMotion.orb(isSceneActive: active, isOnScreen: onScreen, isLuminanceReduced: dim,
                                  reduceMotion: reduce, isLowPowerMode: lowPower)
        }
        XCTAssertEqual(orb(), .live)
        XCTAssertEqual(orb(active: false), .still)
        XCTAssertEqual(orb(onScreen: false), .still)
        XCTAssertEqual(orb(dim: true), .still)
        XCTAssertEqual(orb(reduce: true), .still)
        XCTAssertEqual(orb(lowPower: true), .still)
    }

    func testDimmedGlanceHidesPersonalTextButKeepsTheCounts() {
        XCTAssertEqual(WatchGlancePrivacy.visibility(isLuminanceReduced: false),
                       .init(showsBriefing: true, showsCounts: true))
        XCTAssertEqual(WatchGlancePrivacy.visibility(isLuminanceReduced: true),
                       .init(showsBriefing: false, showsCounts: true))
    }

    // MARK: Navigation

    func testProposalOpensChatHealthTasksAndTheHomeMessageAndAHostCanChangeEachPart() {
        let proposal = WatchGlanceConfiguration.proposal
        XCTAssertEqual(proposal.orb.route(voiceActive: true), .chat)
        XCTAssertEqual(proposal.orb.route(voiceActive: false), .startChat)
        XCTAssertEqual(proposal.steps.route(voiceActive: false), .health)
        XCTAssertEqual(proposal.tasks.route(voiceActive: false), .tasks)
        // The briefing opens the message the glance shows, never the Daily-brief page, which stays selectable.
        XCTAssertEqual(proposal.briefing.route(voiceActive: false), .homeMessage)
        XCTAssertEqual(WatchGlanceConfiguration.Destination.brief.route(voiceActive: false), .brief)

        var changed = proposal
        changed.briefing = .agenda
        changed.steps = .off
        XCTAssertEqual(changed.briefing.route(voiceActive: false), .agenda)
        XCTAssertNil(changed.steps.route(voiceActive: false))
        XCTAssertEqual(changed.tasks, proposal.tasks)
    }
}
