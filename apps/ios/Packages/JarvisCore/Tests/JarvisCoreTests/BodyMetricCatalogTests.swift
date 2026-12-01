import XCTest
@testable import JarvisCore

final class BodyMetricCatalogTests: XCTestCase {
    func testMeasurementListSortsAcrossSourcesAndYearsUsingCopenhagenDays() throws {
        func reading(_ date: String, _ value: Double) -> [String: JSONValue] {
            ["metric_date": .string(date), "value": .number(value), "unit": .string("kg")]
        }
        let january = reading("2026-01-06", 81)
        let november = reading("2026-11-24", 82)
        let sameLocalDay = reading("2026-11-23T23:30:00Z", 83)
        let previousYear = reading("2025-12-31", 84)
        let rows = [january, november, previousYear, sameLocalDay]
        let ordered = JarvisHealthLogic.measurementsNewestFirst(rows)
        XCTAssertEqual(ordered, [november, sameLocalDay, january, previousYear])

        let period = try XCTUnwrap(JarvisHealthPeriod(startDate: "2025-12-31", endDate: "2026-11-24"))
        let chart = JarvisBodyTrend(rows: ordered, period: period)
        XCTAssertEqual(chart.readings.map(\.day), ["2025-12-31", "2026-01-06", "2026-11-24", "2026-11-24"])
    }

    func testWeightUsesAliasWithNewestMeasurementDay() {
        let native: [String: JSONValue] = ["metric_name": .string("body_mass"), "last_date": .string("2026-01-01")]
        let imported: [String: JSONValue] = ["metric_name": .string("weight_body_mass"), "last_date": .string("2026-01-03")]
        let other: [String: JSONValue] = ["metric_name": .string("lean_body_mass"), "last_date": .string("2026-01-04")]
        for rows in [[native, imported, other], [other, imported, native]] {
            XCTAssertEqual(JarvisHealthLogic.latestBodyMetric(in: rows, matching: .weight), "weight_body_mass")
            XCTAssertNil(JarvisHealthLogic.latestBodyMetric(in: rows, matching: .fatPercent))
        }
    }
}
