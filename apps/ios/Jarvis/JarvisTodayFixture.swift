import Foundation
import JarvisCore

/// Fixed Today data for UI tests and screenshots. Used only in the simulator fixture run (`--ui-test-today`),
/// never in a normal launch.
struct JarvisTodayFixture {
    let now: Date
    let entries: [JarvisTodayCalendarEntry]
    let tasks: JarvisTodayTaskData
    let notes: [VaultNoteSummary]
    let steps: JarvisStepsSnapshot
    let gymEntries: [JarvisGymLogEntry]
    let weeklyTrainingTarget = 5.0
    let sleepGoalHours = 7.0
    var dailyActivity: JarvisDailyActivitySnapshot {
        let calendar = JarvisHealthSyncWindow.calendar
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.dateFormat = "yyyy-MM-dd"
        var days: [String: JarvisDailyActivityDay] = [:]
        for offset in 0..<30 {
            guard let date = calendar.date(byAdding: .day, value: -offset, to: now) else { continue }
            days[formatter.string(from: date)] = JarvisDailyActivityDay(
                activeKilocalories: offset == 0 ? 420 : 360,
                exerciseMinutes: offset == 0 ? 24 : 30,
                observedAt: now
            )
        }
        return JarvisDailyActivitySnapshot(days: days, fetchedAt: now)
    }

    /// Last night, for the sleep goal.
    var sleep: JarvisHomeSleep {
        let row: [String: JSONValue] = [
            "sleep_date": .string("2026-11-02"), "total_sleep_hours": .number(6.9), "deep_hours": .number(0.8),
            "rem_hours": .number(1.5), "core_hours": .number(4.3), "awake_hours": .number(0.3),
        ]
        return JarvisHomeSleep(last: JarvisHealthSleepNight.nights(from: [row])["2026-11-02"]!)
    }

    /// Energy for the day.
    var energy: JarvisTodayNutritionBudget? {
        let json = """
        {"localDate":"2026-11-02","kcal":{"restingKcal":1800,"activeKcal":420,"deficitKcal":300,"eatenKcal":1134,"allowanceKcal":1920,"remainingKcal":786}}
        """
        return try? JSONDecoder().decode(JarvisTodayNutritionBudget.self, from: Data(json.utf8))
    }

    /// Protein and the daily goals for the Home activity card.
    var progress: JarvisHealthProgress? {
        let json = """
        {"date":"2026-11-02","days":[],"previousDays":[],"summaries":{},
         "todayBudget":{"protein":{"targetGrams":160,"eatenKnownGrams":112,"unknownProteinMeals":0}},
         "targets":{"proteinGrams":160,"steps":8000,"sleepHours":7},
         "todayBurn":{"restingKcal":1150,"activeKcal":420,"totalKcal":1570}}
        """
        return try? JSONDecoder().decode(JarvisHealthProgress.self, from: Data(json.utf8))
    }

    /// The brief only gives the Today card its "Brief 14:30" time; its text is not shown on Home.
    func brief() -> JarvisHomeBrief {
        JarvisHomeBrief(text: "Design review starts at 15:00. You have two tasks due today.",
                        generatedAt: "2026-11-02T13:30:00Z", highlights: ["Design review"])
    }

    /// Monday 2 November 2026, 14:30 in Copenhagen.
    static func make() -> JarvisTodayFixture {
        let calendar = JarvisHealthSyncWindow.calendar
        func date(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date {
            calendar.date(from: DateComponents(year: 2026, month: 11, day: day, hour: hour, minute: minute)) ?? Date()
        }
        let now = date(2, 14, 30)
        let entries = [
            JarvisTodayCalendarEntry(id: "e0", title: "Standup", start: date(2, 9), end: date(2, 9, 30)),
            JarvisTodayCalendarEntry(id: "e1", title: "Design review", start: date(2, 15), end: date(2, 16)),
            JarvisTodayCalendarEntry(id: "e2", title: "Dentist", start: date(2, 18, 30), end: date(2, 19)),
            JarvisTodayCalendarEntry(id: "e3", title: "Run club", start: date(2, 19, 30), end: date(2, 20, 30)),
            JarvisTodayCalendarEntry(id: "e4", title: "Lisbon trip", start: date(2, 0), end: date(3, 0), allDay: true),
        ]
        let taskJSON = """
        {"items":[
          {"id":"t1","text":"Send the invoice","done":false,"dueDate":"2026-11-02","dueTime":null,"dueAt":null,"priority":"medium","path":"Personal/Personal tasks.md","line":1,"heading":null,"version":"v1"},
          {"id":"t2","text":"Book the flights","done":false,"dueDate":"2026-11-02","dueTime":null,"dueAt":null,"priority":"normal","path":"Personal/Personal tasks.md","line":2,"heading":null,"version":"v1"},
          {"id":"t3","text":"Renew the passport","done":false,"dueDate":"2026-11-05","dueTime":null,"dueAt":null,"priority":"normal","path":"Personal/Personal tasks.md","line":3,"heading":null,"version":"v1"},
          {"id":"t4","text":"Return the library book","done":false,"dueDate":"2026-11-01","dueTime":null,"dueAt":null,"priority":"high","path":"Personal/Personal tasks.md","line":4,"heading":null,"version":"v1"},
          {"id":"t5","text":"Completed task","done":true,"dueDate":"2026-11-01","dueTime":null,"dueAt":null,"priority":"normal","path":"Personal/Personal tasks.md","line":5,"heading":null,"version":"v1"},
          {"id":"t6","text":"Undated task","done":false,"dueDate":null,"dueTime":null,"dueAt":null,"priority":"normal","path":"Personal/Personal tasks.md","line":6,"heading":null,"version":"v1"}
        ],"readAt":"2026-11-02T14:30:00.000Z","today":"2026-11-02","total":6,"truncated":false}
        """
        let list = try? JSONDecoder().decode(VaultTaskList.self, from: Data(taskJSON.utf8))
        let noteJSON = """
        [{"path":"Work/Design review notes.md","title":"Design review notes","folder":"Work","directory":"Work","updatedAt":"2026-11-01T09:00:00.000Z"}]
        """
        let notes = (try? JSONDecoder().decode([VaultNoteSummary].self, from: Data(noteJSON.utf8))) ?? []
        var hourly = [Int](repeating: 0, count: 24)
        for (hour, steps) in zip(6...14, [420, 880, 1_240, 650, 310, 980, 760, 540, 520]) { hourly[hour] = steps }
        var daily: [Date: Int] = [:]
        let today = calendar.startOfDay(for: now)
        for offset in 1..<30 {
            if let day = calendar.date(byAdding: .day, value: -offset, to: today) {
                daily[day] = 4_000 + (offset * 337) % 6_000
            }
        }
        daily[today] = hourly.reduce(0, +)
        let sessions: [(Date, [JarvisMuscleGroup], Double)] = [
            (date(2, 7), [.chest, .triceps, .core], 48),
            (date(1, 18), [.back, .biceps], 51),
            (calendar.date(byAdding: .day, value: -3, to: date(2, 18)) ?? now, [.quads, .hamstrings, .calves], 54),
        ]
        // Each is an Apple Health strength workout with the muscles logged the same day.
        let gym = sessions.enumerated().flatMap { index, session in
            [
                JarvisGymLogEntry(
                    performedAt: session.0, session: .strength, durationMinutes: session.2,
                    healthKitID: "fixture-workout-\(index)", healthActivity: "traditional_strength_training"
                ),
                JarvisGymLogEntry(
                    performedAt: session.0, session: .strength, muscleGroups: session.1,
                    manualWorkoutID: "fixture-muscles-\(index)"
                ),
            ]
        }
        return JarvisTodayFixture(
            now: now,
            entries: entries,
            tasks: JarvisTodayTaskData(tasks: list?.items ?? [], today: list?.today ?? "2026-11-02"),
            notes: notes,
            steps: JarvisStepsSnapshot(hourly: hourly, daily: daily),
            gymEntries: gym
        )
    }
}

/// Stands in for the server in the fixture run.
struct JarvisFixtureGymLogStore: JarvisGymLogStore {
    func entries(since: Date) async throws -> [JarvisGymLogEntry] { [] }
}
