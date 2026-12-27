import XCTest
@testable import JarvisCore

final class HealthOverviewTests: XCTestCase {
    func testChartGoalsAreOnlyWhatSettingsSavedAndFollowChanges() throws {
        let suite = "health-goals-\(UUID().uuidString)"
        let store = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        XCTAssertEqual(JarvisHealthGoals.load(from: store), JarvisHealthGoals(), "unset has no invented goal")
        JarvisHealthGoals(carbsGrams: 180).save(to: store)
        XCTAssertEqual(JarvisHealthGoals.load(from: store), JarvisHealthGoals(carbsGrams: 180))
        JarvisHealthGoals(fatGrams: 55).save(to: store)
        XCTAssertEqual(JarvisHealthGoals.load(from: store), JarvisHealthGoals(fatGrams: 55), "a cleared goal is removed")
        store.set(8.0, forKey: "jarvis.health.goal.sleepHours")
        XCTAssertNil(JarvisHealthGoals.load(from: store).sleepHours, "an old device sleep goal is not read")
    }

    func testSleepGoalFractionNeverDividesByZero() {
        XCTAssertEqual(JarvisSleepGoal.fraction(total: 4, goal: 8), 0.5)
        XCTAssertEqual(JarvisSleepGoal.fraction(total: 4, goal: 0), 1)
        XCTAssertEqual(JarvisSleepGoal.fraction(total: 4, goal: nil), 0)
    }

    func testWeeklyPaceOwesNothingOnTheFirstDayAndNeedsATargetAndData() {
        // Monday: nothing is owed yet, even with no steps so far today.
        XCTAssertEqual(JarvisHealthWeek.dayNumber("2026-12-07"), 1)
        XCTAssertEqual(JarvisHealthPace.weekly(done: 0, target: 42_000, dayNumber: 1, hasData: true), .onPace)
        // Friday: four finished days owe 4/7 of the week.
        XCTAssertEqual(JarvisHealthPace.weekly(done: 20_000, target: 42_000, dayNumber: 5, hasData: true), .behind(4_000))
        XCTAssertEqual(JarvisHealthPace.weekly(done: 42_000, target: 42_000, dayNumber: 5, hasData: true), .reached)
        XCTAssertNil(JarvisHealthPace.weekly(done: 20_000, target: nil, dayNumber: 5, hasData: true), "no goal, no status")
        XCTAssertEqual(JarvisHealthPace.weekly(done: 0, target: 42_000, dayNumber: 5, hasData: false), .notLogged)
        XCTAssertEqual(JarvisHealthWeek.loggedDays(["2026-12-07", "2026-12-09", "2026-12-14"], today: "2026-12-11").logged, 2)
        XCTAssertEqual(JarvisHealthWeek.loggedDays([], today: "2026-12-11").of, 5)
    }

    func testGoalPaceNeedsReadingsAndAGoalAndSaysWhenTheReadingIsOld() throws {
        typealias Reading = JarvisGoalPace.Reading
        XCTAssertNil(JarvisGoalPace(readings: [], goal: 80, today: "2026-12-11"))
        let readings = [Reading(day: "2026-11-01", value: 90), Reading(day: "2026-11-15", value: 88),
                        Reading(day: "2026-11-29", value: 86)]
        let noGoal = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: nil, today: "2026-12-01"))
        XCTAssertNil(noGoal.pace)
        XCTAssertNil(noGoal.weeksToGoal)
        XCTAssertEqual(try XCTUnwrap(noGoal.weeklyRate), -1, accuracy: 0.0001)
        XCTAssertFalse(noGoal.isStale)

        let toGoal = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 82, today: "2026-12-01"))
        XCTAssertEqual(try XCTUnwrap(toGoal.weeksToGoal), 4, accuracy: 0.0001)
        XCTAssertEqual(toGoal.pace, .onPace)

        let old = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 82, today: "2026-12-11"))
        XCTAssertEqual(old.daysSinceReading, 12)
        XCTAssertTrue(old.isStale)
        XCTAssertEqual(old.pace, .behind(4), "a stale reading cannot be on pace")

        let reached = try XCTUnwrap(JarvisGoalPace(readings: readings, goal: 87, today: "2026-12-01"))
        XCTAssertEqual(reached.pace, .reached)
        XCTAssertEqual(reached.weeksToGoal, 0)
    }

    func testTrackAndSleepWeekStayEmptyWithoutData() throws {
        XCTAssertEqual(try XCTUnwrap(JarvisTrackPosition.toGoal(start: 20, current: 17, goal: 14)).fraction, 0.5, accuracy: 0.0001)
        XCTAssertNil(JarvisTrackPosition.toGoal(start: 14, current: 14, goal: 14))
        XCTAssertNil(JarvisTrackPosition.range([16], current: 16))

        let empty = JarvisSleepWeek(hours: [:], today: "2026-12-11", target: nil)
        XCTAssertNil(empty.average)
        XCTAssertNil(empty.pace)
        XCTAssertEqual(JarvisSleepWeek(hours: [:], today: "2026-12-11", target: 7.5).pace, .notLogged)
        let week = JarvisSleepWeek(hours: ["2026-12-08": 7, "2026-12-10": 6, "2026-12-12": 9], today: "2026-12-11", target: 7)
        XCTAssertEqual(week.loggedNights, 2, "a night still to come is not counted")
        XCTAssertEqual(week.lastNightDay, "2026-12-10")
        XCTAssertEqual(week.pace, .behind(0.5))
    }

    func testCalendarWindowsIncludeTodayAndClipWeeksAtBothEnds() throws {
        let today = "2026-12-11"
        let windows = try JarvisHealthSpan.allCases.map { try XCTUnwrap(JarvisHealthWindow(span: $0, today: today)) }
        XCTAssertEqual(windows.map(\.start), [today, "2026-12-07", "2026-12-01", "2026-01-01"])
        let values = ["2026-12-09": 8_000.0, "2026-12-10": 6_000.0, today: 500.0, "2026-11-30": 9_000.0]
        XCTAssertEqual(windows[0].recorded(values), [today: 500])
        let weeks = windows[2].buckets(.week)
        XCTAssertEqual(weeks.map(\.dayCount), [6, 5])
        XCTAssertEqual(weeks.map(\.start), ["2026-12-01", "2026-12-07"])
        XCTAssertEqual(weeks.map(windows[2].isInProgress), [false, true])
        XCTAssertNil(JarvisHealthBuckets.average(values, in: weeks[0]))
        XCTAssertEqual(JarvisHealthBuckets.total(values, in: weeks[1]), 14_500)
        XCTAssertNil(JarvisHealthWindow(span: .month, today: "2026-02-29"))
    }

    func testHealthSelectionReopensAgainstTheCurrentCopenhagenDay() throws {
        let saved = JarvisHealthSpan.year.rawValue
        let span = try XCTUnwrap(JarvisHealthSpan(rawValue: saved))
        let leap = try XCTUnwrap(JarvisHealthWindow(span: span, today: "2024-12-31"))
        XCTAssertEqual(leap.dayCount, 366)
        XCTAssertTrue(leap.contains("2024-02-29"))
        XCTAssertEqual(leap.buckets(.week).map(\.dayCount).reduce(0, +), 366)
        XCTAssertEqual(JarvisHealthWindow(span: span, today: "2025-01-01")?.days, ["2025-01-01"])
        for stamp in ["2024-03-31T21:59:00Z", "2024-10-27T22:59:00Z"] {
            let time = try XCTUnwrap(ISO8601DateFormatter().date(from: stamp))
            let sunday = JarvisHealthPeriod.make(.today, now: time).endDate
            let monday = JarvisHealthPeriod.make(.today, now: time.addingTimeInterval(60)).endDate
            XCTAssertEqual(JarvisHealthWindow(span: .week, today: sunday)?.dayCount, 7)
            XCTAssertEqual(JarvisHealthWindow(span: .week, today: monday)?.days, [monday])
        }
    }

    func testCalendarTrainingWeeksMatchTheWindow() throws {
        let window = try XCTUnwrap(JarvisHealthWindow(span: .month, today: "2026-12-11"))
        let weeks = JarvisTrainingWeeks.weeks(entries: [
            JarvisTrainingEntry(day: "2026-12-01", kind: .gym, minutes: 50),
            JarvisTrainingEntry(day: "2026-12-04", kind: .run, minutes: 30),
            JarvisTrainingEntry(day: "2026-12-07", kind: .gym, minutes: 45),
            JarvisTrainingEntry(day: "2026-11-27", kind: .gym, minutes: 60),
        ], window: window, gymTarget: 1, runTarget: 1)
        XCTAssertEqual(weeks.map(\.weekStart), ["2026-12-01", "2026-12-07"])
        XCTAssertEqual(weeks.map(\.gym), [1, 1])
        XCTAssertEqual(weeks.map(\.runs), [1, 0])
        XCTAssertEqual(weeks.map(\.isOnTarget), [true, false])
        XCTAssertEqual(weeks.map(\.isCurrent), [false, true])
    }

    func testAReadStillRunningOrCancelledOrDroppedIsLoadingAndOnlyAnUnreachableServerIsOffline() throws {
        let stored = JarvisHealthStoredRead(items: [["day": .string("2026-01-05")]], hasMore: false, freshness: nil)
        // No value and no error: the read was cancelled, or an upload invalidated its cache entry while it ran.
        XCTAssertNil(JarvisHealthRead.answered(JarvisHealthAnswer(value: nil, error: nil), previous: nil))
        XCTAssertNil(JarvisHealthRead.answered(JarvisHealthAnswer(value: nil, error: CancellationError()), previous: nil))
        XCTAssertEqual(JarvisHealthRead.pending(previous: nil).state, .loading)
        XCTAssertNil(JarvisHealthRead.pending(previous: nil).failure)

        func failed(_ error: Error) throws -> JarvisHealthRead {
            try XCTUnwrap(JarvisHealthRead.answered(JarvisHealthAnswer(value: nil, error: error), previous: nil))
        }
        XCTAssertEqual(try failed(JarvisClientError.networkFailure).state, .offline)
        for slowOrBusy: JarvisClientError in [.timedOut, .serviceUnavailable, .rateLimited(retryAfter: nil)] {
            XCTAssertEqual(try failed(slowOrBusy).state, .failed, "\(slowOrBusy) reached the server, so it is not offline")
        }

        // A cached value whose refresh failed stays on screen, marked stale, with the failure beside it.
        let cached = try XCTUnwrap(JarvisHealthRead.answered(
            JarvisHealthAnswer(value: stored, error: JarvisClientError.timedOut), previous: nil))
        XCTAssertEqual(cached.state, .available)
        XCTAssertTrue(cached.isStale)
        XCTAssertEqual(cached.failure, .failed)
    }

    func testCachedRowsShowFirstAndAFailedRecentWorkoutPartNeverEmptiesTheWeek() throws {
        let recentRow: [String: JSONValue] = ["workout_date": .string("2026-01-05")]
        let olderRow: [String: JSONValue] = ["workout_date": .string("2025-06-02")]
        // The cache paints at once; while this load runs the rows stay, waiting to be replaced, never failed.
        let fromCache = try XCTUnwrap(JarvisHealthRead.answered(
            JarvisHealthAnswer(value: JarvisHealthStoredRead(items: [olderRow, recentRow], hasMore: false, freshness: nil),
                               error: nil),
            previous: nil))
        XCTAssertFalse(fromCache.awaitingRefresh)
        let waiting = JarvisHealthRead.pending(previous: fromCache)
        XCTAssertEqual(waiting.items, [olderRow, recentRow])
        XCTAssertTrue(waiting.awaitingRefresh)
        XCTAssertNil(waiting.failure)

        let recentFailed = JarvisHealthRead(error: JarvisClientError.networkFailure, previous: nil)
        let olderArrived = JarvisHealthRead(items: [olderRow])
        let kept = JarvisHealthRead.joined(newest: recentFailed, older: olderArrived, previous: waiting)
        XCTAssertEqual(kept.items, [olderRow, recentRow], "the rows on screen stay")
        XCTAssertTrue(kept.isStale)
        XCTAssertEqual(kept.failure, .offline)
        let nothingShown = JarvisHealthRead.joined(newest: recentFailed, older: olderArrived)
        XCTAssertTrue(nothingShown.items.isEmpty, "older rows alone would read as a week with zero sessions")
        XCTAssertEqual(nothingShown.state, .offline)
        // The cache holds only the older range: the recent part is still loading, so the older rows do not stand alone.
        let recentLoading = JarvisHealthRead.joined(newest: .loading, older: olderArrived)
        XCTAssertEqual(recentLoading.state, .loading)
        XCTAssertTrue(recentLoading.items.isEmpty)
        XCTAssertEqual(JarvisHealthRead.joined(newest: .loading, older: olderArrived, previous: waiting).items,
                       [olderRow, recentRow], "the rows on screen stay while the recent part loads")

        // The recent part arrives and the year fails: the recent rows are current and the read is partial, not stale.
        let partial = JarvisHealthRead.joined(newest: JarvisHealthRead(items: [recentRow]),
                                              older: JarvisHealthRead(error: JarvisClientError.timedOut, previous: nil))
        XCTAssertEqual(partial.items, [recentRow])
        XCTAssertEqual(partial.state, .available)
        XCTAssertTrue(partial.isShortHistory)
        XCTAssertTrue(JarvisHealthRead.joined(newest: JarvisHealthRead(items: [recentRow]), older: .loading).isShortHistory)
        XCTAssertEqual(partial.failure, .failed)
        XCTAssertFalse(partial.isStale)
    }

    func testMealEstimateReadsBothAnswersAndRefusesAnythingElse() throws {
        let body = Data(#"{"status":"estimated","estimate":{"name":"Rice and beans","mealType":"lunch","energyKcal":640,"proteinGrams":24.5,"carbsGrams":82,"fatGrams":18,"fiberGrams":9,"confidence":"estimate","captureMethod":"photo_estimate"}}"#.utf8)
        guard case .estimated(let estimate) = try JarvisMealEstimateOutcome.parse(body) else { return XCTFail("no estimate") }
        XCTAssertEqual(estimate.name, "Rice and beans")
        XCTAssertEqual(estimate.proteinGrams, 24.5)
        XCTAssertEqual(try JarvisMealEstimateOutcome.parse(Data(#"{"status":"could_not_estimate"}"#.utf8)), .couldNotEstimate)
        XCTAssertThrowsError(try JarvisMealEstimateOutcome.parse(Data(#"{"status":"estimated"}"#.utf8)))
        XCTAssertEqual(JarvisMealEstimateFailure(JarvisClientError.rateLimited(retryAfter: nil)), .busy)
        XCTAssertEqual(JarvisMealEstimateFailure(JarvisClientError.networkFailure), .offline)
        XCTAssertEqual(JarvisMealEstimateFailure(JarvisClientError.timedOut), .timedOut)
    }

    func testCorrectedEstimateSavesAsAPhotoEstimateWithOneKey() throws {
        let estimate = JarvisMealPhotoEstimate(name: " Rice and beans ", mealType: "lunch", energyKcal: 640, proteinGrams: 24.5,
                                               carbsGrams: 82, fatGrams: 18, fiberGrams: 9)
        let key = UUID()
        var draft = JarvisMealEstimateDraft(estimate: estimate, takenAt: Date(timeIntervalSince1970: 1_800_000_000), idempotencyKey: key)
        XCTAssertEqual(draft.protein, "24.5")
        XCTAssertEqual(draft.energy, "640")
        draft.set(.energy, "700,5")
        draft.set(.fiber, "")
        draft.mealType = "dinner"
        let meal = try XCTUnwrap(draft.meal())
        XCTAssertEqual(meal, draft.meal(), "a retry sends the identical body")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(meal)) as? [String: Any])
        XCTAssertEqual(json["captureMethod"] as? String, "photo_estimate")
        XCTAssertEqual(json["confidence"] as? String, "estimate")
        XCTAssertEqual(json["name"] as? String, "Rice and beans")
        XCTAssertEqual(json["mealType"] as? String, "dinner")
        XCTAssertEqual(json["energyKcal"] as? Double, 700.5)
        XCTAssertEqual(json["carbsGrams"] as? Double, 82)
        XCTAssertNil(json["fiberGrams"], "a blank macro is unknown, not zero")
        XCTAssertEqual((json["idempotencyKey"] as? String).flatMap(UUID.init(uuidString:)), key)
        draft.set(.energy, "0")
        XCTAssertEqual(draft.invalidFields, [.energy])
        XCTAssertNil(draft.meal())
        // A plain Log meal still sends only its own fields.
        let plain = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(JarvisManualMeal(energyKcal: 500))) as? [String: Any])
        XCTAssertEqual(Set(plain.keys), ["idempotencyKey", "occurredAt", "energyKcal"])
    }

    func testMergedDayTotalsNeverUploadRawSamplesBesideThem() {
        let day = JarvisHealthSyncWindow.calendar.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
        func sample(_ id: String, _ metric: String, _ value: Double, total: Bool) -> JarvisHealthSample {
            JarvisHealthSample(id: id, metric: metric, unit: "kcal", start: day, end: day.addingTimeInterval(3_600),
                               value: value, aggregation: total ? .dailyTotal : nil)
        }
        let batch = JarvisHealthSyncBatch(
            samples: [sample("raw-basal", "basal_energy_burned", 70, total: false),
                      sample("basal-day", "basal_energy_burned", 0, total: true),
                      sample("raw-active", "active_energy_burned", 30, total: false),
                      sample("raw-heart", "heart_rate", 60, total: false)],
            sleep: [], workouts: [], readTypes: ["basal_energy_burned"], deniedOrUnreadTypes: [],
            windowStart: day, windowEnd: day.addingTimeInterval(3_600)
        )
        let sent = JarvisHealthSyncRequest.requests(for: batch, anchor: nil).flatMap(\.samples)
        XCTAssertEqual(sent.map(\.id), ["basal-day", "raw-heart"])
    }

    func testForegroundEnergyRefreshSendsEachChangedDayTotal() {
        let day = JarvisHealthSyncWindow.calendar.startOfDay(for: Date(timeIntervalSince1970: 1_800_000_000))
        func total(_ metric: String, _ value: Double, at seconds: TimeInterval, start: Date? = nil) -> JarvisHealthSample {
            JarvisHealthSample(id: "\(metric)-day", metric: metric, unit: "kcal", start: start ?? day,
                               end: day.addingTimeInterval(seconds), value: value, aggregation: .dailyTotal)
        }
        var uploads = JarvisHealthDailyTotalUploads()
        let first = [total("active_energy_burned", 0, at: 100), total("basal_energy_burned", 900, at: 100)]
        XCTAssertEqual(uploads.pending(first, day: day), first, "zero is a total")
        uploads.record(first)
        XCTAssertEqual(uploads.pending(first, day: day), [], "unchanged totals are not sent again")
        XCTAssertEqual(uploads.pending([], day: day), [], "a missing reading sends nothing, never zero")

        let later = total("basal_energy_burned", 950, at: 200)
        XCTAssertEqual(uploads.pending([first[0], later], day: day), [later], "the new total replaces the prior one")
        uploads.record([later])
        uploads.record([first[1]])
        XCTAssertEqual(uploads.pending([later], day: day), [], "an older refresh cannot undo the newer total")
        let yesterday = total("basal_energy_burned", 1_800, at: 0, start: day.addingTimeInterval(-86_400))
        XCTAssertEqual(uploads.pending([yesterday], day: day), [])
    }

    func testTodayEnergyUsesTheServerBudgetAndNeverGuessesAMissingPart() throws {
        let budget = try JSONDecoder().decode(JarvisTodayNutritionBudget.self, from: Data(#"""
        {"localDate":"2026-12-11","kcal":{"restingKcal":1800,"activeKcal":500,"deficitKcal":300,"eatenKcal":2100,"allowanceKcal":2000}}
        """#.utf8))
        func burn(_ json: String) throws -> JarvisHealthProgress.TodayBurn {
            try JSONDecoder().decode(JarvisHealthProgress.TodayBurn.self, from: Data(json.utf8))
        }
        let energy = JarvisDailyEnergy(calories: budget.kcal, burn: try burn(
            #"{"restingKcal":900,"activeKcal":500,"totalKcal":1400,"restingAsOf":"2026-12-11T11:00:00Z"}"#))
        XCTAssertEqual(energy.burned, 1_400, "recorded resting plus active, not the resting target")
        XCTAssertEqual(energy.restingTarget, 1_800)
        XCTAssertEqual(energy.left, -100, "full-day resting target + active - deficit - eaten, not clamped")

        let activeOnly = JarvisDailyEnergy(calories: budget.kcal, burn: try burn(#"{"activeKcal":0}"#))
        XCTAssertEqual(activeOnly.activeBurned, 0)
        XCTAssertNil(activeOnly.restingBurned, "the target never stands in for recorded resting energy")
        XCTAssertNil(activeOnly.burned)

        let older = JarvisDailyEnergy(calories: budget.kcal, burn: nil)
        XCTAssertNil(older.activeBurned)
        XCTAssertNil(older.burned)
        XCTAssertEqual(older.budgetActive, 500)
    }

    func testTodayCalorieBudgetComesFromProgressAndFallsBackToTheBudgetRead() throws {
        let progress = try JSONDecoder().decode(JarvisHealthProgress.self, from: Data(#"""
        {"date":"2026-12-11","days":[],"previousDays":[],"summaries":{},
         "todayBudget":{"kcal":{"state":"ready","reasons":[],"allowanceKcal":2100},
                        "protein":{"targetGrams":null,"eatenKnownGrams":null,"unknownProteinMeals":0}},
         "targets":{"proteinGrams":null,"steps":null,"sleepHours":null}}
        """#.utf8))
        let budget = try JSONDecoder().decode(JarvisTodayNutritionBudget.self, from: Data(#"""
        {"localDate":"2026-12-11","kcal":{"allowanceKcal":2000}}
        """#.utf8))
        func allowance(failed: Bool, _ budget: JarvisTodayNutritionBudget?, _ today: String = "2026-12-11") -> Double? {
            JarvisDailyEnergy.calories(progress: progress, progressFailed: failed, budget: budget, today: today)?
                .allowanceKcal
        }
        XCTAssertEqual(allowance(failed: false, budget), 2_100)
        XCTAssertEqual(allowance(failed: true, budget), 2_000, "a current budget read beats stale progress")
        XCTAssertEqual(allowance(failed: true, nil), 2_100)
        XCTAssertNil(allowance(failed: false, budget, "2026-12-12"), "another day's figures are not today's")
    }

    func testAnExtendedNightIsResentWholeInOneRequestAcrossDaylightSaving() throws {
        let calendar = JarvisHealthSyncWindow.calendar
        // An ordinary night, then the nights the clocks go forward and back: elapsed hours differ, nothing is lost.
        for (month, dayOfMonth, hours) in [(12, 11, 7.5), (3, 29, 6.5), (10, 25, 8.5)] {
            let morning = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: month, day: dayOfMonth)))
            func at(_ hour: Int, _ minute: Int = 0, daysLater: Int = 0) throws -> Date {
                let day = try XCTUnwrap(calendar.date(byAdding: .day, value: daysLater, to: morning))
                return try XCTUnwrap(calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day))
            }
            func segment(_ id: String, _ stage: String, _ start: Date, _ end: Date) -> JarvisHealthSleepSegment {
                JarvisHealthSleepSegment(id: id, stage: stage, start: start, end: end)
            }
            let night = [
                segment("evening", "core", try at(23, daysLater: -1), try at(23, 45, daysLater: -1)),
                segment("midnight", "deep", try at(23, 45, daysLater: -1), try at(1)),
                segment("morning", "rem", try at(1), try at(6)),
            ]
            let nap = segment("nap", "asleep", try at(13, daysLater: -1), try at(14, daysLater: -1))
            let extended = night + [segment("extension", "core", try at(6), try at(6, 30))]
            // The night ends on the oldest day of the 30-day window, read again by a later sync.
            let now = try at(12, daysLater: 29)
            let readFrom = JarvisHealthSyncWindow.sleepQueryStart(anchor: now, now: now)
            XCTAssertEqual(readFrom, try at(18, daysLater: -1), "an anchor of today still reads the first day's evening")
            XCTAssertEqual(JarvisHealthSyncWindow.sleepQueryStart(anchor: nil, now: now), readFrom)
            XCTAssertEqual(JarvisHealthSyncWindow.sleepQueryStart(anchor: try at(7, daysLater: -10), now: now),
                           try at(18, daysLater: -11), "an older anchor reads further back")
            for read in [night, extended] {
                let batch = JarvisHealthSyncBatch(
                    samples: [], sleep: ([nap] + read).filter { $0.end > readFrom && $0.start < now }, workouts: [],
                    readTypes: ["sleep_analysis"], deniedOrUnreadTypes: [], windowStart: readFrom, windowEnd: now)
                let requests = JarvisHealthSyncRequest.requests(for: batch, anchor: nil)
                XCTAssertEqual(requests.map { $0.sleep.map(\.id) }, [read.map(\.id)])
            }
            let asleep = extended.reduce(0) { $0 + $1.end.timeIntervalSince($1.start) } / 3_600
            XCTAssertEqual(asleep, hours, accuracy: 0.001)

            // A night already read back to the evening keeps its own request beside the previous day's nap.
            let both = JarvisHealthSyncBatch(
                samples: [], sleep: extended + [nap], workouts: [], readTypes: ["sleep_analysis"],
                deniedOrUnreadTypes: [], windowStart: readFrom, windowEnd: now)
            XCTAssertEqual(JarvisHealthSyncRequest.requests(for: both, anchor: nil).map { $0.sleep.map(\.id) },
                           [["nap"], extended.map(\.id)])

            // Another source sleeping past 18:00 must not pull this source's afternoon away from its night.
            func sourced(_ id: String, _ start: Date, _ end: Date, _ source: String) -> JarvisHealthSleepSegment {
                JarvisHealthSleepSegment(id: id, stage: "asleep", start: start, end: end, source: source)
            }
            let sources = JarvisHealthSyncBatch(
                samples: [], sleep: [sourced("night", try at(23, daysLater: -1), try at(6), "Watch"),
                                     sourced("watch-nap", try at(16), try at(17), "Watch"),
                                     sourced("phone-nap", try at(16, 30), try at(18, 30), "Phone")],
                workouts: [], readTypes: ["sleep_analysis"], deniedOrUnreadTypes: [], windowStart: readFrom, windowEnd: now)
            XCTAssertEqual(JarvisHealthSyncRequest.requests(for: sources, anchor: nil).map { $0.sleep.map(\.id) },
                           [["night", "watch-nap"], ["phone-nap"]])
        }
    }

    func testProteinFallsBackToLoadedMealsAndSaysWhenSomeAreUnknown() {
        let protein = JarvisDailyProtein(progress: nil, fallbackTarget: 130, fallbackMeals: [40, nil, 25])
        XCTAssertEqual(protein.eaten, 65)
        XCTAssertEqual(protein.unknownMeals, 1)
        XCTAssertEqual(protein.left, 65)
        let unread = JarvisDailyProtein(progress: nil, fallbackTarget: 130)
        XCTAssertNil(unread.eaten)
        XCTAssertNil(unread.left)
    }

    func testStrengthProgressionComparesTheSameRepsInTheEquallyLongPeriodBefore() {
        func lift(_ day: String, _ kg: Double, reps: Int) -> JarvisLiftEntry {
            JarvisLiftEntry(id: day, exercise: "Squat", day: day, weightKg: kg, reps: reps, sets: 3)
        }
        let changes = JarvisStrengthChange.progression(
            [lift("2026-12-01", 80, reps: 5), lift("2026-12-09", 85, reps: 5),
             lift("2026-12-10", 60, reps: 8), lift("2026-11-20", 120, reps: 5)],
            from: "2026-12-05", to: "2026-12-11"
        )
        XCTAssertEqual(changes.map(\.reps), [5, 8])
        XCTAssertEqual(changes.map(\.changeKg), [5, nil], "a lift outside the period before is not compared")
    }

    func testAMissingHealthGoalInProgressStaysMissing() throws {
        let progress = try JSONDecoder().decode(JarvisHealthProgress.self, from: Data(#"""
        {"date":"2026-12-11","days":[{"date":"2026-12-10","eatenKcal":1900,"mealsLogged":3,"budgetKcal":2000,
        "weightKg":null,"bodyFatPercent":null,"fatMassKg":null,"leanBodyMassKg":null},
        {"date":"2026-12-11","mealsLogged":0,"sleepHours":6.5}],"previousDays":[],"summaries":{},
        "todayBudget":{"protein":{"targetGrams":null,"eatenKnownGrams":null,"unknownProteinMeals":0}},
        "targets":{"proteinGrams":null,"steps":null,"sleepHours":null}}
        """#.utf8))
        XCTAssertNil(progress.targets.steps)
        XCTAssertNil(progress.todayBurn, "an older server without burned figures still decodes")
        XCTAssertNil(progress.days[0].weightKg)
        XCTAssertEqual(progress.loggedBudget(from: "2026-12-05", to: "2026-12-11")?.days, 1)
        XCTAssertNil(progress.loggedBudget(from: "2026-12-11", to: "2026-12-11"))
        // A covered day without a night stays not recorded; only an uncovered day reads the stored sleep.
        XCTAssertNil(JarvisHealthProgress.nightHours(on: "2026-12-10", in: [nil, progress], stored: 7))
        XCTAssertEqual(JarvisHealthProgress.nightHours(on: "2026-12-09", in: [progress], stored: 7), 7)
        XCTAssertEqual(JarvisHealthProgress.nightHours(on: "2026-12-11", in: [progress], stored: 7), 6.5)
    }

    private func bodyRows(_ readings: [(String, Double)], unit: String) -> [[String: JSONValue]] {
        readings.map { ["metric_date": .string($0.0), "value": .number($0.1), "unit": .string(unit)] }
    }

    func testBodyShowsTheNewestReadingNeverAnAverageAndMeasuresItsChangeInsideThePeriod() throws {
        // Sparse and out of order, with today's weigh-in newer than the last body fat.
        let body = JarvisHealthBodyReadings(
            weight: bodyRows([("2026-12-20", 82), ("2026-09-01", 90), ("2026-12-15", 84), ("2026-12-01", 85)], unit: "kg"),
            bodyFat: bodyRows([("2026-12-15", 0.2)], unit: "fraction"),
            leanMass: bodyRows([("2026-10-01", 60)], unit: "kg"),
            progress: [nil], today: "2026-12-20"
        )
        func latest(_ span: JarvisHealthSpan) throws -> [JarvisHealthBodyReading] {
            body.latest(in: try XCTUnwrap(JarvisHealthWindow(span: span, today: "2026-12-20")))
        }
        let month = try latest(.month)
        XCTAssertEqual(month.map(\.measure), [.fatMass, .leanMass, .weight, .bodyFat])
        XCTAssertEqual(month.map(\.day), ["2026-12-15", "2026-10-01", "2026-12-20", "2026-12-15"])
        XCTAssertEqual(month.map(\.value), [16.8, 60, 82, 20])
        XCTAssertEqual(month.map(\.unit), ["kg", "kg", "kg", "%"])
        XCTAssertEqual(month.map(\.change), [nil, nil, .init(value: -3, since: "2026-12-01"), nil],
                       "one reading in the period, or a newest one before it, is no trend")

        XCTAssertEqual(try latest(.week)[2].change, .init(value: -2, since: "2026-12-15"))
        XCTAssertEqual(try latest(.year)[2].change, .init(value: -8, since: "2026-09-01"))
        XCTAssertEqual(try latest(.year).map(\.value), month.map(\.value), "the period never changes the newest reading")
    }

    func testBodyLeavesOutRejectedReadingsAndDoesNotCompareUnits() throws {
        let progress = try JSONDecoder().decode(JarvisHealthProgress.self, from: Data(#"""
        {"date":"2026-12-20","days":[{"date":"2026-12-20","mealsLogged":0,"excludedReadings":["weightKg"]}],
        "previousDays":[],"summaries":{},
        "todayBudget":{"protein":{"targetGrams":null,"eatenKnownGrams":null,"unknownProteinMeals":0}},
        "targets":{"proteinGrams":null,"steps":null,"sleepHours":null}}
        """#.utf8))
        let body = JarvisHealthBodyReadings(
            weight: bodyRows([("2026-12-18", 176)], unit: "lb") + bodyRows([("2026-12-19", 80), ("2026-12-20", 55)], unit: "kg"),
            bodyFat: bodyRows([("2026-12-20", 25)], unit: "percent"),
            leanMass: [], progress: [nil, progress], today: "2026-12-20"
        )
        let readings = body.latest(in: try XCTUnwrap(JarvisHealthWindow(span: .month, today: "2026-12-20")))
        XCTAssertEqual(readings.map(\.measure), [.weight, .bodyFat], "no fat mass from another person's weight")
        XCTAssertEqual(readings.first?.day, "2026-12-19")
        XCTAssertEqual(readings.first?.value, 80)
        XCTAssertNil(readings.first?.change)
    }
}
