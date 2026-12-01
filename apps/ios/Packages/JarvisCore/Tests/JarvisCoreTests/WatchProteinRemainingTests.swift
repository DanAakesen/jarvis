import Foundation
import XCTest
@testable import JarvisCore

final class WatchProteinRemainingTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen")!
        return calendar
    }

    func testRemainingUsesMealDateAndSavedGoal() throws {
        // Already December 1 in the nutrition reader's calendar.
        let now = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-11-30T23:15:00Z"))
        var nutrition = WatchNutritionSnapshot(date: "2026-12-01", proteinGrams: 40.25, proteinGoalGrams: 100)
        let progress = try XCTUnwrap(nutrition.proteinRemaining(at: now, calendar: calendar))
        XCTAssertEqual(progress.grams, 60)
        XCTAssertEqual(progress.fraction, 0.4025, accuracy: 0.00001)
        XCTAssertFalse(progress.isUpperBound)
        let tomorrow = try XCTUnwrap(calendar.date(byAdding: .day, value: 1, to: now))
        XCTAssertNil(nutrition.proteinRemaining(at: tomorrow, calendar: calendar))
        nutrition.proteinGoalGrams = 0
        XCTAssertNil(nutrition.proteinRemaining(at: now, calendar: calendar))
        nutrition.proteinGoalGrams = .infinity
        XCTAssertNil(nutrition.proteinRemaining(at: now, calendar: calendar))
        nutrition.proteinGoalGrams = 100
        nutrition.proteinGrams = -1
        XCTAssertNil(nutrition.proteinRemaining(at: now, calendar: calendar))
    }

    func testPartialProteinIsAnUpperBoundOnlyWhileBelowGoal() {
        let now = Date()
        var nutrition = WatchNutritionSnapshot(date: JarvisTodayTaskLists.dayKey(now, calendar: calendar),
                                              proteinGrams: 70, proteinGoalGrams: 100, partialNutrients: ["fat_grams"])
        XCTAssertEqual(nutrition.proteinRemaining(at: now, calendar: calendar)?.isUpperBound, false)
        nutrition.partialNutrients = ["protein_grams"]
        XCTAssertEqual(nutrition.proteinRemaining(at: now, calendar: calendar),
                       WatchProteinRemaining(grams: 30, fraction: 0.7, isUpperBound: true))
        nutrition.proteinGrams = 105
        XCTAssertEqual(nutrition.proteinRemaining(at: now, calendar: calendar),
                       WatchProteinRemaining(grams: 0, fraction: 1, isUpperBound: false))
    }

    func testMealRowsDistinguishRecordedZeroFromMissingProtein() {
        let now = Date()
        let day = JarvisTodayTaskLists.dayKey(now, calendar: calendar)
        func remaining(_ items: [[String: JSONValue]]) -> WatchProteinRemaining? {
            WatchNutritionSnapshot(date: day, items: items, proteinGoalGrams: 100)
                .proteinRemaining(at: now, calendar: calendar)
        }
        XCTAssertNil(remaining([]))
        var row: [String: JSONValue] = ["meal_date": .string(day), "meal_count": .number(1)]
        XCTAssertNil(remaining([row]))
        row["protein_grams"] = .number(0)
        XCTAssertEqual(remaining([row]), WatchProteinRemaining(grams: 100, fraction: 0, isUpperBound: false))
        row["meal_count"] = .number(0)
        XCTAssertNil(remaining([row]))
    }
}
