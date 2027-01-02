import XCTest
@testable import JarvisCore

final class TrainingLogTests: XCTestCase {
    func testIndependentWorkoutReadsOverlapAndKeepPrimaryWhenASourceFails() async throws {
        actor Probe {
            private var active = 0
            private(set) var peak = 0
            func read() async throws {
                active += 1
                peak = max(active, peak)
                defer { active -= 1 }
                try await Task.sleep(for: .milliseconds(50))
            }
        }
        struct Source: JarvisGymLogStore {
            let probe: Probe
            let rows: [JarvisGymLogEntry]?
            func entries(since: Date) async throws -> [JarvisGymLogEntry] {
                try await probe.read()
                guard let rows else { throw JarvisGymLogError.unavailable }
                return rows
            }
        }
        let now = Date()
        let saved = JarvisGymLogEntry(performedAt: now, session: .cardio, muscleGroups: [.cardio], manualWorkoutID: "saved", title: "Morning run")
        let synced = JarvisGymLogEntry(performedAt: now, session: .cardio, durationMinutes: 45, healthKitID: "device", healthActivity: "running")
        let probe = Probe()
        let logs = JarvisCombinedGymLogStore.training(
            saved: Source(probe: probe, rows: [saved]),
            device: Source(probe: probe, rows: nil),
            synced: Source(probe: probe, rows: [synced])
        )
        let rows = try await logs.entries(since: now)
        let peak = await probe.peak
        XCTAssertEqual(peak, 3)
        XCTAssertEqual(rows.map(\.manualWorkoutID), ["saved"])
        XCTAssertEqual(rows.first?.healthKitID, "device")
        XCTAssertEqual(rows.first?.durationMinutes, 45)
    }

    func testNumbersAcceptCommaAndDotAndRefuseGuesses() {
        XCTAssertEqual(JarvisNumberInput.decimal("82,5"), .success(82.5))
        XCTAssertEqual(JarvisNumberInput.decimal(" 82.5 "), .success(82.5))
        XCTAssertEqual(JarvisNumberInput.decimal("80"), .success(80))
        XCTAssertEqual(JarvisNumberInput.decimal(",5"), .success(0.5))
        XCTAssertEqual(JarvisNumberInput.decimal("-5"), .failure(.notANumber))
        XCTAssertEqual(JarvisNumberInput.decimal("8 2"), .failure(.notANumber))
        XCTAssertEqual(JarvisNumberInput.decimal("kg"), .failure(.notANumber))
        XCTAssertEqual(JarvisNumberInput.decimal(""), .failure(.empty))
        XCTAssertEqual(JarvisNumberInput.integer("5"), .success(5))
        XCTAssertEqual(JarvisNumberInput.integer("5.5"), .failure(.notANumber))
        XCTAssertEqual(JarvisNumberInput.integer("-1"), .failure(.notANumber))
    }

    func testThousandsLookalikesAreRefusedInsteadOfReadAsOneOrAHundred() {
        for text in ["1.000", "1,000", "100.000", "82.555"] {
            XCTAssertEqual(JarvisNumberInput.decimal(text), .failure(.tooManyDecimals), text)
            XCTAssertEqual(
                JarvisLiftNumbers.parse(weight: text, reps: "5", sets: "3"),
                .failure(.init(field: .weight, reason: .tooManyDecimals)), text
            )
        }
        XCTAssertEqual(JarvisNumberInput.decimal("1,000.5"), .failure(.notANumber))
        XCTAssertEqual(JarvisNumberInput.decimal("82.25"), .success(82.25))
        XCTAssertEqual(JarvisNumberInput.decimal("100.", maxDecimals: 2), .success(100))
    }

    func testAbsurdLiftValuesAreOutOfRange() {
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "1000", reps: "5", sets: "3"), .success(.init(weightKg: 1000, reps: 5, sets: 3)))
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "1001", reps: "5", sets: "3"), .failure(.init(field: .weight, reason: .outOfRange)))
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "80", reps: "101", sets: "3"), .failure(.init(field: .reps, reason: .outOfRange)))
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "80", reps: "0", sets: "3"), .failure(.init(field: .reps, reason: .outOfRange)))
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "80", reps: "5", sets: "21"), .failure(.init(field: .sets, reason: .outOfRange)))
        XCTAssertEqual(JarvisLiftNumbers.parse(weight: "82,5", reps: "5", sets: "3"), .success(.init(weightKg: 82.5, reps: 5, sets: 3)))
        XCTAssertNil(JarvisLiftNumbers.typedProblem(weight: "", reps: "", sets: ""))
        XCTAssertEqual(JarvisLiftNumbers.typedProblem(weight: "", reps: "500", sets: "")?.field, .reps)
        XCTAssertNotNil(JarvisLiftNumbers.typedProblem(weight: "1.000", reps: "", sets: "")?.message)
    }

    func testExercisesListMostRecentFirstOnceEachAndPrefill() {
        func item(_ name: String, _ stamp: String, kg: Double = 50) -> JarvisExerciseSuggestion {
            JarvisExerciseSuggestion(exerciseName: name, exerciseKey: name.lowercased(), weightKg: kg, reps: 5, sets: 3, performedAt: stamp)
        }
        let list = JarvisExerciseList.ordered([
            item("Squat", "2026-03-01T10:00:00.000Z", kg: 100),
            item("Row", "2026-03-05T10:00:00.000Z"),
            item("squat ", "2026-02-01T10:00:00.000Z", kg: 60),
            item("Bench press", "2026-03-03T10:00:00Z"),
        ])
        XCTAssertEqual(list.map(\.exerciseName), ["Row", "Bench press", "Squat"])
        XCTAssertEqual(JarvisExerciseList.prefill(for: "SQUAT", in: list)?.weightKg, 100)
        XCTAssertNil(JarvisExerciseList.prefill(for: "Squa", in: list))
        XCTAssertEqual(JarvisExerciseList.matching("sq", in: list).map(\.exerciseName), ["Squat"])
        XCTAssertEqual(JarvisExerciseList.matching("s", in: list).map(\.exerciseName), ["Squat", "Bench press"])
        XCTAssertEqual(JarvisExerciseList.matching("", in: list).map(\.exerciseName), ["Row", "Bench press", "Squat"])
        // The server only trims and lower-cases, so a spelling with an accent is a different exercise there.
        let accents = JarvisExerciseList.ordered([item("Creme", "2026-03-01T10:00:00Z"), item("Crème", "2026-03-02T10:00:00Z")])
        XCTAssertEqual(accents.count, 2)
    }

    func testTrainingLocalDataIsKeptForOfflineAndRemovedOnSignOut() throws {
        let suite = "jarvis.training.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let entry = JarvisPendingTraining(payload: .workout(muscleGroups: [.core], durationMinutes: nil, startedAt: Date()))
        let storage = JarvisUserDefaultsTrainingStorage(defaults: defaults)
        let owner = storage.owner
        storage.save([entry], owner: owner)
        let item = JarvisExerciseSuggestion(exerciseName: "Row", exerciseKey: "row", weightKg: 60, reps: 8, sets: 3, performedAt: "2026-03-05T10:00:00Z")
        JarvisExerciseCache(defaults: defaults).save([item])
        XCTAssertEqual(JarvisUserDefaultsTrainingStorage(defaults: defaults).load().map(\.id), [entry.id])
        XCTAssertEqual(JarvisExerciseCache(defaults: defaults).load(), [item])

        JarvisTrainingLocalData.clear(defaults: defaults)
        storage.save([entry], owner: owner)
        XCTAssertTrue(JarvisUserDefaultsTrainingStorage(defaults: defaults).load().isEmpty, "a late write from before")
        XCTAssertTrue(JarvisExerciseCache(defaults: defaults).load().isEmpty)
    }

    func testGymOrCardioComesFromTheMuscleGroups() {
        XCTAssertEqual(JarvisGymSessionType.derived(muscleGroups: [.core], sessionType: .other), .strength)
        XCTAssertEqual(JarvisGymSessionType.derived(muscleGroups: [.core, .cardio], sessionType: .other), .strength)
        XCTAssertEqual(JarvisGymSessionType.derived(muscleGroups: [.cardio], sessionType: .other), .cardio)
        XCTAssertEqual(JarvisGymSessionType.derived(muscleGroups: [], sessionType: .legsCore), .legs)
        XCTAssertEqual(JarvisGymSessionType.derived(muscleGroups: [], sessionType: .other), .other)
    }

    private struct StaticGymLogStore: JarvisGymLogStore {
        let items: [JarvisGymLogEntry]
        func entries(since: Date) async throws -> [JarvisGymLogEntry] { items }
    }

    func testWalkAloneIsZeroWorkoutsAndMergedGymPlusRunCountsAsTwoOnOneDay() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let formatter = ISO8601DateFormatter()
        let morningWalk = try XCTUnwrap(formatter.date(from: "2026-10-28T07:30:00Z"))
        let strengthManual = try XCTUnwrap(formatter.date(from: "2026-10-28T10:00:00Z"))
        let strengthHK = try XCTUnwrap(formatter.date(from: "2026-10-28T10:12:00Z"))
        let eveningRun = try XCTUnwrap(formatter.date(from: "2026-10-28T18:00:00Z"))
        let now = try XCTUnwrap(formatter.date(from: "2026-10-28T20:00:00Z"))

        let walk = JarvisGymLogEntry(
            performedAt: morningWalk, session: .other, durationMinutes: 35, activeKilocalories: 160,
            healthKitID: "hk-walk", healthActivity: "walking"
        )
        XCTAssertFalse(walk.isCountedWorkout)
        XCTAssertEqual(JarvisTodayActivity.countedEntriesInRange([walk], range: .week, now: now, calendar: calendar).count, 0)
        XCTAssertEqual(JarvisTodayActivity.workoutCounts([walk], range: .week, now: now, calendar: calendar), [:])

        let manualGym = JarvisGymLogEntry(
            performedAt: strengthManual, session: .chest, muscleGroups: [.chest], durationMinutes: 45,
            manualWorkoutID: "manual-1", manualDurationMinutes: 45
        )
        let syncedStrength = JarvisGymLogEntry(
            performedAt: strengthHK, session: .strength, durationMinutes: 48, activeKilocalories: 310,
            healthKitID: "hk-strength", healthActivity: "traditional_strength_training"
        )
        let run = JarvisGymLogEntry(
            performedAt: eveningRun, session: .cardio, durationMinutes: 30, activeKilocalories: 340,
            healthKitID: "hk-run", healthActivity: "running"
        )
        let local = JarvisCombinedGymLogStore(
            primary: StaticGymLogStore(items: [manualGym]),
            others: [StaticGymLogStore(items: [walk, syncedStrength, run])]
        )
        let combined = JarvisCombinedGymLogStore(
            primary: local,
            others: [StaticGymLogStore(items: [walk, syncedStrength, run])]
        )
        let all = try await combined.entries(since: morningWalk.addingTimeInterval(-3600))
        // Raw walk and the muscle log stay in entries; the log is never a session of its own.
        XCTAssertEqual(all.count, 4)
        let counted = JarvisTodayActivity.countedEntriesInRange(all, range: .week, now: now, calendar: calendar)
        XCTAssertEqual(counted.count, 2)
        XCTAssertEqual(Set(counted.map { calendar.startOfDay(for: $0.performedAt) }).count, 1)
        let counts = JarvisTodayActivity.workoutCounts(all, range: .week, now: now, calendar: calendar)
        XCTAssertEqual(counts[.strength], 1)
        XCTAssertEqual(counts[.cardio], 1)
        XCTAssertNil(counts[.chest])
        XCTAssertNil(counts[.other])

        // Non-workout activities never merge across manual and HealthKit by time, while same-healthKitID rows still match.
        let manualCardio = JarvisHealthWorkoutIdentity(id: "m-cardio", start: morningWalk, kind: .other, source: .manual)
        let hkWalk = JarvisHealthWorkoutIdentity(id: "hk-walk", start: morningWalk, kind: .other, source: .healthKit)
        XCTAssertFalse(manualCardio.matches(hkWalk))
        let mergedManual = JarvisHealthWorkoutIdentity(
            id: "manual-1", start: strengthManual, kind: .gym, source: .manual, healthKitID: "hk-strength"
        )
        let hkStrength = JarvisHealthWorkoutIdentity(id: "hk-strength", start: strengthHK, kind: .gym, source: .healthKit)
        XCTAssertTrue(mergedManual.matches(hkStrength))

        // Generic manual cardio never merges into a HealthKit run; explicit manual run ("Morning run") merges once.
        let genericCardio = JarvisGymLogEntry(
            performedAt: eveningRun.addingTimeInterval(-600), session: .cardio, muscleGroups: [.cardio],
            durationMinutes: 25, manualWorkoutID: "manual-cardio", title: "Treadmill walk"
        )
        let noCardioMerge = try await JarvisCombinedGymLogStore(
            primary: StaticGymLogStore(items: [genericCardio]),
            others: [StaticGymLogStore(items: [run])]
        ).entries(since: morningWalk.addingTimeInterval(-3600))
        XCTAssertEqual(noCardioMerge.count, 2)
        XCTAssertEqual(noCardioMerge.filter(\.isCountedWorkout).count, 1)

        let manualRun = JarvisGymLogEntry(
            performedAt: eveningRun.addingTimeInterval(-600), session: .cardio, muscleGroups: [.cardio],
            durationMinutes: 30, manualWorkoutID: "manual-run", title: "Morning run"
        )
        let mergedRun = try await JarvisCombinedGymLogStore(
            primary: StaticGymLogStore(items: [manualRun]),
            others: [StaticGymLogStore(items: [run])]
        ).entries(since: morningWalk.addingTimeInterval(-3600))
        XCTAssertEqual(mergedRun.count, 1)
        XCTAssertEqual(mergedRun.first?.workoutKind, .run)
        XCTAssertEqual(mergedRun.first?.healthKitID, "hk-run")
        XCTAssertEqual(mergedRun.first?.title, "Morning run")
    }

    func testMuscleLogsJoinWorkoutsByCopenhagenDayAndNeverAddCredit() async throws {
        let formatter = ISO8601DateFormatter()
        func date(_ value: String) throws -> Date { try XCTUnwrap(formatter.date(from: value)) }
        // 23:30 on 28 October in Copenhagen.
        let watch = JarvisGymLogEntry(
            performedAt: try date("2026-10-28T22:30:00Z"), session: .strength, durationMinutes: 48,
            activeKilocalories: 310, healthKitID: "hk-strength", healthActivity: "traditional_strength_training"
        )
        func log(_ id: String, _ value: String, _ groups: [JarvisMuscleGroup]) throws -> JarvisGymLogEntry {
            .init(performedAt: try date(value), session: .chest, muscleGroups: groups, manualWorkoutID: id)
        }
        let logs = try [
            log("morning", "2026-10-28T06:00:00Z", [.chest]),
            log("again", "2026-10-28T07:00:00Z", [.chest, .back]),
            // 35 minutes after the workout, but already 29 October in Copenhagen.
            log("next", "2026-10-28T23:05:00Z", [.core]),
        ]
        let entries = try await JarvisCombinedGymLogStore.training(
            saved: StaticGymLogStore(items: logs), device: StaticGymLogStore(items: [watch]),
            synced: StaticGymLogStore(items: [watch])
        ).entries(since: try date("2026-10-27T23:00:00Z"))

        XCTAssertEqual(entries.count, 4)
        let counted = entries.filter(\.isCountedWorkout)
        XCTAssertEqual(counted.map(\.healthKitID), ["hk-strength"])
        XCTAssertEqual(entries.map(\.durationMinutes).reduce(0, +), 48)
        XCTAssertEqual(entries.map(\.activeKilocalories).reduce(0, +), 310)

        let days = JarvisMuscleDays(entries)
        XCTAssertEqual(days.groups(for: watch), [.chest, .back])
        XCTAssertEqual(days.groups(on: "2026-10-29"), [.core])
        XCTAssertEqual(days.dayCounts(), [.chest: 1, .back: 1, .core: 1])
        let first = try XCTUnwrap(JarvisHealthPeriod(startDate: "2026-10-26", endDate: "2026-10-28"))
        XCTAssertEqual(days.dayCounts(in: first), [.chest: 1, .back: 1])

        // 23:30 Sunday and 00:30 Monday in Copenhagen, on the night after the clocks went back.
        let weekend = try JarvisMuscleDays([
            log("sunday", "2026-10-25T22:30:00Z", [.quads]),
            log("monday", "2026-10-25T23:30:00Z", [.calves]),
        ])
        let ending = try XCTUnwrap(JarvisHealthPeriod(startDate: "2026-10-19", endDate: "2026-10-25"))
        let starting = try XCTUnwrap(JarvisHealthPeriod(startDate: "2026-10-26", endDate: "2026-11-01"))
        XCTAssertEqual(weekend.dayCounts(in: ending), [.quads: 1])
        XCTAssertEqual(weekend.dayCounts(in: starting), [.calves: 1])
    }

    func testEmptiedMinutesSendNullAndAnUntouchedFieldSendsNothing() throws {
        func object(_ edit: JarvisWorkoutEdit) throws -> [String: Any] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(edit)) as? [String: Any])
        }
        let cleared = try object(JarvisWorkoutEdit(minutes: .cleared))
        XCTAssertTrue(cleared["durationMinutes"] is NSNull)
        XCTAssertNil(cleared["muscleGroups"])
        XCTAssertNil(try object(JarvisWorkoutEdit(muscleGroups: [.back])).index(forKey: "durationMinutes"))
        XCTAssertEqual(try object(JarvisWorkoutEdit(minutes: .set(30)))["durationMinutes"] as? Int, 30)
        XCTAssertTrue(JarvisWorkoutEdit(minutes: .cleared).isValid)
        XCTAssertFalse(JarvisWorkoutEdit().isValid)
        XCTAssertFalse(JarvisWorkoutEdit(minutes: .set(0)).isValid)
    }

    func testSavedWorkoutsSayFromWhenTheListIsCompleteWhenTheServerCutsIt() throws {
        func workout(_ index: Int, day: Int) throws -> JarvisWorkoutEntry {
            let json = #"{"id":"w\#(index)","sessionType":"other","muscleGroups":["Core"],"title":null,"startedAt":"2026-03-\#(String(format: "%02d", day))T10:00:00.000Z","durationMinutes":20,"note":null,"vault":"synced","appleWorkoutId":"hk-old"}"#
            return try JSONDecoder().decode(JarvisWorkoutEntry.self, from: Data(json.utf8))
        }
        let since = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-03-01T00:00:00Z"))
        let before = since.addingTimeInterval(-86_400)
        let items = try [workout(1, day: 5), workout(2, day: 9)]
        let oldest = try XCTUnwrap(items[0].startedAtDate)

        let more = try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: items, hasMore: true), since: since, coverStart: before, limit: 500)
        XCTAssertEqual(more.entries.count, 2)
        XCTAssertEqual(more.completeFrom, oldest)
        XCTAssertEqual(more.entries.first?.session, .strength)
        XCTAssertEqual(more.entries.first?.manualDurationMinutes, 20)
        // A muscle log carries no minutes and ignores a link stored by an earlier version.
        XCTAssertEqual(more.entries.first?.durationMinutes, 0)
        XCTAssertNil(more.entries.first?.healthKitID)

        let whole = try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: items, hasMore: false), since: since, coverStart: before, limit: 500)
        XCTAssertNil(whole.completeFrom)

        // An older server (no hasMore) is complete only while its page is not full.
        XCTAssertNil(try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: items, hasMore: nil), since: since, coverStart: before, limit: 100).completeFrom)
        XCTAssertEqual(try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: items, hasMore: nil), since: since, coverStart: before, limit: 2).completeFrom, oldest)

        // The server's own words: hasMore present, and absent from an older server.
        let body = #"{"items":[{"id":"w1","sessionType":"other","muscleGroups":["Core"],"title":null,"startedAt":"2026-03-05T10:00:00.000Z","durationMinutes":20,"note":null,"vault":"synced"}]"#
        XCTAssertEqual(try JSONDecoder().decode(JarvisWorkoutPage.self, from: Data((body + #","hasMore":true}"#).utf8)).hasMore, true)
        XCTAssertNil(try JSONDecoder().decode(JarvisWorkoutPage.self, from: Data((body + "}").utf8)).hasMore)

        // Saved manual cardio entries preserve their title so explicit runs count and generic cardio does not.
        let runJSON = #"{"id":"w-run","sessionType":"cardio","muscleGroups":["Cardio"],"title":"Morning run","startedAt":"2026-03-06T07:00:00.000Z","durationMinutes":30,"note":null,"vault":"synced"}"#
        let walkJSON = #"{"id":"w-walk","sessionType":"cardio","muscleGroups":["Cardio"],"title":"Treadmill walk","startedAt":"2026-03-06T09:00:00.000Z","durationMinutes":25,"note":null,"vault":"synced"}"#
        let cardioItems = try [
            JSONDecoder().decode(JarvisWorkoutEntry.self, from: Data(runJSON.utf8)),
            JSONDecoder().decode(JarvisWorkoutEntry.self, from: Data(walkJSON.utf8)),
        ]
        let savedCardio = try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: cardioItems, hasMore: false), since: since, coverStart: before, limit: 100
        )
        XCTAssertEqual(savedCardio.entries.map(\.title), ["Morning run", "Treadmill walk"])
        XCTAssertEqual(savedCardio.entries.map(\.workoutKind), [.run, .other])

        // The 30-day fallback reaches back less far than the window, whatever its page holds.
        let cut = since.addingTimeInterval(20 * 86_400)
        XCTAssertEqual(try JarvisManualWorkoutSource.saved(
            from: JarvisWorkoutPage(items: [], hasMore: nil), since: since, coverStart: cut, limit: 100).completeFrom, cut)
    }

    func testWorkoutWindowAsksForTheSmallestDaysThatCoverIt() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func days(_ back: Double) -> Int { JarvisManualWorkoutSource.days(covering: now.addingTimeInterval(-back * 86_400), now: now) }
        XCTAssertEqual(days(29.5), 30)
        XCTAssertEqual(days(30.5), 90)
        XCTAssertEqual(days(181.9), 182)
        XCTAssertEqual(days(400), 365)
    }

    func testWorkoutDecodesLegacyRowWithoutMuscleGroups() throws {
        let json = #"{"id":"6f4a1c64-1111-4222-8333-444455556666","sessionType":"legs_core","muscleGroups":[],"title":null,"startedAt":"2026-03-01T10:00:00.000Z","durationMinutes":45,"note":null,"vault":"synced"}"#
        let legacy = try JSONDecoder().decode(JarvisWorkoutEntry.self, from: Data(json.utf8))
        XCTAssertEqual(legacy.muscleGroups, [])
        XCTAssertEqual(legacy.sessionType, .legsCore)
        let current = try JSONDecoder().decode(
            JarvisWorkoutEntry.self,
            from: Data(json.replacingOccurrences(of: "[]", with: #"["Quads","Chest","Unknown"]"#).data(using: .utf8)!)
        )
        XCTAssertEqual(current.muscleGroups, [.chest, .quads])
    }

    func testWorkoutDraftNeedsAGroupAndSendsTheFixedNames() throws {
        let empty = JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [], startedAt: Date())
        XCTAssertFalse(empty.isValid)
        XCTAssertFalse(JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [.core, .core], startedAt: Date()).isValid)
        let draft = JarvisWorkoutDraft(idempotencyKey: UUID(), muscleGroups: [.chest, .cardio], startedAt: Date(), durationMinutes: 40)
        XCTAssertTrue(draft.isValid)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(draft)) as? [String: Any])
        XCTAssertEqual(object["muscleGroups"] as? [String], ["Chest", "Cardio"])
    }

    // MARK: Not-sent retry

    private actor FakeSender: JarvisTrainingSending {
        enum Behavior { case fail(JarvisClientError), succeed, loseAnswer }
        var behaviors: [Behavior]
        private(set) var attempts: [UUID] = []
        private(set) var stored: Set<UUID> = []

        init(_ behaviors: [Behavior]) { self.behaviors = behaviors }

        func deliver(_ entry: JarvisPendingTraining) async throws {
            attempts.append(entry.id)
            let next: Behavior = behaviors.isEmpty ? Behavior.succeed : behaviors.removeFirst()
            switch next {
            case .fail(let error): throw error
            case .succeed: stored.insert(entry.id)
            case .loseAnswer:
                stored.insert(entry.id)
                throw JarvisClientError.timedOut
            }
        }
    }

    private let lift = JarvisPendingTraining.Payload.lift(
        exerciseName: "Squat", weightKg: 100, reps: 5, sets: 3, performedAt: Date(timeIntervalSince1970: 1_800_000_000)
    )

    func testOfflineEntryIsKeptThenSentOnceWithTheSameKey() async {
        let sender = FakeSender([.fail(.networkFailure)])
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)

        let first = await outbox.submit(lift)
        XCTAssertEqual(first, .notSent(rejected: false))
        XCTAssertEqual(storage.load().count, 1)

        let saved = await outbox.flush()
        XCTAssertEqual(saved, 1)
        let attempts = await sender.attempts
        XCTAssertEqual(attempts.count, 2)
        XCTAssertEqual(Set(attempts).count, 1)
        let stored = await sender.stored
        XCTAssertEqual(stored.count, 1)
        XCTAssertTrue(storage.load().isEmpty)
        let second = await outbox.flush()
        XCTAssertEqual(second, 0)
    }

    func testLostAnswerRetryReusesTheKeySoTheServerCannotDuplicate() async {
        let sender = FakeSender([.loseAnswer])
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)
        let first = await outbox.submit(lift)
        XCTAssertEqual(first, .notSent(rejected: false))
        await outbox.flush()
        let attempts = await sender.attempts
        XCTAssertEqual(Set(attempts).count, 1)
        let stored = await sender.stored
        XCTAssertEqual(stored.count, 1)
    }

    func testEntryServerRefusesIsKeptButNotRetriedByItself() async {
        let sender = FakeSender([.fail(.httpStatus(422))])
        let outbox = JarvisTrainingOutbox(sender: sender, storage: JarvisMemoryTrainingStorage())
        let result = await outbox.submit(lift)
        XCTAssertEqual(result, .notSent(rejected: true))
        await outbox.flush()
        let attempts = await sender.attempts
        XCTAssertEqual(attempts.count, 1)
        let entries = await outbox.entries
        XCTAssertEqual(entries.map(\.isRejected), [true])
        let id = entries[0].id
        await outbox.discard(id)
        let after = await outbox.entries
        XCTAssertTrue(after.isEmpty)
    }

    /// Records each delivery as it starts and holds it until the test lets it through.
    private actor HeldSender: JarvisTrainingSending {
        private(set) var sent: [UUID] = []
        private(set) var cutOff = false
        private let failure: JarvisClientError?
        /// The one entry to hold and fail; every send when nil.
        private let only: UUID?
        private var reached = false
        private var holds = true
        private var held: [CheckedContinuation<Void, Never>] = []
        private var arrivals: [CheckedContinuation<Void, Never>] = []

        init(failing failure: JarvisClientError? = nil, only: UUID? = nil) {
            self.failure = failure
            self.only = only
        }

        func deliver(_ entry: JarvisPendingTraining) async throws {
            sent.append(entry.id)
            guard only == nil || entry.id == only else { return }
            reached = true
            arrivals.forEach { $0.resume() }
            arrivals = []
            if holds { await withCheckedContinuation { held.append($0) } }
            if Task.isCancelled {
                cutOff = true
                throw CancellationError()
            }
            if let failure { throw failure }
        }

        func started() async {
            while !reached { await withCheckedContinuation { arrivals.append($0) } }
        }

        func release() {
            holds = false
            held.forEach { $0.resume() }
            held = []
        }
    }

    private actor Permission {
        var isGiven = true
        func revoke() { isGiven = false }
        func give() { isGiven = true }
    }

    /// Two entries waiting, A then B.
    private func queued() -> (JarvisMemoryTrainingStorage, UUID, UUID) {
        let a = JarvisPendingTraining(payload: lift), b = JarvisPendingTraining(payload: lift)
        return (JarvisMemoryTrainingStorage([a, b]), a.id, b.id)
    }

    func testLeavingFinishesTheSendUnderWayAndKeepsTheRestForTheNextFlush() async {
        let (storage, a, b) = queued()
        let sender = HeldSender()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)

        let page = Task { await outbox.flush() }
        await sender.started()
        let overlapping = await outbox.flush(readsCount: false)
        XCTAssertEqual(overlapping, 0, "covered by the flush under way")
        page.cancel()
        await sender.release()
        let saved = await page.value

        XCTAssertEqual(saved, 1)
        var sent = await sender.sent
        let cutOff = await sender.cutOff
        XCTAssertFalse(cutOff)
        XCTAssertEqual(sent, [a], "nothing else starts for a page that has left")
        XCTAssertEqual(storage.load().map(\.id), [b])

        let next = await outbox.flush()
        XCTAssertEqual(next, 2, "B, and A again so the next page reads what both changed")
        sent = await sender.sent
        XCTAssertEqual(sent, [a, b])
        XCTAssertTrue(storage.load().isEmpty)
    }

    func testAFlushThatSupersedesACancelledOneSendsTheRestOnceTheFirstIsThrough() async {
        let (storage, a, b) = queued()
        let sender = HeldSender()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)

        let superseded = Task { await outbox.flush() }
        await sender.started()
        superseded.cancel()
        let superseding = Task { await outbox.flush() }
        let early = try? await withDeadline(.milliseconds(50)) { await superseding.value }
        XCTAssertNil(early, "it waits for A")
        await sender.release()

        let saved = await superseding.value
        _ = await superseded.value
        XCTAssertEqual(saved, 2)
        let sent = await sender.sent
        XCTAssertEqual(sent, [a, b])
        XCTAssertTrue(storage.load().isEmpty)
    }

    func testSignOutDuringASendStartsNoOtherAndItsLateAnswerBringsNothingBack() async {
        for leaves in [false, true] {
            let (storage, a, _) = queued()
            let sender = HeldSender()
            let outbox = JarvisTrainingOutbox(sender: sender, storage: storage)
            let flush = Task { await outbox.flush() }
            await sender.started()

            storage.clear()
            if leaves { flush.cancel() }
            await sender.release()
            _ = await flush.value

            let sent = await sender.sent
            XCTAssertEqual(sent, [a])
            XCTAssertTrue(storage.load().isEmpty)
            let shown = await outbox.entries
            XCTAssertTrue(shown.isEmpty)
            let late = await outbox.submit(lift)
            XCTAssertEqual(late, .notSent(rejected: false))
            XCTAssertTrue(storage.load().isEmpty)
        }
    }

    func testALateCompletionNeverTouchesTheNextAccountsEntries() async {
        let (storage, a, _) = queued()
        let sender = HeldSender()
        let earlier = JarvisTrainingOutbox(sender: sender, storage: storage)
        let flush = Task { await earlier.flush() }
        await sender.started()

        storage.clear()
        let offline = FakeSender([.fail(.networkFailure)])
        let later = JarvisTrainingOutbox(sender: offline, storage: storage)
        await later.submit(lift)
        let theirs = storage.load().map(\.id)
        XCTAssertEqual(theirs.count, 1)

        await sender.release()
        _ = await flush.value
        let retried = await earlier.flush()

        XCTAssertEqual(retried, 0)
        let sent = await sender.sent
        XCTAssertEqual(sent, [a])
        XCTAssertEqual(storage.load().map(\.id), theirs)
    }

    func testNothingStartsWhileSendingIsNotAllowedOrForACallerThatHasLeft() async {
        let (storage, a, b) = queued()
        let sender = HeldSender()
        let permission = Permission()
        let outbox = JarvisTrainingOutbox(sender: sender, storage: storage, mayDispatch: { await permission.isGiven })

        // A sign-out begins while A is on its way, before anything is cleared.
        let flush = Task { await outbox.flush() }
        await sender.started()
        await permission.revoke()
        await sender.release()
        _ = await flush.value
        var sent = await sender.sent
        XCTAssertEqual(sent, [a])
        XCTAssertEqual(storage.load().map(\.id), [b])

        await permission.give()
        let left = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            await outbox.flush()
            await outbox.retry(b)
        }
        await left.value
        sent = await sender.sent
        XCTAssertEqual(sent, [a])
        XCTAssertEqual(storage.load().map(\.id), [b])
    }

    /// Health flushes while the workouts read is already sending, as after a return to the app.
    func testAFlushThatReadsTheCountWaitsForTheSendUnderWayAndSendsNothingAgain() async {
        for failure in [nil, JarvisClientError.networkFailure] {
            let a = JarvisPendingTraining(payload: lift)
            let sender = HeldSender(failing: failure)
            let outbox = JarvisTrainingOutbox(sender: sender, storage: JarvisMemoryTrainingStorage([a]))
            let workouts = Task { await outbox.flush(readsCount: false) }
            await sender.started()
            let health = Task { (saved: await outbox.flush(), shown: await outbox.entries.map(\.id)) }
            await waitsBehind(outbox)
            await sender.release()

            let read = await health.value
            _ = await workouts.value
            XCTAssertEqual(read.saved, failure == nil ? 1 : 0)
            XCTAssertEqual(read.shown, failure == nil ? [] : [a.id])
            let sent = await sender.sent
            XCTAssertEqual(sent, [a.id])
        }
    }

    func testACountNobodyReadStaysForTheNextFlushThatReadsIt() async {
        let sender = HeldSender()
        let outbox = JarvisTrainingOutbox(
            sender: sender, storage: JarvisMemoryTrainingStorage([JarvisPendingTraining(payload: lift)])
        )
        let workouts = Task { await outbox.flush(readsCount: false) }
        await sender.started()
        let page = Task { await outbox.flush() }
        await waitsBehind(outbox)
        page.cancel()
        await sender.release()
        _ = await workouts.value
        let left = await page.value
        XCTAssertEqual(left, 0)

        await outbox.flush(readsCount: false)
        let next = await outbox.flush()
        XCTAssertEqual(next, 1)
        let later = await outbox.flush()
        XCTAssertEqual(later, 0)
    }

    /// Home saved A and left while B was going out, and B then failed for want of a connection.
    func testASendThatFailedAfterItsCallerLeftIsNotSentAgainByWhoeverWaited() async {
        for readsCount in [true, false] {
            let a = JarvisPendingTraining(payload: lift), b = JarvisPendingTraining(payload: lift)
            let c = JarvisPendingTraining(payload: lift)
            let sender = HeldSender(failing: .networkFailure, only: b.id)
            let outbox = JarvisTrainingOutbox(sender: sender, storage: JarvisMemoryTrainingStorage([a, b, c]))
            let home = Task { await outbox.flush(readsCount: false) }
            await sender.started()
            home.cancel()
            let waiting = Task { await outbox.flush(readsCount: readsCount) }
            await waitsBehind(outbox)
            await sender.release()

            let saved = await waiting.value
            _ = await home.value
            var sent = await sender.sent
            XCTAssertEqual(sent, [a.id, b.id], "the failed entry is neither sent again nor passed")
            XCTAssertEqual(saved, readsCount ? 1 : 0)
            let queued = await outbox.entries.map(\.id)
            XCTAssertEqual(queued, [b.id, c.id])

            let pulled = await outbox.flush()
            sent = await sender.sent
            XCTAssertEqual(sent, [a.id, b.id, b.id], "the next pull tries it again")
            XCTAssertEqual(pulled, readsCount ? 0 : 1, "A's save is counted once")
        }
    }

    /// Returns once a flush is waiting for the one under way, and fails rather than hangs if none does.
    private func waitsBehind(_ outbox: JarvisTrainingOutbox) async {
        let limit = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < limit {
            if await !outbox.afterFlush.isEmpty { return }
            try? await Task.sleep(for: .milliseconds(1))
        }
        XCTFail("no flush is waiting")
    }

    func testSavedEntriesSurviveANewOutbox() async {
        let storage = JarvisMemoryTrainingStorage()
        let outbox = JarvisTrainingOutbox(sender: FakeSender([.fail(.serviceUnavailable)]), storage: storage)
        await outbox.submit(.workout(muscleGroups: [.back], durationMinutes: nil, startedAt: Date()))
        let reopened = JarvisTrainingOutbox(sender: FakeSender([]), storage: storage)
        let count = await reopened.flush()
        XCTAssertEqual(count, 1)
    }
}
