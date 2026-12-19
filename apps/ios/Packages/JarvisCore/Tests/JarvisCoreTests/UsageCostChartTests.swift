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

    private func decodeReport(pricing: String?, costs: Bool = true) throws -> JarvisUsageReport {
        var json = #"{"period":"current_month","from":"2026-12-01T00:00:00.000Z","to":"2026-12-19T09:00:00.000Z","#
            + #""entries":[],"totalEntries":"0","truncated":false,"toolCalls":[],"codexToolCallsToday":null"#
        if costs {
            json += #","healthCostTotals":[{"period":"2026-12-19","dkk":704.2,"estimatedEntries":0}]"#
        }
        if let pricing { json += #","pricing":\#(pricing)"# }
        return try JSONDecoder().decode(JarvisUsageReport.self, from: Data((json + "}").utf8))
    }

    func testTheServersPricingStatementDecodesAndNamesTheSpendAsAnEstimateWithOneNote() throws {
        // The wire of GET /usage on main: basis, historicalEstimates and unverifiedCosts.
        let report = try decodeReport(pricing:
            #"{"basis":"estimate","historicalEstimates":"may_include_full_rate_cached_input","unverifiedCosts":"excluded"}"#)
        XCTAssertEqual(report.pricing?.basis, "estimate")
        XCTAssertEqual(report.pricing?.historicalEstimates, "may_include_full_rate_cached_input")
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)
        XCTAssertEqual(summary.totalValue, 704.2, accuracy: 0.001)
        XCTAssertTrue(summary.showsEstimatedCost, "an estimate is named even when no record is marked estimated")
        XCTAssertEqual(summary.estimateNoteKey, .usageEstimateNoteCachedInput)
        XCTAssertEqual(
            JarvisInsightsLocalization.format(.usageEstimatedCaption, language: .en, "This month"),
            "Estimated · This month"
        )
        let note = JarvisInsightsLocalization.string(.usageEstimateNoteCachedInput, language: .en)
        XCTAssertTrue(note.contains("Older estimates may count cached input at full price. See Azure for billed usage."))

        // The report survives the cache round trip with the statement intact.
        let again = try JSONDecoder().decode(JarvisUsageReport.self, from: JSONEncoder().encode(report))
        XCTAssertEqual(again.pricing, report.pricing)
    }

    func testAnOlderServerAndAnUnknownPricingWordKeepTheReportReadable() throws {
        let older = JarvisUsageSummary(report: try decodeReport(pricing: nil), period: .currentMonth)
        XCTAssertNil(older.pricing)
        XCTAssertFalse(older.showsEstimatedCost, "nothing says these costs are estimates")
        XCTAssertEqual(older.estimateNoteKey, .usageEstimateNote)

        for odd in [#"{"basis":"actual","historicalEstimates":"corrected"}"#, #""estimate""#, "null", "{}"] {
            let report = try decodeReport(pricing: odd)
            let summary = JarvisUsageSummary(report: report, period: .currentMonth)
            XCTAssertEqual(summary.totalValue, 704.2, accuracy: 0.001, odd)
            XCTAssertFalse(summary.showsEstimatedCost, odd)
            XCTAssertEqual(summary.estimateNoteKey, .usageEstimateNote, odd)
        }

        // A day total marked estimated is an estimate even from a server that sends no pricing.
        let flagged = JarvisUsageReport(period: "current_month", from: nil, to: "2026-12-19T09:00:00Z",
            entries: [], totalEntries: "0", healthCostTotals: [.init(period: "2026-12-19", dkk: 3, estimatedEntries: 2)])
        XCTAssertTrue(JarvisUsageSummary(report: flagged, period: .currentMonth).showsEstimatedCost)
    }

    func testATokenOnlyReportIsNeverCalledEstimatedAndCarriesNoPricingNote() throws {
        let report = try decodeReport(
            pricing: #"{"basis":"estimate","historicalEstimates":"may_include_full_rate_cached_input"}"#, costs: false)
        let tokens = JarvisUsageEntry(agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
            quantity: 1200, costDkk: nil, at: "2026-12-19T08:00:00Z")
        let summary = JarvisUsageSummary(
            report: JarvisUsageReport(period: report.period, from: report.from, to: report.to,
                entries: [tokens], totalEntries: "1", pricing: report.pricing),
            period: .currentMonth)
        XCTAssertFalse(summary.usesCost)
        XCTAssertFalse(summary.showsEstimatedCost)
        XCTAssertNil(summary.estimateNoteKey)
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

    func testUsdTokensModelsAndFeatureBreakdownStayTruthful() {
        let entries = [
            JarvisUsageEntry(
                projectId: "p1", projectName: "Core", agent: "jarvis", source: "jarvis_model",
                metric: "input_tokens", quantity: 12_000, costUsd: 0.12, costDkk: 0.84,
                role: "chat", model: "gpt-5.4", at: "2026-11-29T10:00:00Z"
            ),
            JarvisUsageEntry(
                projectId: "p1", projectName: "Core", agent: "jarvis", source: "jarvis_model",
                metric: "output_tokens", quantity: 3_000, costUsd: 0.08, costDkk: 0.56,
                role: "chat", model: "gpt-5.4", at: "2026-11-29T10:01:00Z"
            ),
            JarvisUsageEntry(
                agent: "jarvis", source: "voice", metric: "turns", quantity: 4,
                costUsd: 0.25, costDkk: 1.75, role: "voice", model: "gpt-realtime-1.5",
                at: "2026-11-30T09:00:00Z"
            ),
            JarvisUsageEntry(
                agent: "copilot", source: "copilot", metric: "premium_requests", quantity: 3,
                costUsd: nil, costDkk: nil, at: "2026-11-30T11:00:00Z"
            ),
        ]
        let report = JarvisUsageReport(
            period: "7d", from: "2026-11-24T00:00:00Z", to: "2026-11-30T12:00:00Z",
            entries: entries, totalEntries: "4", healthCostTotals: [
                .init(period: "2026-11-29", dkk: 1.40, usd: 0.20, estimatedEntries: 0),
                .init(period: "2026-11-30", dkk: 1.75, usd: 0.25, estimatedEntries: 0),
            ]
        )
        XCTAssertTrue(report.isValid)
        let summary = JarvisUsageSummary(report: report, period: .sevenDays)

        XCTAssertTrue(summary.hasUsdCosts)
        XCTAssertEqual(summary.totalCost(in: .dkk) ?? -1, 3.15, accuracy: 0.001)
        XCTAssertEqual(summary.totalCost(in: .usd) ?? -1, 0.45, accuracy: 0.001)
        XCTAssertEqual(summary.copilotPremiumRequests, 3)

        let tokens = summary.tokenTotals()
        XCTAssertEqual(tokens.inputTokens, 12_000)
        XCTAssertEqual(tokens.outputTokens, 3_000)
        XCTAssertEqual(tokens.totalTokens, 15_000)

        let models = summary.modelRows()
        XCTAssertEqual(models.map(\.model), ["gpt-realtime-1.5", "gpt-5.4"])
        XCTAssertEqual(models[1].inputTokens, 12_000)
        XCTAssertEqual(models[1].outputTokens, 3_000)
        XCTAssertEqual(models[1].cost(in: .usd) ?? -1, 0.20, accuracy: 0.001)

        let features = summary.breakdownSlices(tab: .feature, currency: .usd)
        XCTAssertEqual(features.map(\.name), ["Voice", "Chat"])
        XCTAssertEqual(features.first?.value ?? -1, 0.25, accuracy: 0.001)
    }

    func testUsdUsesBackendTotalsWhenTruncatedAndSuppressesPartialEntrySums() {
        let truncatedReport = JarvisUsageReport(
            period: "7d", from: "2026-11-24T00:00:00Z", to: "2026-11-30T12:00:00Z",
            entries: [
                JarvisUsageEntry(
                    agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
                    quantity: 5_000, costUsd: 1.00, costDkk: 7.00, at: "2026-11-30T10:00:00Z"
                ),
            ],
            totalEntries: "1250",
            truncated: true,
            healthCostTotals: [
                .init(period: "2026-11-30", dkk: 14.00, usd: 2.00, estimatedEntries: 0),
            ]
        )
        let truncatedSummary = JarvisUsageSummary(report: truncatedReport, period: .sevenDays)
        XCTAssertTrue(truncatedSummary.hasUsdCosts)
        XCTAssertEqual(truncatedSummary.totalCost(in: .usd) ?? -1, 2.00, accuracy: 0.001)
        let usdSourceLast = truncatedSummary.sourceBuckets(currency: .usd).last
        XCTAssertEqual(usdSourceLast?.total ?? -1, 2.00, accuracy: 0.001)
        XCTAssertEqual(usdSourceLast?.bySource["other"] ?? -1, 1.00, accuracy: 0.001)

        let partialEntriesReport = JarvisUsageReport(
            period: "7d", from: "2026-11-24T00:00:00Z", to: "2026-11-30T12:00:00Z",
            entries: [
                JarvisUsageEntry(
                    taskId: "t1", taskTitle: "Task with USD", agent: "jarvis", source: "jarvis_model",
                    metric: "input_tokens", quantity: 1_000, costUsd: 1.00, costDkk: 7.00, at: "2026-11-30T09:00:00Z"
                ),
                JarvisUsageEntry(
                    taskId: "t2", taskTitle: "Task missing USD", agent: "codex", source: "codex",
                    metric: "turns", quantity: 2, costUsd: nil, costDkk: 21.00, at: "2026-11-30T10:00:00Z"
                ),
            ],
            totalEntries: "2",
            healthCostTotals: [
                .init(period: "2026-11-30", dkk: 28.00, estimatedEntries: 0),
            ]
        )
        let partialSummary = JarvisUsageSummary(report: partialEntriesReport, period: .sevenDays)
        XCTAssertFalse(partialSummary.hasUsdCosts)
        XCTAssertNil(partialSummary.totalCost(in: .usd))

        let dkkTasks = partialSummary.topTasks(currency: .dkk, limit: nil)
        XCTAssertEqual(dkkTasks.map(\.id), ["t2", "t1"])
        XCTAssertTrue(dkkTasks.allSatisfy(\.hasValue))

        let usdTasks = partialSummary.topTasks(currency: .usd, limit: nil)
        XCTAssertEqual(usdTasks.map(\.id), ["t1", "t2"])
        XCTAssertEqual(usdTasks[0].value, 1.00, accuracy: 0.001)
        XCTAssertTrue(usdTasks[0].hasValue)
        XCTAssertFalse(usdTasks[1].hasValue)
        XCTAssertEqual(usdTasks[1].value, 0)
    }

    func testUsdReturnsNilWhenReportCarriesNoUsdCosts() {
        let report = JarvisUsageReport(
            period: "7d", from: "2026-01-24T00:00:00Z", to: "2026-01-31T23:59:00Z",
            entries: [latest], totalEntries: "1", healthCostTotals: [
                .init(period: "2026-01-31", dkk: 9, estimatedEntries: 0),
            ]
        )
        let summary = JarvisUsageSummary(report: report, period: .sevenDays)
        XCTAssertFalse(summary.hasUsdCosts)
        XCTAssertNil(summary.totalCost(in: .usd))
        XCTAssertEqual(summary.totalCost(in: .dkk), 9)
    }

    /// A phone's month holds about 1000 entries (the server's cap). The page asks for every day's breakdown on each
    /// redraw; that used to parse each date again for each day and froze the app for many seconds (#2435).
    func testAFullMonthOfEntriesSplitsIntoDaysQuickly() {
        let entries = (0..<1_000).map { index in
            JarvisUsageEntry(agent: "jarvis", source: index.isMultiple(of: 2) ? "jarvis_model" : "voice",
                metric: index.isMultiple(of: 3) ? "output_tokens" : "input_tokens", quantity: 10,
                costDkk: 0.5, model: "model-\(index % 4)",
                at: String(format: "2026-11-%02dT%02d:%02d:00.000Z", index % 30 + 1, index % 24, index % 60))
        }
        let report = JarvisUsageReport(period: "current_month", from: "2026-11-01T00:00:00Z",
            to: "2026-11-30T23:59:00Z", entries: entries, totalEntries: "1000")
        let started = Date()
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)
        let days = summary.sourceBuckets(currency: .dkk)
        let tokens = summary.tokenBuckets
        let perDay = summary.buckets.map { summary.modelRows(in: $0).count + summary.topTasks(in: $0).count }
        let seconds = Date().timeIntervalSince(started)

        XCTAssertEqual(days.count, 30)
        XCTAssertEqual(days.reduce(0) { $0 + $1.total }, 500, accuracy: 0.001)
        XCTAssertEqual(tokens.reduce(0) { $0 + $1.totalTokens }, 10_000)
        XCTAssertEqual(summary.entries(in: summary.buckets[0]).count, 34)
        XCTAssertEqual(perDay.count, 30)
        XCTAssertLessThan(seconds, 2, "a month of usage took \(seconds) s to split into days")
    }
}
