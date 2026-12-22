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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .currentMonth)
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

    func testTheReported704DkkIsWithheldWhenTheServerStatesTheCachedInputCaveat() throws {
        // The wire of GET /usage on main: basis, historicalEstimates and unverifiedCosts.
        let report = try decodeReport(pricing:
            #"{"basis":"estimate","historicalEstimates":"may_include_full_rate_cached_input","unverifiedCosts":"excluded"}"#)
        XCTAssertEqual(report.pricing?.historicalEstimates, "may_include_full_rate_cached_input")
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)
        XCTAssertTrue(summary.costsWithheld)
        XCTAssertFalse(summary.usesCost)
        XCTAssertNil(summary.totalCost(in: .dkk), "704.2 DKK is not shown as the Tasks total")
        XCTAssertNil(summary.totalCost(in: .usd))
        XCTAssertFalse(summary.hasUsdCosts)
        XCTAssertFalse(summary.showsEstimatedCost)
        XCTAssertNil(summary.estimateNoteKey)
        XCTAssertEqual(summary.costsWithheldNoteKey, .usageCostsWithheldCachedInput)
        XCTAssertTrue(summary.isEmpty, "totals alone carry no observed activity to show")
        XCTAssertEqual(
            JarvisInsightsLocalization.string(.usageCostsWithheldCachedInput, language: .en),
            "Older estimates may count cached input at full price. See Azure for billed usage."
        )
        let phrase = JarvisUsagePagePhrase.make(summary, language: .en).segments.map(\.text).joined()
        XCTAssertFalse(phrase.contains("704") || phrase.contains("DKK"), phrase)

        // The report survives the cache round trip with the statement intact.
        let again = try JSONDecoder().decode(JarvisUsageReport.self, from: JSONEncoder().encode(report))
        XCTAssertEqual(again.pricing, report.pricing)
    }

    func testMissingOlderOrUnknownPricingStatementsWithholdTheCostsAsUnverified() throws {
        for pricing in [nil, "null", "{}", #""estimate""#, #"{"basis":"estimate"}"#,
                        #"{"basis":"actual","historicalEstimates":"corrected"}"#] {
            let summary = JarvisUsageSummary(report: try decodeReport(pricing: pricing), period: .currentMonth)
            XCTAssertTrue(summary.costsWithheld, pricing ?? "missing")
            XCTAssertNil(summary.totalCost(in: .dkk), pricing ?? "missing")
            XCTAssertEqual(summary.costsWithheldNoteKey, .usageCostsWithheldUnverified, pricing ?? "missing")
        }
        XCTAssertEqual(
            JarvisInsightsLocalization.string(.usageCostsWithheldUnverified, language: .en),
            "These costs cannot be verified here. See Azure for billed usage."
        )
    }

    func testCostsShowAsAnEstimateOnlyWhenTheServerVouchesForTheHistory() throws {
        let report = try decodeReport(pricing: #"{"basis":"estimate","historicalEstimates":"none"}"#)
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)
        XCTAssertFalse(summary.costsWithheld)
        XCTAssertEqual(try XCTUnwrap(summary.totalCost(in: .dkk)), 704.2, accuracy: 0.001)
        XCTAssertTrue(summary.showsEstimatedCost)
        XCTAssertEqual(summary.estimateNoteKey, .usageEstimateNote)
        XCTAssertNil(summary.costsWithheldNoteKey)
        XCTAssertEqual(
            JarvisInsightsLocalization.format(.usageEstimatedCaption, language: .en, "This month"),
            "Estimated · This month"
        )
    }

    func testWithheldCostsKeepTheObservedActivityAndDropEveryAmount() {
        let entries = [
            JarvisUsageEntry(taskId: "t1", taskTitle: "Task", agent: "jarvis", source: "jarvis_model", metric: "input_tokens", quantity: 1200,
                costUsd: 1.4, costDkk: 9.5, model: "gpt-x", at: "2026-12-18T08:00:00Z"),
            JarvisUsageEntry(taskId: "t1", taskTitle: "Task", agent: "jarvis", source: "jarvis_model", metric: "output_tokens", quantity: 300,
                costUsd: 0.4, costDkk: 3, model: "gpt-x", at: "2026-12-19T08:00:00Z"),
        ]
        let caveat = JarvisUsagePricing(basis: "estimate", historicalEstimates: JarvisUsagePricing.cachedInputCaveat)
        let report = JarvisUsageReport(period: "current_month", from: "2026-12-01T00:00:00Z",
            to: "2026-12-19T09:00:00Z", entries: entries, totalEntries: "2",
            healthCostTotals: [.init(period: "2026-12-18", dkk: 600, usd: 90, estimatedEntries: 0),
                               .init(period: "2026-12-19", dkk: 104.2, usd: 15, estimatedEntries: 0)],
            pricing: caveat)
        let summary = JarvisUsageSummary(report: report, period: .currentMonth)

        XCTAssertTrue(summary.costsWithheld)
        XCTAssertFalse(summary.isEmpty)
        XCTAssertEqual(summary.totalValue, 2, "the headline counts records, never the 704.2 of the totals")
        XCTAssertEqual(summary.buckets.map(\.value).reduce(0, +), 2)
        XCTAssertEqual(summary.buckets.map(\.value).max(), 1)
        XCTAssertNil(summary.totalUsdCost)
        XCTAssertTrue(summary.usdBuckets.isEmpty)
        let tokens = summary.tokenTotals(in: nil)
        XCTAssertEqual(tokens.inputTokens, 1200)
        XCTAssertEqual(tokens.outputTokens, 300)

        let model = summary.modelRows(in: nil).first
        XCTAssertEqual(model?.model, "gpt-x")
        XCTAssertEqual(model?.inputTokens, 1200)
        XCTAssertNil(model?.cost(in: .dkk))
        XCTAssertNil(model?.cost(in: .usd))

        for currency in JarvisUsageCurrency.allCases {
            XCTAssertEqual(summary.sourceBuckets(currency: currency).map(\.total).reduce(0, +), 2, "\(currency)")
            let slices = summary.breakdownSlices(tab: .feature, currency: currency, in: nil)
            XCTAssertEqual(slices.map(\.value).reduce(0, +), 1500, "observed tokens, never the 12.5 DKK of the entries")
            XCTAssertEqual(slices.map(\.records).reduce(0, +), 2)
            XCTAssertEqual(summary.topTasks(currency: currency, in: nil, limit: nil).map(\.value).reduce(0, +), 1500)
        }
        XCTAssertNil(summary.value(in: nil, currency: .usd))
    }

    private func screenshotReport(pricing: JarvisUsagePricing?) -> JarvisUsageReport {
        // Chat 701 DKK (Terra 699), Voice 3.17 DKK with no tokens, Vision 0.06 DKK, and an explicit zero for Embeddings.
        let entries = [
            JarvisUsageEntry(taskId: "a", taskTitle: "Chat", agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
                quantity: 1000, costDkk: 699, role: "chat", model: "terra", at: "2026-12-18T08:00:00Z"),
            JarvisUsageEntry(taskId: "a", taskTitle: "Chat", agent: "jarvis", source: "jarvis_model", metric: "output_tokens",
                quantity: 10, costDkk: 2, role: "chat", model: "small", at: "2026-12-18T09:00:00Z"),
            JarvisUsageEntry(agent: "jarvis", source: "voice", metric: "minutes",
                quantity: 12, costDkk: 3.17, role: "voice", model: "transcribe", at: "2026-12-18T10:00:00Z"),
            JarvisUsageEntry(agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
                quantity: 5, costDkk: 0.06, role: "vision", model: "vision-x", at: "2026-12-18T11:00:00Z"),
            JarvisUsageEntry(agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
                quantity: 0, costDkk: nil, role: "embeddings", model: "embed", at: "2026-12-18T12:00:00Z"),
        ]
        return JarvisUsageReport(period: "current_month", from: "2026-12-01T00:00:00Z", to: "2026-12-19T09:00:00Z",
            entries: entries, totalEntries: "5",
            healthCostTotals: [.init(period: "2026-12-18", dkk: 704.23, estimatedEntries: 0)], pricing: pricing)
    }

    func testWithheldBreakdownRanksByReportedTokensAndNeverCallsATokenlessRowUnused() {
        let caveat = JarvisUsagePricing(basis: "estimate", historicalEstimates: JarvisUsagePricing.cachedInputCaveat)
        let summary = JarvisUsageSummary(report: screenshotReport(pricing: caveat), period: .currentMonth)
        XCTAssertEqual(summary.breakdownMeasure, .tokens)

        for tab in JarvisUsageBreakdownTab.allCases {
            let slices = summary.breakdownSlices(tab: tab, currency: .dkk, in: nil)
            XCTAssertFalse(slices.contains { $0.value == 701 || $0.value == 699 || $0.value == 3.17 }, "no DKK amount: \(tab)")
        }
        let features = summary.breakdownSlices(tab: .feature, currency: .dkk, in: nil)
        XCTAssertEqual(features.map(\.id), ["role:chat", "role:vision", "role:embeddings", "role:voice"])
        XCTAssertEqual(features.map(\.value), [1010, 5, 0, 0])
        XCTAssertEqual(features.map(\.records), [2, 1, 1, 1])
        XCTAssertEqual(features.map(\.hasValue), [true, true, true, false], "no tokens reported is not zero tokens")
        XCTAssertEqual(features.map(\.shareText), [">99%", "<1%", "0%", nil])
        XCTAssertNil(features[3].fraction)

        let models = summary.modelRows(in: nil)
        XCTAssertEqual(models.first?.model, "terra")
        XCTAssertEqual(models.first(where: { $0.model == "transcribe" })?.hasTokens, false)
        XCTAssertEqual(models.first(where: { $0.model == "embed" })?.hasTokens, true)

        let tasks = summary.topTasks(currency: .dkk, in: nil, limit: nil)
        XCTAssertEqual(tasks.first?.value, 1010)
        XCTAssertEqual(tasks.first?.records, 2)
        XCTAssertEqual(tasks.filter { !$0.hasValue }.count, 1, "the voice activity is listed with no tokens, not dropped")
    }

    func testVouchedSharesNeverRoundASmallPositiveToZeroOrADominantPartTo100() throws {
        let summary = JarvisUsageSummary(report: screenshotReport(pricing: nil).vouched(), period: .currentMonth)
        XCTAssertEqual(summary.breakdownMeasure, .cost)
        let features = summary.breakdownSlices(tab: .feature, currency: .dkk, in: nil)
        XCTAssertEqual(features.map(\.id), ["role:chat", "role:voice", "role:vision"])
        XCTAssertEqual(features.map(\.value), [701, 3.17, 0.06])
        XCTAssertEqual(features.map(\.shareText), [">99%", "<1%", "<1%"])
        XCTAssertEqual(try XCTUnwrap(features[0].fraction), 701 / 704.23, accuracy: 0.000001)
        XCTAssertEqual(summary.modelRows(in: nil).first?.model, "terra")
        XCTAssertEqual(summary.modelRows(in: nil).first?.costDkk, 699)

        XCTAssertEqual(JarvisUsageSlice.shareText(0), "0%")
        XCTAssertEqual(JarvisUsageSlice.shareText(0.00009), "<1%")
        XCTAssertEqual(JarvisUsageSlice.shareText(0.0125), "1%")
        XCTAssertEqual(JarvisUsageSlice.shareText(0.5), "50%")
        XCTAssertEqual(JarvisUsageSlice.shareText(0.9899), "99%")
        XCTAssertEqual(JarvisUsageSlice.shareText(0.9951), ">99%")
        XCTAssertEqual(JarvisUsageSlice.shareText(1), "100%")
    }

    func testTokenTotalsAreRawSumsAndCompactCountsRoundOnlyAtTheEnd() {
        let caveat = JarvisUsagePricing(basis: "estimate", historicalEstimates: JarvisUsagePricing.cachedInputCaveat)
        let summary = JarvisUsageSummary(report: screenshotReport(pricing: caveat), period: .currentMonth)
        let totals = summary.tokenTotals(in: nil)
        XCTAssertEqual(totals.inputTokens, 1005)
        XCTAssertEqual(totals.outputTokens, 10)
        XCTAssertEqual(totals.totalTokens, 1015)
        XCTAssertEqual(summary.totals(in: nil).tokens, 1015)
        XCTAssertEqual(
            summary.totals(in: nil).minutesBySource, ["voice": 12],
            "recorded minutes are kept without costs, as voice time"
        )
        XCTAssertEqual(summary.totals(in: nil).sandboxMinutes, 0)

        let en = Locale(identifier: "en_US")
        XCTAssertEqual(JarvisUsageCount.compact(9_999, locale: en), "9,999")
        XCTAssertEqual(JarvisUsageCount.compact(12_345, locale: en), "12.3k")
        XCTAssertEqual(JarvisUsageCount.compact(999_960, locale: en), "1.0M")
        XCTAssertEqual(JarvisUsageCount.compact(999_940, locale: en), "999.9k")
    }

    func testMixedSourcesKeepTheirOwnMinutesAndVoiceMinutesAreNeverReadAsSandboxOrLive() {
        let recorded: [(String, Double)] = [("voice", 30), ("sandbox", 12), ("voice", 14.5), ("codex", 0)]
        let entries = recorded.map { source, quantity in
            JarvisUsageEntry(agent: "jarvis", source: source, metric: "minutes",
                quantity: quantity, costDkk: nil, at: "2026-12-19T08:00:00Z")
        }
        let summary = JarvisUsageSummary(
            report: JarvisUsageReport(period: "7d", from: "2026-12-12T00:00:00Z", to: "2026-12-19T09:00:00Z",
                entries: entries, totalEntries: "4"),
            period: .sevenDays)

        XCTAssertEqual(summary.totals(in: nil).minutesBySource, ["voice": 44.5, "sandbox": 12])
        XCTAssertEqual(summary.totals(in: nil).sandboxMinutes, 12)
        XCTAssertEqual(summary.liveUsage, .notReported, "ledger voice minutes are not Live usage")
    }

    func testVoiceAndMaiSurfaceAmountsFollowTheUsageHistoryWhilePiAndProactiveStay() {
        for key in ["realtime", "mai"] {
            XCTAssertFalse(JarvisSpendingBreakdown.showsAmount(forSurface: key, usageCostsVouched: false), key)
            XCTAssertTrue(JarvisSpendingBreakdown.showsAmount(forSurface: key, usageCostsVouched: true), key)
        }
        for key in ["pi", "proactive"] {
            XCTAssertTrue(JarvisSpendingBreakdown.showsAmount(forSurface: key, usageCostsVouched: false), key)
        }
    }

    func testATokenOnlyReportIsNeverWithheldOrCalledEstimated() throws {
        let report = try decodeReport(
            pricing: #"{"basis":"estimate","historicalEstimates":"may_include_full_rate_cached_input"}"#, costs: false)
        let tokens = JarvisUsageEntry(agent: "jarvis", source: "jarvis_model", metric: "input_tokens",
            quantity: 1200, costDkk: nil, at: "2026-12-19T08:00:00Z")
        let summary = JarvisUsageSummary(
            report: JarvisUsageReport(period: report.period, from: report.from, to: report.to,
                entries: [tokens], totalEntries: "1", pricing: report.pricing),
            period: .currentMonth)
        XCTAssertFalse(summary.usesCost)
        XCTAssertFalse(summary.costsWithheld, "no cost was reported, so none was withheld")
        XCTAssertNil(summary.costsWithheldNoteKey)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .lastMonth)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .all)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .sevenDays)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .all)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .ninetyDays)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .sevenDays)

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
        let truncatedSummary = JarvisUsageSummary(report: truncatedReport.vouched(), period: .sevenDays)
        XCTAssertTrue(truncatedSummary.hasUsdCosts)
        XCTAssertEqual(truncatedSummary.totalCost(in: .usd) ?? -1, 2.00, accuracy: 0.001)
        let usdSourceLast = truncatedSummary.sourceBuckets(currency: .usd).last
        XCTAssertEqual(usdSourceLast?.total ?? -1, 2.00, accuracy: 0.001)
        XCTAssertEqual(usdSourceLast?.bySource["other"] ?? -1, 1.00, accuracy: 0.001)
        XCTAssertEqual(
            truncatedSummary.partialTotalsNote(language: .default),
            "Showing the latest 1 of 1250 records, so totals counted from them are incomplete."
        )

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
        let partialSummary = JarvisUsageSummary(report: partialEntriesReport.vouched(), period: .sevenDays)
        XCTAssertNil(partialSummary.partialTotalsNote(language: .default))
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .sevenDays)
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
        let summary = JarvisUsageSummary(report: report.vouched(), period: .currentMonth)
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

extension JarvisUsageReport {
    /// The same report as a server that vouches for its stored costs would send it, for tests of the cost views.
    func vouched() -> JarvisUsageReport {
        JarvisUsageReport(
            period: period, from: from, to: to, codexToolCallsToday: codexToolCallsToday, entries: entries,
            totalEntries: totalEntries, truncated: truncated, dailyToolUsage: dailyToolUsage,
            healthToolUsage: healthToolUsage, toolCalls: toolCalls, healthCostTotals: healthCostTotals,
            monthlyCostTotals: monthlyCostTotals,
            pricing: JarvisUsagePricing(basis: JarvisUsagePricing.estimateBasis, historicalEstimates: JarvisUsagePricing.verifiedHistory),
            liveUsage: liveUsage
        )
    }
}
