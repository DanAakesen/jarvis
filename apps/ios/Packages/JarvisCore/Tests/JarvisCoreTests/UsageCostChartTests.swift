import XCTest
@testable import JarvisCore

final class UsageCostChartTests: XCTestCase {
    // The breakdown is capped and each group carries its most recent event timestamp.
    private let latest = JarvisUsageEntry(agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
        quantity: 100, costDkk: 9, at: "2026-01-31T23:50:00Z")

    func testCalendarPeriodChoicesAndFirstDayOfMonth() {
        XCTAssertEqual(JarvisUsagePeriod.selectablePeriods.map(\.rawValue), ["current_month", "last_month", "all"])
        XCTAssertEqual(JarvisUsagePeriod.default, .currentMonth)
        let report = JarvisUsageReport(period: "current_month", from: "2026-01-01T00:00:00Z",
            to: "2026-01-01T00:00:31Z", entries: [], totalEntries: "1",
            healthCostTotals: [.init(period: "2026-01-01", dkk: 4, estimatedEntries: 0)])
        XCTAssertTrue(report.isValid)
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)
        XCTAssertEqual(summary.buckets.map(\.startKey), ["2026-01-01"])
        XCTAssertEqual(summary.buckets.first?.value, 4)
        XCTAssertEqual(summary.totalValue, 4)
    }

    func testLastMonthFillsEveryDayOfLeapFebruary() {
        let report = JarvisUsageReport(period: "last_month", from: "2024-02-01T00:00:00Z",
            to: "2024-02-29T23:59:59.999Z", entries: [], totalEntries: "2", healthCostTotals: [
                .init(period: "2024-02-01", dkk: 2, estimatedEntries: 0),
                .init(period: "2024-02-29", dkk: 3, estimatedEntries: 1),
            ])
        XCTAssertTrue(report.isValid)
        let summary = JarvisUsageSummary(report: report, period: .lastMonth)
        XCTAssertEqual(summary.buckets.count, 29)
        XCTAssertEqual(summary.buckets.first?.startKey, "2024-02-01")
        XCTAssertEqual(summary.buckets.last?.endKey, "2024-02-29")
        XCTAssertTrue(summary.buckets.allSatisfy { $0.kind == .day && $0.startKey == $0.endKey })
        XCTAssertEqual(summary.buckets.map(\.value), [2] + Array(repeating: 0, count: 27) + [3])
        XCTAssertEqual(summary.totalValue, 5)
    }

    func testAllKeepsSeparateCalendarMonthsBeyondFiveYears() {
        let report = JarvisUsageReport(period: "all", from: nil, to: "2026-01-11T12:00:00Z",
            entries: [], totalEntries: "3", monthlyCostTotals: [
                .init(period: "2020-12", dkk: 4, estimatedEntries: 0),
                .init(period: "2021-01", dkk: 3, estimatedEntries: 0),
                .init(period: "2026-01", dkk: 5, estimatedEntries: 0),
            ])
        let summary = JarvisUsageSummary(report: report, period: .all)
        XCTAssertEqual(summary.buckets.count, 62)
        XCTAssertEqual(summary.buckets.first?.startKey, "2020-12-01")
        XCTAssertEqual(summary.buckets.first?.endKey, "2020-12-31")
        XCTAssertEqual(summary.buckets.last?.startKey, "2026-01-01")
        XCTAssertEqual(summary.buckets.map(\.value), [4, 3] + Array(repeating: 0, count: 59) + [5])
        XCTAssertEqual(summary.totalValue, 12)
    }

    func testDailyCostsUseUtcLedgerDatesAndIncludeOldestPartialDay() {
        let report = JarvisUsageReport(period: "7d", from: "2026-01-24T23:59:00Z", to: "2026-01-31T23:59:00Z",
            entries: [latest], totalEntries: "4", truncated: true, healthCostTotals: [
                .init(period: "2026-01-24", dkk: 11, estimatedEntries: 3),
                .init(period: "2026-01-31", dkk: 9, estimatedEntries: 1)
            ])
        let summary = JarvisUsageSummary(report: report, period: .sevenDays)
        XCTAssertEqual(summary.totalValue, 20)
        XCTAssertTrue(summary.hasEstimates)
        XCTAssertEqual(summary.buckets.first?.startKey, "2026-01-24")
        XCTAssertEqual(summary.buckets.first?.value, 11)
        XCTAssertEqual(summary.buckets.last?.startKey, "2026-01-31")
        XCTAssertEqual(summary.buckets.last?.value, 9)
        XCTAssertEqual(summary.totals(in: summary.buckets.last).tokens, 100)
    }

    func testAllUsesMonthlyLedgerIncludingHistoryBeyondDailyCoverage() {
        let report = JarvisUsageReport(period: "all", from: nil, to: "2026-01-31T23:59:00Z",
            entries: [latest], totalEntries: "1", healthCostTotals: [
                .init(period: "2026-01-31", dkk: 9, estimatedEntries: 1)
            ], monthlyCostTotals: [
                .init(period: "2025-06", dkk: 30, estimatedEntries: 2),
                .init(period: "2026-01", dkk: 9, estimatedEntries: 1)
            ])
        let summary = JarvisUsageSummary(report: report, period: .all)
        XCTAssertEqual(summary.buckets.first?.startKey, "2025-06-01")
        XCTAssertEqual(summary.buckets.first?.value, 30)
        XCTAssertEqual(summary.totalValue, 39)
    }

    func testWeeklyChartEndsAtTheSameCutoffAsTheHeadline() {
        let report = JarvisUsageReport(period: "90d", from: "2026-09-01T21:17:30Z", to: "2026-11-30T21:17:30Z",
            entries: [], totalEntries: "0", healthCostTotals: [
                .init(period: "2026-11-29", dkk: 12, estimatedEntries: 1),
                .init(period: "2026-11-30", dkk: 9, estimatedEntries: 1)
            ])
        let summary = JarvisUsageSummary(report: report, period: .ninetyDays)
        XCTAssertFalse(summary.isEmpty)
        XCTAssertEqual(summary.asOf, JarvisInsightsDates.parse(report.to))
        XCTAssertEqual(summary.buckets.first?.startKey, "2026-09-01")
        XCTAssertEqual(summary.buckets.last?.endKey, "2026-11-30")
        XCTAssertEqual(summary.buckets.last?.value, 9)
        XCTAssertEqual(summary.buckets.reduce(0) { $0 + $1.value }, summary.totalValue)
    }
}
