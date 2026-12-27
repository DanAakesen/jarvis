import Foundation
import XCTest
@testable import JarvisCore

/// The Live 1.2 usage in `GET /usage`, read offline from the shared contract's fixture cases (embedded here: no
/// server, no mailbox and no paid call). It checks that provider seconds, measured time, cost and closure stay four
/// separate statements, that an unknown figure is never zero, and that a bad Live section never fails the report.
final class JarvisLiveUsageTests: XCTestCase {
    func testPrepareUsageOffTheUIActorKeepsTheEntireReport() async throws {
        let row = #"{"agent":"jarvis","source":"jarvis_model","metric":"input_tokens","quantity":100,"costUsd":0.05,"costDkk":0.35,"at":"2026-04-14T09:15:00Z","estimated":true}"#
        let entries = Array(repeating: row, count: 1000).joined(separator: ",")
        let data = Data("""
        {"period":"today","from":"2026-04-14T00:00:00Z","to":"2026-04-14T10:00:00Z","entries":[\(entries)],"totalEntries":"1000","truncated":false}
        """.utf8)
        let report = try JSONDecoder().decode(JarvisUsageReport.self, from: data)
        let expected = JarvisUsageSummary(report: report, period: .today)
        let prepared = await JarvisUsageSummary.prepare(report: report, period: .today)
        XCTAssertEqual(prepared, expected)
        XCTAssertEqual(prepared.entries.count, 1000)
    }

    private let endedUnconfirmed = #"""
    {"model":"gpt-live-1.2","calls":2,"providerSeconds":262,"unreportedCalls":0,"elapsedSeconds":291.4,
    "cost":{"status":"unverified","usd":null,"dkk":null},"unconfirmedCalls":2,"mayStillBeCharging":true,
    "recent":[
    {"jarvisSessionId":"9b2e4d70-1c3a-4f86-8e5b-0a7d6c9f2b13","epoch":1,"startedAt":"2026-07-14T09:06:40.000Z","endedAt":"2026-07-14T09:07:41.000Z","elapsedSeconds":61,"providerSeconds":46,"providerSecondsFinal":false,"closure":"unconfirmed"},
    {"jarvisSessionId":"3f6a9c1e-7b2d-4e58-9f0a-5d1c2b8e4a71","epoch":1,"startedAt":"2026-07-14T09:00:00.000Z","endedAt":"2026-07-14T09:03:50.400Z","elapsedSeconds":230.4,"providerSeconds":216,"providerSecondsFinal":false,"closure":"unconfirmed"}]}
    """#

    private let partlyReported = #"""
    {"model":"gpt-live-1.2","calls":2,"providerSeconds":216,"unreportedCalls":1,"elapsedSeconds":291.4,
    "cost":{"status":"unverified","usd":null,"dkk":null},"unconfirmedCalls":1,"mayStillBeCharging":true,
    "recent":[
    {"jarvisSessionId":"9b2e4d70-1c3a-4f86-8e5b-0a7d6c9f2b13","epoch":1,"startedAt":"2026-07-14T09:06:40.000Z","endedAt":"2026-07-14T09:07:41.000Z","elapsedSeconds":61,"providerSeconds":null,"providerSecondsFinal":false,"closure":"unconfirmed"},
    {"jarvisSessionId":"3f6a9c1e-7b2d-4e58-9f0a-5d1c2b8e4a71","epoch":1,"startedAt":"2026-07-14T09:00:00.000Z","endedAt":"2026-07-14T09:03:50.400Z","elapsedSeconds":230.4,"providerSeconds":216,"providerSecondsFinal":true,"closure":"confirmed"}]}
    """#

    private let neverReported = #"""
    {"model":"gpt-live-1.2","calls":1,"providerSeconds":null,"unreportedCalls":1,"elapsedSeconds":null,
    "cost":{"status":"unverified","usd":null,"dkk":null},"unconfirmedCalls":1,"mayStillBeCharging":true,
    "recent":[
    {"jarvisSessionId":"c4d8e1f2-6a90-4b3c-8d7e-2f5a9b0c1e34","epoch":1,"startedAt":"2026-07-14T09:10:00.000Z","endedAt":null,"elapsedSeconds":null,"providerSeconds":null,"providerSecondsFinal":false,"closure":"unconfirmed"}]}
    """#

    private let orphanUnconfirmed = #"""
    {"model":"gpt-live-1.2","calls":1,"providerSeconds":null,"unreportedCalls":1,"elapsedSeconds":null,
    "cost":{"status":"unverified","usd":null,"dkk":null},"unconfirmedCalls":1,"mayStillBeCharging":true,
    "recent":[
    {"jarvisSessionId":"e7a1b3c5-2d4f-4a68-9b0c-1d3e5f7a9c2b","epoch":null,"startedAt":"2026-07-14T09:15:00.000Z","endedAt":null,"elapsedSeconds":null,"providerSeconds":null,"providerSecondsFinal":false,"closure":"unconfirmed"}]}
    """#

    /// The contract fixture's `estimated` case: a final call, a short reconnect billed at the minimum and an
    /// unreported one, beside the period's Azure bill line.
    private let estimated = #"""
    {"model":"gpt-live-1.2","calls":3,"providerSeconds":225,"unreportedCalls":1,"elapsedSeconds":242.4,
    "cost":{"status":"unverified","usd":null,"dkk":null},
    "estimate":{"usd":0.1925,"dkk":1.26636125,"lowUsd":0.077,"lowDkk":0.5065445,"pricedCalls":2,"unpricedCalls":1,"notFinalCalls":1,"rate":{"effectiveFrom":"2026-12-01","activeUsdPerHour":3,"standbyUsdPerHour":1.2,"dkkPerUsd":6.5785,"minimumSeconds":15}},
    "azure":{"scope":"rg-example","partial":true,"delayed":false,"from":"2026-12-01","to":"2026-12-26","billedThrough":"2026-12-25","currency":"DKK","fetchedAt":"2026-12-26T11:00:00.000Z","stale":false,"total":1.19,"standby":0},
    "unconfirmedCalls":2,"mayStillBeCharging":true,
    "recent":[
    {"jarvisSessionId":"a1b2c3d4-0000-4000-8000-000000000003","epoch":1,"startedAt":"2026-12-20T09:10:00.000Z","endedAt":null,"elapsedSeconds":null,"providerSeconds":null,"providerSecondsFinal":false,"closure":"unconfirmed","estimate":null},
    {"jarvisSessionId":"a1b2c3d4-0000-4000-8000-000000000001","epoch":2,"startedAt":"2026-12-20T09:06:40.000Z","endedAt":"2026-12-20T09:06:52.000Z","elapsedSeconds":12,"providerSeconds":9,"providerSecondsFinal":false,"closure":"unconfirmed","estimate":{"usd":0.0125,"dkk":0.08223125,"lowUsd":0.005,"lowDkk":0.0328925,"billedSeconds":15}},
    {"jarvisSessionId":"a1b2c3d4-0000-4000-8000-000000000001","epoch":1,"startedAt":"2026-12-20T09:00:00.000Z","endedAt":"2026-12-20T09:03:50.400Z","elapsedSeconds":230.4,"providerSeconds":216,"providerSecondsFinal":true,"closure":"confirmed","estimate":{"usd":0.18,"dkk":1.18413,"lowUsd":0.072,"lowDkk":0.473652,"billedSeconds":216}}]}
    """#

    /// The same calls after the provider's own closure receipts.
    private var providerConfirmed: String {
        endedUnconfirmed
            .replacingOccurrences(
                of: #""unconfirmedCalls":2,"mayStillBeCharging":true"#,
                with: #""unconfirmedCalls":0,"mayStillBeCharging":false"#
            )
            .replacingOccurrences(
                of: #""providerSecondsFinal":false,"closure":"unconfirmed""#,
                with: #""providerSecondsFinal":true,"closure":"confirmed""#
            )
    }

    private struct NotReported: Error {}

    private func report(live: String?, unavailable: String? = nil) throws -> JarvisUsageReport {
        var json = #"{"period":"30d","from":"2026-06-14T12:00:00.000Z","to":"2026-07-14T12:00:00.000Z","#
            + #""entries":[],"totalEntries":"0","truncated":false,"toolCalls":[],"healthCostTotals":[],"#
            + #""monthlyCostTotals":[],"codexToolCallsToday":null"#
        if let live { json += #","liveUsage":\#(live)"# }
        if let unavailable { json += #","liveUsageUnavailable":\#(unavailable)"# }
        return try JSONDecoder().decode(JarvisUsageReport.self, from: Data((json + "}").utf8))
    }

    private func model(_ live: String) throws -> JarvisLiveUsageModel {
        guard case .reported(let value)? = try report(live: live).liveUsage else {
            XCTFail("the Live section was not read")
            throw NotReported()
        }
        return JarvisLiveUsageModel(value)
    }

    func testAReportWithoutLiveUsageDecodesAndValidatesAsBefore() throws {
        let older = try report(live: nil)
        XCTAssertTrue(older.isValid)
        XCTAssertNil(older.liveUsage)
        let summary = JarvisUsageSummary(report: older, period: .thirtyDays)
        XCTAssertEqual(summary.liveUsage, .notReported)
        XCTAssertFalse(summary.hasLiveCalls)
    }

    func testAMissingSectionIsItsOwnStateApartFromEmptyUnavailableAndReported() throws {
        let none = #"""
        {"model":"gpt-live-1.2","calls":0,"providerSeconds":null,"unreportedCalls":0,"elapsedSeconds":null,
        "cost":{"status":"unverified","usd":null,"dkk":null},"unconfirmedCalls":0,"mayStillBeCharging":false,"recent":[]}
        """#
        func section(_ report: JarvisUsageReport) -> JarvisLiveUsageSection {
            JarvisUsageSummary(report: report, period: .thirtyDays).liveUsage
        }

        XCTAssertEqual(section(try report(live: nil)), .notReported)
        XCTAssertEqual(section(try report(live: "null")), .notReported)
        XCTAssertEqual(section(try report(live: nil, unavailable: "true")), .unavailable)
        guard case .reported(let empty) = section(try report(live: none)) else { return XCTFail("empty not read") }
        XCTAssertEqual(empty.calls, 0)
        guard case .reported(let used) = section(try report(live: endedUnconfirmed)) else {
            return XCTFail("reported not read")
        }
        XCTAssertEqual(used.calls, 2)

        // Undated calls are outside every dated period, so only those periods point to the one that holds them.
        let missing = "The server reported no Live calls for this period. Actual usage is unknown."
        for period in JarvisUsagePeriod.allCases {
            let hint = period == .all ? "" : " Earlier calls whose date was not recorded may appear only under “All”."
            XCTAssertEqual(
                JarvisLiveUsageModel.notReportedMessage(period: period, allPeriodTitle: "All"),
                missing + hint,
                period.rawValue
            )
        }
    }

    func testA1970StartHasNoRecordedDateAndKeepsItsDurationsAndCost() throws {
        let live = partlyReported.replacingOccurrences(
            of: "2026-07-14T09:00:00.000Z", with: "1970-01-03T04:05:06.000Z"
        )
        let model = try model(live)

        XCTAssertEqual(model.rows.map(\.recordedStart), ["2026-07-14T09:06:40.000Z", nil])
        XCTAssertEqual(model.rows.last?.figure, "3 min 36 s · final")
        XCTAssertEqual(model.rows.last?.note, "Closed by the provider · Jarvis time 3 min 50 s")
        XCTAssertEqual(model.durationValue, "At least 3 min 36 s")
        XCTAssertEqual(model.cost, .unverified)
    }

    func testEndedCallsAreProviderSecondsWithAWarningUntilTheProviderConfirmsAndNeverAnAmount() throws {
        let ended = try model(endedUnconfirmed)
        // Every call has a figure, but they are mid-call readings, so the total is not final either.
        XCTAssertEqual(ended.duration, .notFinal(seconds: 262, notFinalCalls: 2))
        XCTAssertEqual(ended.durationValue, "4 min 22 s so far")
        XCTAssertEqual(ended.durationNote, "2 of 2 calls have no final provider figure, so the actual duration may be longer.")
        XCTAssertEqual(ended.elapsedValue, "4 min 51 s")
        XCTAssertNil(ended.elapsedCompletenessNote)
        XCTAssertEqual(ended.cost, .unverified)
        XCTAssertTrue(ended.mayStillBeCharging)
        XCTAssertEqual(ended.closureValue, "2 of 2 not confirmed")
        XCTAssertEqual(ended.rows.map(\.state), [.endedNotConfirmed, .endedNotConfirmed])
        XCTAssertEqual(ended.rows.map(\.figure), ["46 s so far", "3 min 36 s so far"])

        let confirmed = try model(providerConfirmed)
        XCTAssertFalse(confirmed.mayStillBeCharging)
        XCTAssertEqual(confirmed.closureValue, "Confirmed for every call")
        XCTAssertEqual(confirmed.rows.map(\.state), [.closed, .closed])
        XCTAssertEqual(confirmed.rows.map(\.figure), ["46 s · final", "3 min 36 s · final"])
        XCTAssertEqual(confirmed.duration, .complete(seconds: 262))
        XCTAssertEqual(confirmed.durationValue, "4 min 22 s")
        XCTAssertEqual(confirmed.durationNote, "Final for every call.")
        // The provider's seconds are called reported, never billed, and the cost stays unverified either way.
        XCTAssertEqual(confirmed.cost, .unverified)
        for words in [JarvisLiveUsageModel.durationLabel, JarvisLiveUsageModel.unverifiedCostNote] {
            XCTAssertFalse(words.localizedCaseInsensitiveContains("billed"))
        }
    }

    func testAnUnknownFigureIsNeverZeroAndAPartialTotalIsALowerBound() throws {
        let partly = try model(partlyReported)
        XCTAssertEqual(partly.duration, .atLeast(seconds: 216, reportedCalls: 1, calls: 2))
        XCTAssertEqual(partly.durationValue, "At least 3 min 36 s")
        XCTAssertEqual(partly.durationNote, "1 of 2 calls reported a figure. The rest are unknown, not zero.")
        XCTAssertEqual(partly.rows.map(\.figure), ["No figure", "3 min 36 s · final"])
        XCTAssertEqual(partly.rows.map(\.state), [.endedNotConfirmed, .closed])

        let never = try model(neverReported)
        XCTAssertEqual(never.duration, .noFigure)
        XCTAssertEqual(never.durationValue, "No figure")
        XCTAssertEqual(never.elapsedValue, "No figure")
        XCTAssertEqual(never.rows.map(\.state), [.noEndSeen])

        // A figure the provider really reported as zero is a number, not the absence of one.
        let zero = try model(
            neverReported
                .replacingOccurrences(of: #""providerSeconds":null,"unreportedCalls":1"#, with: #""providerSeconds":0,"unreportedCalls":0"#)
                .replacingOccurrences(of: #""providerSeconds":null,"providerSecondsFinal":false"#, with: #""providerSeconds":0,"providerSecondsFinal":true"#)
        )
        XCTAssertEqual(zero.duration, .complete(seconds: 0))
        XCTAssertEqual(zero.durationValue, "0 s")
    }

    func testAClosedCallWithAMidCallReadingAndAnUntimedCallLeaveBothTotalsMarked() throws {
        // Closure is confirmed for every call, which says nothing about whether the figures are final.
        let live = providerConfirmed
            .replacingOccurrences(of: #""providerSeconds":46,"providerSecondsFinal":true"#, with: #""providerSeconds":46,"providerSecondsFinal":false"#)
            .replacingOccurrences(of: #""elapsedSeconds":61,"#, with: #""elapsedSeconds":null,"#)
            .replacingOccurrences(of: #""elapsedSeconds":291.4"#, with: #""elapsedSeconds":230.4"#)
        let model = try model(live)

        XCTAssertEqual(model.closureValue, "Confirmed for every call")
        XCTAssertEqual(model.durationValue, "4 min 22 s so far")
        XCTAssertEqual(model.durationNote, "1 of 2 calls has no final provider figure, so the actual duration may be longer.")
        XCTAssertEqual(model.elapsedValue, "At least 3 min 50 s")
        XCTAssertEqual(model.elapsedCompletenessNote, "1 of 2 calls has no Jarvis time, so the total is incomplete.")
    }

    func testAListThatLeavesCallsOutNeverClaimsATotalIsFinalOrComplete() throws {
        func longer(_ live: String) -> String {
            live.replacingOccurrences(of: #""calls":2,"#, with: #""calls":31,"#)
        }

        let allListedFinal = try model(longer(providerConfirmed))
        XCTAssertEqual(allListedFinal.durationValue, "4 min 22 s")
        XCTAssertEqual(
            allListedFinal.durationNote,
            "Only the newest 2 of 31 calls are listed, so it is not known whether every figure is final."
        )
        XCTAssertEqual(
            allListedFinal.elapsedCompletenessNote,
            "Only the newest 2 of 31 calls are listed, so it is not known whether this total covers every call."
        )

        let someNotFinal = try model(longer(endedUnconfirmed))
        XCTAssertEqual(someNotFinal.durationValue, "4 min 22 s so far")
        XCTAssertEqual(
            someNotFinal.durationNote,
            "At least 2 of 31 calls have no final provider figure, so the actual duration may be longer."
        )
    }

    func testAnOrphanHasNoEpochAndStillMayBeCharging() throws {
        let orphan = try model(orphanUnconfirmed)
        XCTAssertEqual(orphan.rows.map(\.state), [.orphan])
        XCTAssertTrue(orphan.mayStillBeCharging)
        XCTAssertEqual(orphan.duration, .noFigure)
    }

    func testAnAmountIsShownOnlyForAnEstimatedOrMeasuredCostThatArrivedAndNeverFromNull() throws {
        func cost(_ wire: String) throws -> JarvisLiveUsageModel.Cost {
            try model(
                endedUnconfirmed.replacingOccurrences(
                    of: #""cost":{"status":"unverified","usd":null,"dkk":null}"#, with: #""cost":\#(wire)"#
                )
            ).cost
        }
        XCTAssertEqual(try cost(#"{"status":"unverified","usd":null,"dkk":null}"#), .unverified)
        XCTAssertEqual(try cost(#"{"status":"unverified","usd":3,"dkk":21}"#), .unverified)
        XCTAssertEqual(try cost(#"{"status":"estimated","usd":null,"dkk":null}"#), .unverified)
        XCTAssertEqual(
            try cost(#"{"status":"estimated","usd":2,"dkk":14.5}"#),
            .amount(value: 14.5, currencyCode: "DKK", isEstimate: true)
        )
        XCTAssertEqual(
            try cost(#"{"status":"measured","usd":3,"dkk":null}"#),
            .amount(value: 3, currencyCode: "USD", isEstimate: false)
        )
    }

    func testALiveSectionThatCannotBeReadIsUnreadableAndNeverFailsTheRestOfTheReport() throws {
        let broken: [(String, String)] = [
            ("an unknown closure word", endedUnconfirmed.replacingOccurrences(of: #""closure":"unconfirmed""#, with: #""closure":"closed""#)),
            ("an unknown cost status", endedUnconfirmed.replacingOccurrences(of: #""status":"unverified""#, with: #""status":"charged""#)),
            ("negative seconds", endedUnconfirmed.replacingOccurrences(of: #""providerSeconds":262"#, with: #""providerSeconds":-1"#)),
            ("more unreported calls than calls", endedUnconfirmed.replacingOccurrences(of: #""unreportedCalls":0"#, with: #""unreportedCalls":3"#)),
            ("a date that is not one", endedUnconfirmed.replacingOccurrences(of: #""startedAt":"2026-07-14T09:00:00.000Z""#, with: #""startedAt":"yesterday""#)),
            ("a missing total", endedUnconfirmed.replacingOccurrences(of: #""calls":2,"#, with: "")),
            ("no object at all", #""yes""#),
        ]
        for (what, live) in broken {
            XCTAssertNotEqual(live, endedUnconfirmed, what)
            let read = try report(live: live)
            XCTAssertTrue(read.isValid, what)
            XCTAssertEqual(read.liveUsage, .unreadable, what)
            XCTAssertFalse(JarvisUsageSummary(report: read, period: .thirtyDays).hasLiveCalls, what)
        }
    }

    func testLegacyEstimatesNeverReplaceActualCharges() throws {
        let money: (Double, String?) -> String = { "\($1 ?? "") \(String(format: "%.2f", $0))" }
        func legacy(_ live: String) throws -> JarvisLiveUsageModel {
            try model(live.replacingOccurrences(
                of: #""cost":{"status":"unverified","usd":null,"dkk":null}"#,
                with: #""cost":{"status":"estimated","usd":2,"dkk":14.5}"#
            ))
        }
        let older = try legacy(endedUnconfirmed)
        XCTAssertEqual(older.actualValue(money: money), "Not known")
        XCTAssertEqual(older.estimateValue(money: money), "DKK 14.50 est.")
        let mixed = try legacy(estimated)
        XCTAssertEqual(mixed.actualValue(money: money), "DKK 1.19")
        XCTAssertEqual(mixed.estimateValue(money: money), "DKK 1.27 est.")
    }

    func testTheEstimateIsMarkedPerCallAndPeriodAndTheActualChargeIsOnlyTheAzureLine() throws {
        let money: (Double, String?) -> String = { "\($1 ?? "") \(String(format: "%.2f", $0))" }
        let read = try model(estimated)
        XCTAssertEqual(read.estimateValue(money: money), "DKK 1.27 est.")
        XCTAssertEqual(
            read.estimateNote(money: money),
            "USD 0.19 · DKK 0.51 if all standby · so far · 2 of 3 calls priced"
        )
        XCTAssertEqual(
            read.estimateBasis,
            "Azure list price, not a charge: USD 3.00 per active hour (1.20 standby), 15 s minimum per session, "
                + "DKK at 6.5785 per USD, all time as active. Excludes video surcharge and delegated model or tool cost."
        )
        XCTAssertEqual(read.actualValue(money: money), "DKK 1.19")
        XCTAssertEqual(read.actualNote(money: money), "rg-example Azure bill to 2026-12-25 · partial")
        let prior = try model(estimated.replacingOccurrences(of: #""scope":"rg-example","partial":true,"delayed":false,"#, with: ""))
        XCTAssertEqual(prior.actualNote(money: money), "Resource group Azure bill to 2026-12-25")
        let credit = try model(estimated.replacingOccurrences(of: #""delayed":false"#, with: #""delayed":true"#)
            .replacingOccurrences(of: #""total":1.19"#, with: #""total":-1.19"#))
        XCTAssertEqual(credit.actualValue(money: money), "DKK -1.19")
        XCTAssertEqual(credit.actualNote(money: money), "rg-example Azure bill to 2026-12-25 · posting delayed")
        let unknownCurrency = try model(estimated.replacingOccurrences(of: #""currency":"DKK""#, with: #""currency":null"#))
        XCTAssertEqual(unknownCurrency.actualValue(money: money), "Not known")
        XCTAssertEqual(read.rows.map { $0.estimatedNote(money: money) }, [
            "No end seen: open or lost",
            "DKK 0.08 · USD 0.01 so far · Ended in Jarvis, provider has not confirmed · Jarvis time 12 s",
            "DKK 1.18 · USD 0.18 est. · Closed by the provider · Jarvis time 3 min 50 s",
        ])

        // No Live line on the bill is not a zero charge.
        let noLine = try model(estimated.replacingOccurrences(
            of: #""stale":false,"total":1.19,"standby":0"#, with: #""stale":true,"total":null,"standby":null"#
        ))
        XCTAssertEqual(noLine.actualValue(money: money), "Not known")
        XCTAssertEqual(noLine.actualNote(money: money), "No Live line on the rg-example Azure bill to 2026-12-25 · partial · old reading")

        // A server that does not estimate: nothing is priced here, and nothing reads as zero.
        let older = try model(endedUnconfirmed)
        XCTAssertEqual(older.estimateValue(money: money), "No figure")
        XCTAssertEqual(older.estimateNote(money: money), JarvisLiveUsageModel.noEstimateNote)
        XCTAssertNil(older.estimateBasis)
        XCTAssertEqual(older.actualValue(money: money), "Not known")
        XCTAssertEqual(older.actualNote(money: money), JarvisLiveUsageModel.unverifiedCostNote)

        let broken = estimated.replacingOccurrences(of: #""usd":0.1925"#, with: #""usd":-1"#)
        XCTAssertEqual(try report(live: broken).liveUsage, .unreadable)
    }

    func testALiveOnlyReportIsNotEmptyForThePageAndSurvivesTheCache() throws {
        for live in [endedUnconfirmed, partlyReported, neverReported, orphanUnconfirmed, estimated] {
            let read = try report(live: live)
            let summary = JarvisUsageSummary(report: read, period: .thirtyDays)
            // Live calls are not ledger entries: the ledger is still empty, and the page must not say so above them.
            XCTAssertTrue(summary.isEmpty)
            XCTAssertTrue(summary.hasLiveCalls)
            let again = try JSONDecoder().decode(JarvisUsageReport.self, from: JSONEncoder().encode(read))
            XCTAssertEqual(again, read)
            XCTAssertTrue(again.isValid)
        }
        let unreadable = try report(live: #""yes""#)
        let again = try JSONDecoder().decode(JarvisUsageReport.self, from: JSONEncoder().encode(unreadable))
        XCTAssertEqual(again.liveUsage, .unreadable)
    }

    func testAQueryErrorOnTheServerIsUnavailableNeverZeroAndTheRestOfUsageStaysReadable() throws {
        let unavailable = try report(live: nil, unavailable: "true")
        XCTAssertTrue(unavailable.isValid)
        XCTAssertEqual(unavailable.liveSection, .unavailable)
        let summary = JarvisUsageSummary(report: unavailable, period: .thirtyDays)
        XCTAssertEqual(summary.liveUsage, .unavailable)
        XCTAssertFalse(summary.hasLiveCalls)

        // The server claims nothing about the calls, so a section beside the flag is not shown as if it were current.
        XCTAssertEqual(try report(live: endedUnconfirmed, unavailable: "true").liveSection, .unavailable)

        // An old host sends no flag, and a false flag says nothing: both behave as before.
        for old in [try report(live: endedUnconfirmed), try report(live: endedUnconfirmed, unavailable: "false")] {
            XCTAssertEqual(old.liveSection, old.liveUsage)
            XCTAssertTrue(JarvisUsageSummary(report: old, period: .thirtyDays).hasLiveCalls)
        }
        XCTAssertEqual(try report(live: nil).liveSection, .notReported)
        XCTAssertEqual(try report(live: nil, unavailable: "false").liveSection, .notReported)

        // A flag that is not a Boolean never fails the report and never hides a readable section.
        for odd in [#""yes""#, "1", "null", "{}"] {
            let read = try report(live: endedUnconfirmed, unavailable: odd)
            XCTAssertTrue(read.isValid, odd)
            if odd != "null" { XCTAssertEqual(read.liveUsageUnavailable, .unreadable, odd) }
            XCTAssertEqual(read.liveSection, read.liveUsage, odd)
        }
        XCTAssertEqual(try report(live: nil, unavailable: #""yes""#).liveSection, .unreadable)

        let cached = try JSONDecoder().decode(JarvisUsageReport.self, from: JSONEncoder().encode(unavailable))
        XCTAssertEqual(cached, unavailable)
        XCTAssertEqual(cached.liveSection, .unavailable)
    }

    func testTheClosureAndAzureWordsKeepLocalEndApartFromTheProviderAndNeverClaimAPerCallBill() {
        let words = [
            JarvisLiveUsageModel.azureLagNote, JarvisLiveUsageModel.endedHereNote,
            JarvisLiveUsageModel.unavailableTitle, JarvisLiveUsageModel.unavailableNote,
        ]
        for text in words {
            XCTAssertFalse(text.isEmpty)
            XCTAssertFalse(text.localizedCaseInsensitiveContains("billed"), text)
        }
        XCTAssertTrue(JarvisLiveUsageModel.azureLagNote.localizedCaseInsensitiveContains("never tied to a single Live call"))
        XCTAssertTrue(JarvisLiveUsageModel.endedHereNote.localizedCaseInsensitiveContains("does not confirm"))
    }
}
