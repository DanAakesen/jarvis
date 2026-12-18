import Foundation
import XCTest
@testable import JarvisCore

final class JarvisUsageProvidersTests: XCTestCase {
    func testPartsThatCannotBeReadOrAreNotKnownDecodeAsStatesAndAnUnknownLimitDrawsNoBar() throws {
        let azure = #"{"period":"30d","groupBy":"service","timeZone":"Europe/Copenhagen","today":"2026-12-13","#
            + #""bill":{"status":"ok","fetchedAt":"2026-12-13T09:00:00.000Z","stale":false,"currency":"DKK","#
            + #""from":"2026-11-14","to":"2026-12-13","days":30,"billedThrough":"2026-12-12","total":120,"#
            + #""previous":{"from":"2026-10-15","to":"2026-11-13","total":100},"#
            + #""groups":[{"name":"Storage","cost":80,"previousCost":null}],"groupCount":3,"series":["Storage"],"#
            + #""daily":[{"date":"2026-12-13","complete":false,"total":4,"costs":[4]}]},"#
            + #""budget":{"status":"rate_limited","reason":"later"}}"#
        let usage = try JSONDecoder().decode(JarvisAzureUsage.self, from: Data(azure.utf8))
        let bill = try XCTUnwrap(usage.bill.value)
        XCTAssertEqual(bill.change ?? 0, 0.2, accuracy: 0.0001)
        XCTAssertEqual(bill.groups.first?.previousCost, nil)
        XCTAssertEqual(usage.budget, .unknown)

        let github = #"{"status":"ok","fetchedAt":"2026-12-13T09:00:00Z","stale":false,"month":"2026-12","#
            + #""resetsOn":"2027-01-01","plan":null,"premiumRequests":{"used":42,"included":null,"daily":[]},"#
            + #""actionsCompute":{"usedUsd":1.5,"included":{"amount":0,"source":"server_setting"}},"#
            + #""storage":{"averageGb":null,"included":null},"billedUsd":0,"includedNote":"Not shared by GitHub."}"#
        let part = try JSONDecoder().decode(JarvisUsagePart<JarvisGitHubUsage>.self, from: Data(github.utf8))
        let value = try XCTUnwrap(part.value)
        XCTAssertNil(value.premiumRequests?.included)
        XCTAssertNil(JarvisUsageLimit.share(used: 42, of: value.premiumRequests?.included?.amount))
        XCTAssertNil(JarvisUsageLimit.share(used: 1.5, of: value.actionsCompute?.included?.amount))
        XCTAssertEqual(JarvisUsageLimit.share(used: 150, of: 300), 0.5)

        let missing = #"{"status":"not_connected","reason":"The token needs the Plan permission.","checkedAt":"x"}"#
        XCTAssertEqual(
            try JSONDecoder().decode(JarvisUsagePart<JarvisGitHubUsage>.self, from: Data(missing.utf8)),
            .notConnected(reason: "The token needs the Plan permission.")
        )
    }

    func testAFigureIsOldWhenTheServerSaysSoOrAtTwiceTheCacheLifetime() throws {
        let read = "2026-12-13T09:00:00Z"
        let fetched = try XCTUnwrap(JarvisUsageDates.instant(read))
        let azure = JarvisUsageFreshness.azureLifetime
        let github = JarvisUsageFreshness.githubLifetime

        XCTAssertFalse(JarvisUsageFreshness.isOld(fetchedAt: read, stale: false, lifetime: azure,
                                                  now: fetched.addingTimeInterval(2 * 3600)))
        XCTAssertTrue(JarvisUsageFreshness.isOld(fetchedAt: read, stale: false, lifetime: azure,
                                                 now: fetched.addingTimeInterval(2 * 3600 + 1)))
        XCTAssertTrue(JarvisUsageFreshness.isOld(fetchedAt: read, stale: false, lifetime: github,
                                                 now: fetched.addingTimeInterval(31 * 60)))
        XCTAssertTrue(JarvisUsageFreshness.isOld(fetchedAt: read, stale: true, lifetime: azure, now: fetched))
        XCTAssertTrue(JarvisUsageFreshness.isOld(fetchedAt: "yesterday", stale: false, lifetime: azure, now: fetched))
    }

    // MARK: Azure bill, subscription and held figures

    private func azureJSON(
        period: String = "current_month", group: String = "service", today: String = "2026-12-13",
        subscription: String? = nil, bill: String? = nil, budget: String? = nil
    ) -> String {
        let down = #"{"status":"unavailable","reason":"Azure is limiting cost queries just now.","checkedAt":"x"}"#
        var json = #"{"period":"\#(period)","groupBy":"\#(group)","timeZone":"Europe/Copenhagen","today":"\#(today)""#
        if let subscription { json += #","subscription":\#(subscription)"# }
        json += #","bill":\#(bill ?? down),"budget":\#(budget ?? down)}"#
        return json
    }

    private func billJSON(
        total: Double, fetchedAt: String = "2026-12-13T09:00:00Z", extra: String = ""
    ) -> String {
        #"{"status":"ok","fetchedAt":"\#(fetchedAt)","stale":false,"currency":"DKK","from":"2026-12-01","#
            + #""to":"2026-12-13","days":13,"billedThrough":"2026-12-12","total":\#(total),"previous":null,"#
            + #""groups":[],"groupCount":0,"series":[],"daily":[]\#(extra)}"#
    }

    private func budgetJSON(spent: Double, fetchedAt: String = "2026-12-13T09:00:00Z") -> String {
        #"{"status":"ok","fetchedAt":"\#(fetchedAt)","stale":false,"currency":"DKK","month":"2026-12","#
            + #""amount":1000,"spent":\#(spent),"billedThrough":"2026-12-12","alert":"none","alertPercents":[],"#
            + #""forecast":{"status":"missing","reason":"later"}}"#
    }

    private func decode(_ json: String) throws -> JarvisAzureUsage {
        try JSONDecoder().decode(JarvisAzureUsage.self, from: Data(json.utf8))
    }

    func testTheNewAzureWireCarriesScopeBasisSubscriptionAndSignedCategories() throws {
        let breakdown = #","breakdown":{"status":"ok","fetchedAt":"2026-12-13T09:00:00Z","stale":false,"#
            + #""currency":"DKK","from":"2026-12-01","to":"2026-12-13","billedThrough":"2026-12-12","#
            + #""categories":[{"key":"models","cost":80},{"key":"shared","cost":-5.5}]}"#
        let subscription = #"{"status":"ok","fetchedAt":"2026-12-13T09:00:00Z","stale":false,"from":"2026-12-01","#
            + #""to":"2026-12-13","currency":"DKK","billedThrough":null,"total":410,"partial":true,"delayed":true}"#
        let extra = #","scope":"rg-jarvis","basis":"ActualCost","partial":true,"delayed":false,"#
            + #""previousAvailable":false"# + breakdown
        let usage = try decode(azureJSON(subscription: subscription, bill: billJSON(total: 90, extra: extra)))

        let bill = try XCTUnwrap(usage.bill.value)
        XCTAssertEqual(bill.scope, "rg-jarvis")
        XCTAssertEqual(bill.basis, "ActualCost")
        XCTAssertEqual(bill.breakdown?.value?.categories.map(\.cost), [80, -5.5])
        let total = try XCTUnwrap(usage.subscription?.value)
        XCTAssertEqual(total.total, 410)
        XCTAssertTrue(total.delayed)
        XCTAssertNil(total.billedThrough)
        XCTAssertEqual(bill.total, 90, "the subscription is never added to the resource-group bill")
    }

    func testAMissingPriorPeriodIsNoComparisonAndNeverAZeroChange() throws {
        let unavailable = #","previousAvailable":false"#
        let bill = try XCTUnwrap(decode(azureJSON(bill: billJSON(total: 90, extra: unavailable))).bill.value)
        XCTAssertFalse(bill.hasComparison)
        XCTAssertNil(bill.change)

        let old = try XCTUnwrap(decode(azureJSON(bill: billJSON(total: 90))).bill.value)
        XCTAssertFalse(old.hasComparison, "an older server that sends no prior period has none to compare with")
    }

    func testTheLastGoodBillAndBudgetAreKeptSeparatelyWithTheirOwnReadTime() throws {
        let good = try decode(azureJSON(
            bill: billJSON(total: 90), budget: budgetJSON(spent: 90)
        ))
        // The budget is throttled but the bill answers: only the budget is held back.
        let billOnly = try decode(azureJSON(bill: billJSON(total: 95, fetchedAt: "2026-12-13T10:00:00Z")))
        let merged = billOnly.carryingLastGood(from: [good])
        XCTAssertEqual(merged.bill.value?.total, 95)
        guard case .ok(let budget, let fetchedAt, let stale, let error) = merged.budget else {
            return XCTFail("the budget read earlier stays")
        }
        XCTAssertEqual(budget.spent, 90)
        XCTAssertEqual(fetchedAt, "2026-12-13T09:00:00Z")
        XCTAssertTrue(stale)
        XCTAssertEqual(error, "Azure is limiting cost queries just now.")
        XCTAssertTrue(billOnly.hasUnreadPart)
        XCTAssertFalse(billOnly.hasStalePart)
        XCTAssertTrue(merged.hasStalePart)

        // Both throttled: both are held, each with its own time.
        let nothing = try decode(azureJSON()).carryingLastGood(from: [good])
        XCTAssertEqual(nothing.bill.value?.total, 90)
        XCTAssertEqual(nothing.budget.value?.spent, 90)
    }

    func testAHeldFigureIsNeverCarriedToAnotherPeriodGroupingMonthOrAConnectionState() throws {
        let good = try decode(azureJSON(bill: billJSON(total: 90), budget: budgetJSON(spent: 90)))

        let otherPeriod = try decode(azureJSON(period: "30d")).carryingLastGood(from: [good])
        XCTAssertNil(otherPeriod.bill.value)
        XCTAssertNil(otherPeriod.budget.value)

        let otherMonth = try decode(azureJSON(today: "2027-01-02")).carryingLastGood(from: [good])
        XCTAssertNil(otherMonth.bill.value)
        XCTAssertNil(otherMonth.budget.value)

        // A budget does not depend on the grouping, a bill does.
        let otherGroup = try decode(azureJSON(group: "resource")).carryingLastGood(from: [good])
        XCTAssertNil(otherGroup.bill.value)
        XCTAssertEqual(otherGroup.budget.value?.spent, 90)

        let notConnected = #"{"status":"not_connected","reason":"No Azure access.","checkedAt":"x"}"#
        let real = try decode(azureJSON(bill: notConnected)).carryingLastGood(from: [good])
        XCTAssertEqual(real.bill, .notConnected(reason: "No Azure access."))
    }

    func testGitHubKeepsItsLastGoodFigureAfterAThrottledRead() throws {
        let ok = #"{"status":"ok","fetchedAt":"2026-12-13T09:00:00Z","stale":false,"month":"2026-12","#
            + #""resetsOn":"2027-01-01","plan":null,"premiumRequests":null,"actionsCompute":null,"#
            + #""storage":null,"billedUsd":0,"includedNote":"x"}"#
        let good = try JSONDecoder().decode(JarvisUsagePart<JarvisGitHubUsage>.self, from: Data(ok.utf8))
        let down = JarvisUsagePart<JarvisGitHubUsage>.unavailable(reason: "GitHub is limiting requests.")
        guard case .ok(_, let fetchedAt, let stale, let reason) = down.carryingLastGood(good) else {
            return XCTFail("held")
        }
        XCTAssertEqual(fetchedAt, "2026-12-13T09:00:00Z")
        XCTAssertTrue(stale)
        XCTAssertEqual(reason, "GitHub is limiting requests.")
        XCTAssertEqual(down.carryingLastGood(nil), down)
    }

    func testAFailedReadIsNotRepeatedUntilTheCooldownAndAProviderWaitIsHonoured() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        func needs(
            failedAt: Date? = nil, throttledUntil: Date? = nil, receivedAt: Date? = nil, force: Bool = false,
            at offset: TimeInterval = 0
        ) -> Bool {
            JarvisUsageReadPolicy.needsRead(
                hasValue: receivedAt != nil, receivedAt: receivedAt, failedAt: failedAt,
                throttledUntil: throttledUntil, lifetime: 3600, force: force, now: now.addingTimeInterval(offset)
            )
        }
        XCTAssertTrue(needs())
        XCTAssertFalse(needs(failedAt: now, at: 60), "a tab switch right after a failure does not ask again")
        XCTAssertTrue(needs(failedAt: now, at: 301))
        XCTAssertTrue(needs(failedAt: now, force: true, at: 60), "Refresh is the owner's own request")
        XCTAssertFalse(needs(failedAt: now, throttledUntil: now.addingTimeInterval(1800), force: true, at: 60))
        XCTAssertFalse(needs(receivedAt: now, at: 3000))
        XCTAssertTrue(needs(receivedAt: now, at: 3601))

        let wait = JarvisUsageReadPolicy.throttledUntil(
            after: JarvisClientError.rateLimited(retryAfter: .seconds(7200)), now: now
        )
        XCTAssertEqual(wait, now.addingTimeInterval(3600), "the wait is bounded to an hour")
        XCTAssertNil(JarvisUsageReadPolicy.throttledUntil(after: JarvisClientError.networkFailure, now: now))
    }}
