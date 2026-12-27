import Foundation

/// The newest dated body reading of one measure and how it changed inside the selected period. Recorded readings
/// only: never a period average, never a filled gap.
public struct JarvisHealthBodyReading: Equatable, Identifiable, Sendable {
    public enum Measure: String, CaseIterable, Sendable { case fatMass, leanMass, weight, bodyFat }

    /// The newest reading minus the first one inside the period, taken on `since`.
    public struct Change: Equatable, Sendable {
        public let value: Double
        public let since: String
    }

    public let measure: Measure
    public let day: String
    public let value: Double
    public let unit: String
    /// nil unless the newest reading is inside the period and an earlier day of the period has one too.
    public let change: Change?
    public var id: Measure { measure }
}

/// The body series read out of the `/health/query` rows once; `latest(in:)` picks what a period shows.
public struct JarvisHealthBodyReadings: Equatable, Sendable {
    private struct Point: Equatable, Sendable {
        let day: String
        let value: Double
        let unit: String
    }

    private let series: [JarvisHealthBodyReading.Measure: [Point]]

    /// `progress` only supplies the readings the server rejected as another baseline (`excludedReadings`); its own
    /// figures are not used. A year of rows ending `today` is read.
    public init(
        weight: [[String: JSONValue]], bodyFat: [[String: JSONValue]], leanMass: [[String: JSONValue]],
        progress: [JarvisHealthProgress?], today: String
    ) {
        var rejected: [String: Set<String>] = [:]
        for case let value? in progress {
            for day in value.days + value.previousDays {
                for key in day.excludedReadings ?? [] { rejected[key, default: []].insert(day.date) }
            }
        }
        guard let start = JarvisHealthDays.adding(-365, to: today),
              let year = JarvisHealthPeriod(startDate: start, endDate: today) else {
            series = [:]
            return
        }
        func points(_ rows: [[String: JSONValue]], excluding key: String) -> [Point] {
            var byDay: [String: Point] = [:]
            for reading in JarvisBodyTrend(rows: rows, period: year).readings
            where reading.value > 0 && rejected[key]?.contains(reading.day) != true {
                byDay[reading.day] = Point(day: reading.day, value: reading.value, unit: reading.unit)
            }
            return byDay.values.sorted { $0.day < $1.day }
        }
        let weights = points(weight, excluding: "weightKg")
        let fats = points(bodyFat.map(Self.inPercent), excluding: "bodyFatPercent").filter { $0.value < 100 }
        let fatByDay = Dictionary(fats.map { ($0.day, $0) }) { _, newest in newest }
        // Fat mass is not stored: weight and body fat from the same day, as the server computes it.
        let fatMass = weights.compactMap { weight -> Point? in
            guard weight.unit == "kg", let fat = fatByDay[weight.day], fat.unit == "%" else { return nil }
            return Point(day: weight.day, value: (weight.value * fat.value).rounded() / 100, unit: "kg")
        }
        series = [
            .weight: weights, .bodyFat: fats, .fatMass: fatMass,
            .leanMass: points(leanMass, excluding: "leanBodyMassKg"),
        ]
    }

    /// One row per measure that has a reading, in a fixed order. The newest reading is shown even when it is older
    /// than the period (it carries its date); the change stays inside the period.
    public func latest(in window: JarvisHealthWindow) -> [JarvisHealthBodyReading] {
        JarvisHealthBodyReading.Measure.allCases.compactMap { measure in
            guard let points = series[measure], let newest = points.last else { return nil }
            let inside = points.filter { window.contains($0.day) && $0.unit == newest.unit }
            var change: JarvisHealthBodyReading.Change?
            if window.contains(newest.day), let first = inside.first, first.day < newest.day {
                change = .init(value: newest.value - first.value, since: first.day)
            }
            return JarvisHealthBodyReading(
                measure: measure, day: newest.day, value: newest.value, unit: newest.unit, change: change
            )
        }
    }

    /// Body fat may be stored as a fraction of one; it is shown in percent.
    private static func inPercent(_ row: [String: JSONValue]) -> [String: JSONValue] {
        guard case .string(let unit) = row["unit"] else { return row }
        var row = row
        switch unit.lowercased() {
        case "fraction", "1":
            for key in ["value", "avg_value"] {
                if case .number(let number) = row[key] { row[key] = .number(number * 100) }
            }
        case "percent", "%":
            break
        default:
            return row
        }
        row["unit"] = .string("%")
        return row
    }
}
