#if DEBUG
import JarvisCore
import SwiftUI

/// Debug builds only: the Health page on its own with made-up data, for simulator captures. Nothing here comes from a
/// real record, and real builds contain none of it. Launch arguments:
/// - `--health-preview` opens it instead of the app.
/// - `--health-tab=overview|training|nutrition` (default `overview`).
/// - `--health-span=day|week|month|year` (default `month`).
/// - `--health-state=loaded|empty|loading|offline|stale|sync` (default `loaded`); `sync` also opens the sync panel.
struct JarvisHealthCardPreviewScreen: View {
    private let tab: JarvisHealthTab
    @State private var span: JarvisHealthSpan
    private let state: String
    @Environment(\.jarvisTheme) private var theme

    init(arguments: [String] = ProcessInfo.processInfo.arguments) {
        func value(_ name: String) -> String? {
            arguments.first { $0.hasPrefix("--\(name)=") }.map { String($0.dropFirst(name.count + 3)) }
        }
        tab = JarvisHealthTab(rawValue: value("health-tab") ?? "") ?? .overview
        _span = State(initialValue: JarvisHealthSpan(rawValue: value("health-span") ?? "") ?? .month)
        state = value("health-state") ?? "loaded"
    }

    var body: some View {
        NavigationStack {
            JarvisHealthPage(
                snapshot: JarvisHealthFixture.snapshot(state: state),
                actions: JarvisHealthActions(),
                tab: tab, span: $span, syncOpen: state == "sync"
            )
            // Where the bottom navigation would be.
            .safeAreaInset(edge: .bottom, spacing: 0) { Color.clear.frame(height: theme.spacing.xxxLarge) }
            .toolbar(.hidden, for: .navigationBar)
        }
    }
}

/// Neutral, made-up numbers around a fixed clock (Saturday 2026-10-31, 12:00 UTC).
enum JarvisHealthFixture {
    static let today = "2026-10-31"
    static let synced = "2026-10-31T09:12:00Z"

    private static func day(_ back: Int) -> String { JarvisHealthDays.adding(-back, to: today) ?? today }

    private static func decode<Value: Decodable>(_ json: String) -> Value? {
        try? JSONDecoder().decode(Value.self, from: Data(json.utf8))
    }

    private static let sources = [
        "daily.health.metrics", "daily.health.sleep", "daily.health.workouts", "daily.health.metric-catalog",
        "daily.nutrition.days", "daily.nutrition.meals", "daily.sync", "daily.health.lifts",
    ]

    private static var capabilities: JarvisHealthCapabilities? {
        let list = sources.map { "\"\($0)\"" }.joined(separator: ",")
        return decode("{\"version\":5,\"sources\":[\(list)]}")
    }

    // MARK: Rows

    private static var steps: [[String: JSONValue]] {
        (0..<182).map { back in
            ["metric_date": .string(day(back)), "value": .number(Double(5_200 + (back * 37 % 11) * 640))]
        }
    }

    private static var sleep: [[String: JSONValue]] {
        (0..<30).map { back -> [String: JSONValue] in
            let total = 6.1 + Double(back * 7 % 9) * 0.25
            let deep = 0.9 + Double(back % 4) * 0.12
            let rem = 1.4 + Double(back % 3) * 0.2
            return [
                "sleep_date": .string(day(back)), "total_sleep_hours": .number(total), "deep_hours": .number(deep),
                "rem_hours": .number(rem), "core_hours": .number(total - deep - rem), "awake_hours": .number(0.4),
            ]
        }
    }

    private static var nutritionDays: [[String: JSONValue]] {
        (0..<150).compactMap { back -> [String: JSONValue]? in
            guard back % 6 != 4 else { return nil }
            return [
                "meal_date": .string(day(back)), "meal_count": .number(3),
                "energy_kcal": .number(Double(1_880 + back * 53 % 700)),
                "protein_grams": .number(Double(104 + back * 11 % 40)),
                "carbohydrates_grams": .number(Double(210 + back * 17 % 80)),
                "fat_grams": .number(Double(58 + back * 5 % 24)),
            ]
        }
    }

    private static var workouts: [[String: JSONValue]] {
        (1..<182).compactMap { back -> [String: JSONValue]? in
            guard back / 7 % 9 != 5 else { return nil }
            let slot = back % 7
            let isRun = slot == 2
            guard isRun || slot == 1 || slot == 3 || (slot == 5 && back / 7 % 2 == 0) else { return nil }
            let seconds = isRun ? 1_800 + Double(back % 4) * 300 : 3_300 + Double(back % 5) * 240
            return [
                "id": .string("fixture-workout-\(back)"),
                "workout_type": .string(isRun ? "running" : "traditional_strength_training"),
                "start_at": .string("\(day(back))T07:15:00Z"), "workout_date": .string(day(back)),
                "duration_seconds": .number(seconds),
                "avg_heart_rate": .number(isRun ? 152 + Double(back % 6) : 118 + Double(back % 8)),
                "active_energy_value": .number(isRun ? 310 + Double(back % 5) * 12 : 260 + Double(back % 6) * 14),
                "active_energy_unit": .string("kcal"),
            ]
        }
    }

    private static func body(_ name: String, _ unit: String, start: Double, step: Double) -> [[String: JSONValue]] {
        stride(from: 28, through: 0, by: -2).enumerated().map { index, back -> [String: JSONValue] in
            [
                "metric_name": .string(name), "metric_date": .string(day(back)),
                "value": .number(((start + step * Double(index)) * 10).rounded() / 10), "unit": .string(unit),
            ]
        }
    }

    private static var lifts: [[String: JSONValue]] {
        let exercises: [(String, Double)] = [
            ("Squat", 90), ("Bench press", 70), ("Deadlift", 110), ("Overhead press", 45), ("Barbell row", 65),
        ]
        var rows: [[String: JSONValue]] = []
        for back in 1..<91 where back % 7 == 1 || back % 7 == 3 {
            let pick = exercises[(back / 2) % exercises.count]
            let weight = pick.1 + Double((90 - back) / 7) * 1.25
            rows.append([
                "id": .string(String(format: "00000000-0000-4000-8000-%012ld", back)),
                "exerciseName": .string(pick.0), "weightKg": .number(weight),
                "reps": .number(back % 2 == 0 ? 5 : 8), "sets": .number(3),
                "performedAt": .string("\(day(back))T17:30:00Z"),
            ])
        }
        return rows
    }

    private static var meals: [JarvisMealLogPage.Meal] {
        let json = """
        [
          {"id":"m1","name":"Oatmeal with berries","occurredAt":"\(today)T06:50:00Z","mealType":"breakfast","kcal":420,"protein":18,"carbs":62,"fat":9},
          {"id":"m2","name":"Yoghurt and nuts","occurredAt":"\(today)T09:40:00Z","mealType":"snack","kcal":310,"protein":20,"carbs":18,"fat":16},
          {"id":"m3","name":"Egg on rye","occurredAt":"\(today)T10:45:00Z","mealType":"snack","kcal":190,"protein":6,"carbs":21,"fat":8},
          {"id":"m4","name":"Chicken salad","occurredAt":"\(today)T11:30:00Z","mealType":"lunch","kcal":560,"protein":42,"carbs":34,"fat":24}
        ]
        """
        return decode(json) ?? []
    }

    private static var progress: JarvisHealthProgress? {
        func rows(_ first: Int) -> String {
            (0..<7).map { offset in
                let step = Double(offset)
                return """
                {"date":"\(day(first - offset))","eatenKcal":\(1_900 + offset * 40),"mealsLogged":3,"budgetKcal":2000,
                "weightKg":\(82.0 - step * 0.1),"bodyFatPercent":\(19.0 - step * 0.05),
                "fatMassKg":\(15.6 - step * 0.05),"leanBodyMassKg":\(66.4 + step * 0.02),
                "sleepHours":\(6.1 + Double((first - offset) * 7 % 9) * 0.25)}
                """
            }
            .joined(separator: ",")
        }
        func stat(_ average: Double, _ change: Double) -> String {
            let previous = average - change
            return """
            {"current":{"average":\(average)},"previous":{"average":\(previous)},"averageChange":\(change)}
            """
        }
        let json = """
        {"date":"\(today)","days":[\(rows(6))],"previousDays":[\(rows(13))],
        "summaries":{"weightKg":\(stat(81.7, -0.4)),"bodyFatPercent":\(stat(18.9, -0.3)),
        "fatMassKg":\(stat(15.5, -0.3)),"leanBodyMassKg":\(stat(66.5, 0.1))},
        "todayBudget":{"protein":{"targetGrams":130,"eatenKnownGrams":86,"unknownProteinMeals":0}},
        "targets":{"proteinGrams":130,"steps":8000,"sleepHours":7.5},
        "todayBurn":{"restingKcal":1150,"activeKcal":520,"totalKcal":1670}}
        """
        return decode(json)
    }

    // MARK: Snapshots

    static func snapshot(state: String) -> JarvisHealthSnapshot {
        var data = JarvisHealthDashboardData(preset: .thirtyDays)
        var lifts: [[String: JSONValue]] = []
        var meals: [JarvisMealLogPage.Meal] = []
        var liftsLoading = false
        var liftsFailed = false
        var mealsLoading = false
        var mealsFailed = false
        switch state {
        case "loading":
            liftsLoading = true
            mealsLoading = true
        case "offline":
            data.loading = false
            data.failure = .offline
            let failed = JarvisHealthRead(error: JarvisHealthFailure.offline, previous: nil)
            data.workouts = failed
            data.steps = failed
            data.activeEnergy = failed
            data.exerciseTime = failed
            data.nutritionDays = failed
            data.sleep = failed
            data.metricCatalog = failed
            data.sync = failed
            liftsFailed = true
            mealsFailed = true
        case "empty":
            data.loading = false
            data.capabilities = capabilities
            let none = JarvisHealthRead(items: [], updatedAt: synced)
            data.workouts = none
            data.steps = none
            data.activeEnergy = none
            data.exerciseTime = none
            data.nutritionDays = none
            data.sleep = none
            data.metricCatalog = none
            data.sync = none
        default:
            data.loading = false
            data.capabilities = capabilities
            data.workouts = JarvisHealthRead(items: workouts, updatedAt: synced)
            data.steps = JarvisHealthRead(items: steps, updatedAt: synced)
            data.activeEnergy = JarvisHealthRead(items: [], updatedAt: synced)
            data.exerciseTime = JarvisHealthRead(items: [], updatedAt: synced)
            data.nutritionDays = JarvisHealthRead(items: nutritionDays, updatedAt: synced)
            data.sleep = JarvisHealthRead(items: sleep, updatedAt: synced)
            data.sync = JarvisHealthRead(items: [], updatedAt: synced)
            let catalog: [[String: JSONValue]] = [
                ["metric_name": .string("weight_body_mass"), "last_date": .string(day(0))],
                ["metric_name": .string("body_fat_percentage"), "last_date": .string(day(0))],
                ["metric_name": .string("lean_body_mass"), "last_date": .string(day(0))],
            ]
            data.metricCatalog = JarvisHealthRead(items: catalog, updatedAt: synced)
            data.bodyMetrics = [
                JarvisHealthMetricSeries(
                    metricName: "weight_body_mass", title: .weight,
                    read: JarvisHealthRead(items: body("weight_body_mass", "kg", start: 83.1, step: -0.12), updatedAt: synced)
                ),
                JarvisHealthMetricSeries(
                    metricName: "body_fat_percentage", title: .bodyFat,
                    read: JarvisHealthRead(items: body("body_fat_percentage", "%", start: 19.8, step: -0.07), updatedAt: synced)
                ),
                JarvisHealthMetricSeries(
                    metricName: "lean_body_mass", title: .leanMass,
                    read: JarvisHealthRead(items: body("lean_body_mass", "kg", start: 66.2, step: 0.03), updatedAt: synced)
                ),
            ]
            data.trainingTargets = decode(
                "{\"targets\":{\"gymSessionsPerWeek\":3,\"runSessionsPerWeek\":2,\"dailySteps\":8000}}"
            )
            data.nutritionTargets = decode(
                "{\"targets\":{\"restingKcal\":1750,\"deficitKcal\":300,\"proteinGrams\":130}}"
            )
            data.todayBudget = decode(
                "{\"localDate\":\"\(today)\",\"kcal\":{\"restingKcal\":1750,\"activeKcal\":520,\"deficitKcal\":300,"
                    + "\"eatenKcal\":1480,\"allowanceKcal\":1970,\"remainingKcal\":490}}"
            )
            data.dailyActivity = JarvisDailyActivitySnapshot(
                days: [today: JarvisDailyActivityDay(
                    activeKilocalories: 520, exerciseMinutes: 34, observedAt: JarvisHealthPreview.now
                )],
                fetchedAt: JarvisHealthPreview.now
            )
            data.progress = progress
            data.weekly = decode("""
            {"current":{"from":"\(day(7))","to":"\(day(1))"},"facts":[
            {"key":"gymSessions","text":"3 of 3 gym sessions."},
            {"key":"protein","text":"Protein goal reached on 4 of 7 days."},
            {"key":"weight","text":"Weight down 0.4 kg."}]}
            """)
            lifts = Self.lifts
            meals = Self.meals
            if state == "stale" {
                data.steps = JarvisHealthRead(error: JarvisHealthFailure.offline, previous: data.steps)
                data.sleep = JarvisHealthRead(error: JarvisHealthFailure.offline, previous: data.sleep)
            }
        }
        var value = JarvisHealthSnapshot(
            data: data, today: today, now: JarvisHealthPreview.now, goals: JarvisHealthGoals(sleepHours: 7.5),
            night: state == "loaded" || state == "sync" || state == "stale"
                ? JarvisSleepTimeline(segments: JarvisHealthPreview.nightStages) : JarvisSleepTimeline(segments: []),
            language: .en
        )
        value.lifts = lifts
        value.liftsLoading = liftsLoading
        value.liftsFailed = liftsFailed
        value.meals = meals
        value.mealsLoading = mealsLoading
        value.mealsFailed = mealsFailed
        value.client = nil
        return value
    }
}
#endif
