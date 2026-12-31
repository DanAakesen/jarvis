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
        XCTAssertEqual(value.premiumRequests?.used, 42)
        XCTAssertEqual(value.billedUsd, 0)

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

    func testTheOverviewKeepsTheSubscriptionAndTheBudgetAsSeparateScopesWithTheirOwnStates() throws {
        let subscription = #"{"status":"ok","fetchedAt":"2026-12-19T08:00:00Z","stale":false,"from":"2026-12-01","#
            + #""to":"2026-12-19","currency":"DKK","billedThrough":"2026-12-18","total":468.88,"partial":true,"#
            + #""delayed":false}"#
        let budget = #"{"status":"ok","fetchedAt":"2026-12-19T08:05:00Z","stale":false,"currency":"DKK","#
            + #""month":"2026-12","amount":600,"spent":465.77,"billedThrough":"2026-12-18","alert":"none","#
            + #""alertPercents":[80,100],"forecast":{"status":"missing","reason":"Azure has no forecast yet."}}"#
        let usage = try decode(azureJSON(
            period: "7d", today: "2026-12-19", subscription: subscription,
            bill: billJSON(total: 90), budget: budget
        ))

        // The two figures differ in scope, and the page never makes one out of them.
        let total = try XCTUnwrap(usage.subscription?.value)
        let spend = try XCTUnwrap(usage.budget.value)
        XCTAssertEqual(total.total, 468.88)
        XCTAssertEqual([total.from, total.to], ["2026-12-01", "2026-12-19"])
        XCTAssertEqual(spend.spent, 465.77)
        XCTAssertEqual(spend.amount, 600)
        XCTAssertEqual(spend.month, "2026-12")
        XCTAssertEqual(spend.forecast, .missing(reason: "Azure has no forecast yet."))

        // One part that does not answer leaves the other as read, and each keeps its own read time and reason.
        let heldSubscription = try decode(azureJSON(
            period: "7d", today: "2026-12-19", subscription: subscription, budget: budget
        ))
        let subscriptionDown = #"{"status":"unavailable","reason":"Cost query throttled.","checkedAt":"x"}"#
        let next = try decode(azureJSON(
            period: "7d", today: "2026-12-19", subscription: subscriptionDown,
            budget: budgetJSON(spent: 470, fetchedAt: "2026-12-19T09:00:00Z")
        )).carryingLastGood(from: [heldSubscription])
        guard case .ok(let held, let readAt, let stale, let reason)? = next.subscription else {
            return XCTFail("the subscription read earlier stays")
        }
        XCTAssertEqual(held.total, 468.88)
        XCTAssertEqual(readAt, "2026-12-19T08:00:00Z")
        XCTAssertTrue(stale)
        XCTAssertEqual(reason, "Cost query throttled.")
        guard case .ok(let freshBudget, let budgetReadAt, let budgetStale, _) = next.budget else {
            return XCTFail("the budget answered")
        }
        XCTAssertEqual(freshBudget.spent, 470)
        XCTAssertEqual(budgetReadAt, "2026-12-19T09:00:00Z")
        XCTAssertFalse(budgetStale)

        // An older server sends no subscription: there is nothing to draw for it, and the budget still stands.
        let older = try decode(azureJSON(today: "2026-12-19", bill: billJSON(total: 90), budget: budget))
        XCTAssertNil(older.subscription)
        XCTAssertEqual(older.budget.value?.spent, 465.77)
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

    private func githubUsage(_ body: String) throws -> JarvisGitHubUsage {
        let json = #"{"status":"ok","fetchedAt":"2026-12-13T09:00:00Z","stale":false,"month":"2026-12","#
            + #""resetsOn":"2027-01-01","plan":"free","includedNote":"x",\#(body)}"#
        let part = try JSONDecoder().decode(JarvisUsagePart<JarvisGitHubUsage>.self, from: Data(json.utf8))
        return try XCTUnwrap(part.value)
    }

    func testGitHubShowsBillableUsageFirstAndActivityWithoutAnyGrossDollarsOrAllowance() throws {
        // The figures that read as a US$1,211 overage of a $12 allowance and 41.8 GB of 0.5 while GitHub billed $0:
        // the server still sends them, and the client decodes none of them.
        let usage = try githubUsage(
            #""premiumRequests":{"used":42,"included":{"amount":300,"source":"server_setting"},"daily":[]},"#
                + #""actionsMinutes":{"used":48000,"byRunner":[]},"#
                + #""actionsCompute":{"usedUsd":1211,"included":{"amount":12,"source":"published_plan","plan":"free"}},"#
                + #""storage":{"averageGb":41.8,"included":{"amount":0.5,"source":"published_plan","plan":"free"}},"#
                + #""billedUsd":0"#
        )
        let model = JarvisGitHubLimitsModel(usage)
        XCTAssertEqual(model.billableUsage, .amount(0))
        XCTAssertEqual(model.rows, [
            .premiumRequests(used: 42),
            .actions(minutes: 48000),
            .storage(averageGb: 41.8)
        ])
        XCTAssertTrue(model.hasAggregateUsage)
        XCTAssertFalse(String(describing: model).contains("1211"))
        XCTAssertFalse(String(describing: usage).contains("1211"))
        // The wording is exposure to date, after discounts and without subscriptions, never a payment status.
        let words = [
            JarvisGitHubLimitsModel.billableTitle, JarvisGitHubLimitsModel.billableScope,
            JarvisGitHubLimitsModel.billableNotReported
        ].joined(separator: " ").lowercased()
        XCTAssertEqual(JarvisGitHubLimitsModel.billableTitle, "Billable usage so far")
        XCTAssertEqual(JarvisGitHubLimitsModel.billableScope, "After discounts · excludes subscriptions")
        for forbidden in ["billed this", "paid", "invoice", "owe"] { XCTAssertFalse(words.contains(forbidden)) }
    }

    func testGitHubNeverTurnsAFigureItDidNotReceiveIntoZero() throws {
        let unreported = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":null,"actionsCompute":null,"storage":{"averageGb":null,"included":null}"#
        ))
        XCTAssertEqual(unreported.billableUsage, .notReported)
        XCTAssertEqual(unreported.rows, [.storage(averageGb: nil)])

        let none = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":null,"actionsCompute":null,"storage":null,"billedUsd":7.5"#
        ))
        XCTAssertEqual(none.billableUsage, .amount(7.5))
        XCTAssertTrue(none.rows.isEmpty)
        XCTAssertFalse(none.hasAggregateUsage)

        // A gross Actions price with no minutes is not turned into minutes, and no Actions row is drawn for it.
        let grossOnly = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":null,"actionsMinutes":null,"actionsCompute":{"usedUsd":1211,"included":null},"#
                + #""storage":null,"billedUsd":null"#
        ))
        XCTAssertEqual(grossOnly.billableUsage, .notReported)
        XCTAssertTrue(grossOnly.rows.isEmpty)

        let minutesOnly = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":null,"actionsMinutes":{"used":120,"byRunner":[]},"actionsCompute":null,"storage":null"#
        ))
        XCTAssertEqual(minutesOnly.rows, [.actions(minutes: 120)])
        let zeroMinutes = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":null,"actionsMinutes":{"used":0,"byRunner":[]},"storage":null"#
        ))
        XCTAssertEqual(zeroMinutes.rows, [.actions(minutes: 0)])
    }

    func testGitHubCountsPremiumRequestsWithoutALimitOrABar() throws {
        let model = JarvisGitHubLimitsModel(try githubUsage(
            #""premiumRequests":{"used":42,"included":{"amount":300,"source":"server_setting"},"daily":[]},"#
                + #""actionsCompute":null,"storage":null,"billedUsd":0"#
        ))
        XCTAssertEqual(model.rows, [.premiumRequests(used: 42)])
        XCTAssertFalse(model.hasAggregateUsage)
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
    }

    // MARK: Which held figure is carried, and when a read is current

    func testTheNewestHeldFigureWinsWhateverTheOrderAndTheSameGroupingWinsATie() throws {
        let older = try decode(azureJSON(bill: billJSON(total: 10, fetchedAt: "2026-12-13T08:00:00Z"),
                                         budget: budgetJSON(spent: 10, fetchedAt: "2026-12-13T08:00:00Z")))
        let newer = try decode(azureJSON(bill: billJSON(total: 20, fetchedAt: "2026-12-13T10:00:00Z"),
                                         budget: budgetJSON(spent: 20, fetchedAt: "2026-12-13T10:00:00Z")))
        let down = try decode(azureJSON())
        for candidates in [[older, newer], [newer, older]] {
            let held = down.carryingLastGood(from: candidates)
            XCTAssertEqual(held.bill.value?.total, 20)
            XCTAssertEqual(held.budget.value?.spent, 20)
        }

        // Same read time: the budget does not depend on the grouping, but the same grouping still wins the tie.
        let tied = "2026-12-13T09:00:00Z"
        let resource = try decode(azureJSON(group: "resource", budget: budgetJSON(spent: 5, fetchedAt: tied)))
        let service = try decode(azureJSON(group: "service", budget: budgetJSON(spent: 6, fetchedAt: tied)))
        for candidates in [[resource, service], [service, resource]] {
            XCTAssertEqual(down.carryingLastGood(from: candidates).budget.value?.spent, 6)
        }
    }

    func testARollingPeriodReadFromAnotherDayIsNotCarriedButAMonthReadFromTheSameMonthIs() throws {
        let yesterday = try decode(azureJSON(
            period: "30d", today: "2026-12-12", bill: billJSON(total: 90), budget: budgetJSON(spent: 90)
        ))
        let rolling = try decode(azureJSON(period: "30d", today: "2026-12-13")).carryingLastGood(from: [yesterday])
        XCTAssertNil(rolling.bill.value, "a 30-day window that moved a day is another figure")
        XCTAssertNil(rolling.budget.value)

        let sameDay = try decode(azureJSON(period: "30d", today: "2026-12-12")).carryingLastGood(from: [yesterday])
        XCTAssertEqual(sameDay.bill.value?.total, 90)

        let monthRead = try decode(azureJSON(
            period: "current_month", today: "2026-12-12", bill: billJSON(total: 80), budget: budgetJSON(spent: 80)
        ))
        let month = try decode(azureJSON(period: "current_month", today: "2026-12-13")).carryingLastGood(from: [monthRead])
        XCTAssertEqual(month.bill.value?.total, 80)
        XCTAssertEqual(month.budget.value?.spent, 80)
    }

    func testAReadIsCurrentOnlyForTheDayOrMonthItDescribesInTheServersTimeZone() throws {
        let noon = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let lateEvening = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T23:30:00Z"))
        let rolling = try decode(azureJSON(period: "7d", today: "2026-12-13"))
        let month = try decode(azureJSON(period: "current_month", today: "2026-12-01"))

        XCTAssertTrue(rolling.isCurrent(now: noon))
        XCTAssertFalse(rolling.isCurrent(now: lateEvening), "it is already the 14th in Copenhagen")
        XCTAssertTrue(month.isCurrent(now: lateEvening), "a month read stays current all month")
        XCTAssertFalse(month.isCurrent(now: noon.addingTimeInterval(20 * 24 * 3600)))
    }

    // MARK: The provider store drops a read that ends for another account

    func testARollingPeriodIsCachedPerDayAndAMonthPerMonth() throws {
        let monday = try XCTUnwrap(JarvisUsageDates.instant("2026-12-14T09:00:00Z"))
        let tuesday = monday.addingTimeInterval(24 * 3600)
        XCTAssertNotEqual(JarvisUsagePeriod.sevenDays.reportScope(now: monday), JarvisUsagePeriod.sevenDays.reportScope(now: tuesday))
        XCTAssertNotEqual(JarvisUsagePeriod.today.reportScope(now: monday), JarvisUsagePeriod.today.reportScope(now: tuesday))
        XCTAssertEqual(JarvisUsagePeriod.currentMonth.reportScope(now: monday), JarvisUsagePeriod.currentMonth.reportScope(now: tuesday))
        XCTAssertNotEqual(JarvisUsagePeriod.currentMonth.reportScope(now: monday), JarvisUsagePeriod.lastMonth.reportScope(now: monday))
        XCTAssertEqual(JarvisUsagePeriod.all.reportScope(now: monday), JarvisUsagePeriod.all.reportScope(now: tuesday))
    }

    @MainActor
    func testARollingReadFromAnotherDayIsReadAgainNotShownAndAnOldGitHubFigureWaitsBeforeAsking() async throws {
        let store = JarvisProviderUsageStore()
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .sevenDays, groupBy: "service")
        let day = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let body = azureJSON(period: "7d", bill: billJSON(total: 50))

        let first = startAzureRead(store, key, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(body.utf8))))
        await first.value
        XCTAssertEqual(store.azureSlot(key, for: account).value?.bill.value?.total, 50)

        let later = day.addingTimeInterval(24 * 3600)
        let second = startAzureRead(store, key, account, now: later, force: false)
        try await waitForRead(on: gate)
        let whileLoading = store.azureSlot(key, for: account)
        XCTAssertNil(whileLoading.value, "yesterday's seven days are not today's")
        XCTAssertTrue(whileLoading.isLoading)
        await gate.release(.failure(CancellationError()))
        await second.value

        let providerStale = #"{"status":"unavailable","reason":"GitHub is limiting requests.","checkedAt":"x"}"#
        let github = startGitHubRead(store, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(providerStale.utf8))))
        await github.value
        XCTAssertNotNil(store.githubSlot(for: account).failedAt, "a provider that could not refresh makes the page wait")
    }

    @MainActor
    func testTheSameKeyAfterMidnightIsNotDrawnAndIsReadAgainForARollingDayAndForANewMonth() async throws {
        let store = JarvisProviderUsageStore()
        let (account, gate) = try makeGatedClient()
        let day = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let afterMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T23:30:00Z"))
        let newYear = try XCTUnwrap(JarvisUsageDates.instant("2026-12-31T23:30:00Z"))
        let rolling = JarvisProviderUsageStore.AzureKey(period: .sevenDays, groupBy: "service")
        let month = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")

        for (key, period, today, later, nextToday) in [
            (rolling, "7d", "2026-12-13", afterMidnight, "2026-12-14"),
            (month, "current_month", "2026-12-13", newYear, "2027-01-01"),
        ] {
            let first = startAzureRead(store, key, account, now: day)
            try await waitForRead(on: gate)
            await gate.release(.success(HTTPResponse(
                statusCode: 200, body: Data(azureJSON(period: period, today: today, bill: billJSON(total: 50)).utf8)
            )))
            await first.value
            XCTAssertEqual(store.azureSlotOrSamePeriod(key, for: account, now: day).value?.bill.value?.total, 50)

            let drawn = store.azureSlotOrSamePeriod(key, for: account, now: later)
            XCTAssertNil(drawn.value, "\(period): the bill and the header never show a window the day has moved past")
            XCTAssertNil(drawn.receivedAt)

            let second = startAzureRead(store, key, account, now: later, force: false)
            try await waitForRead(on: gate)
            XCTAssertTrue(store.azureSlotOrSamePeriod(key, for: account, now: later).isLoading)
            await gate.release(.success(HTTPResponse(
                statusCode: 200, body: Data(azureJSON(period: period, today: nextToday, bill: billJSON(total: 60)).utf8)
            )))
            await second.value
            XCTAssertEqual(store.azureSlotOrSamePeriod(key, for: account, now: later).value?.bill.value?.total, 60)
        }
    }

    @MainActor
    func testAnExpiredFigureWaitsOutTheCooldownAfterAFailureAndRefreshReadsAnyway() async throws {
        let store = JarvisProviderUsageStore()
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .sevenDays, groupBy: "service")
        // Read now, but for the Copenhagen day before, so the figure is already old when the page looks again.
        let now = Date()
        var copenhagen = Calendar(identifier: .gregorian)
        copenhagen.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Copenhagen"))
        let yesterday = try XCTUnwrap(copenhagen.date(byAdding: .day, value: -1, to: now))
        let parts = copenhagen.dateComponents([.year, .month, .day], from: yesterday)
        let oldDay = String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)

        let first = startAzureRead(store, key, account, now: now)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(
            statusCode: 200, body: Data(azureJSON(period: "7d", today: oldDay, bill: billJSON(total: 50)).utf8)
        )))
        await first.value
        let failing = startAzureRead(store, key, account, now: now)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 500)))
        await failing.value

        let waiting = startAzureRead(store, key, account, now: now, force: false)
        for _ in 0..<200 { await Task.yield() }
        let askedAgain = await gate.pending
        await gate.release(.failure(CancellationError()))
        await waiting.value
        XCTAssertEqual(askedAgain, 0, "the failure's cooldown holds even though the old figure was dropped")
        let held = store.azureSlotOrSamePeriod(key, for: account, now: now)
        XCTAssertNil(held.value)
        XCTAssertNotNil(held.failure, "a failure panel with Retry, not a skeleton that never ends")

        let retry = startAzureRead(store, key, account, now: now, force: true)
        try await waitForRead(on: gate)
        await gate.release(.failure(CancellationError()))
        await retry.value
    }

    @MainActor
    func testAProviderOutageStaysRetryableAndAMissingRouteReadsAsNotThereYet() async throws {
        let store = JarvisProviderUsageStore()
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")

        let outage = startAzureRead(store, key, account)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 503)))
        await outage.value
        XCTAssertEqual(store.azureSlot(key, for: account).failure, .offline, "a 503 keeps Retry")

        let missing = startAzureRead(store, key, account)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 404)))
        await missing.value
        XCTAssertEqual(store.azureSlot(key, for: account).failure, .unavailable)
    }

    @MainActor
    private func lateAzureRead(ending outcome: Result<HTTPResponse, Error>) async throws {
        let store = JarvisProviderUsageStore()
        let (accountA, gateA) = try makeGatedClient()
        let (accountB, gateB) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")

        XCTAssertNil(store.azureSlot(key, for: accountA).value, "nothing is shown before the page has adopted a client")
        let first = startAzureRead(store, key, accountA)
        try await waitForRead(on: gateA)
        let second = startAzureRead(store, key, accountB)
        try await waitForRead(on: gateB)
        XCTAssertTrue(store.azureSlot(key, for: accountB).isLoading)
        XCTAssertFalse(store.azureSlot(key, for: accountA).isLoading, "account A's figures are gone from the store")

        await gateA.release(outcome)
        await first.value
        let whileBLoads = store.azureSlot(key, for: accountB)
        XCTAssertTrue(whileBLoads.isLoading, "a late end for account A never clears the loading state of account B")
        XCTAssertNil(whileBLoads.value)
        XCTAssertNil(whileBLoads.failure)

        await gateB.release(.success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 222).utf8))))
        await second.value
        let done = store.azureSlot(key, for: accountB)
        XCTAssertFalse(done.isLoading)
        XCTAssertEqual(done.value?.bill.value?.total, 222)
        XCTAssertNil(store.azureSlot(key, for: accountA).value)
    }

    @MainActor
    func testALateAzureAnswerForThePreviousAccountNeverLandsOnTheNewOne() async throws {
        try await lateAzureRead(ending: .success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 111).utf8))))
    }

    @MainActor
    func testALateAzureFailureOrCancellationForThePreviousAccountIsDropped() async throws {
        try await lateAzureRead(ending: .success(HTTPResponse(statusCode: 500)))
        try await lateAzureRead(ending: .failure(CancellationError()))
    }

    @MainActor
    func testReturningDuringCancelledAzureReadRetriesOnceAndKeepsTheWarmResult() async throws {
        let day = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let store = JarvisProviderUsageStore(clock: { day })
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")
        let leaving = startAzureRead(store, key, account, now: day, force: false)
        try await waitForRead(on: gate)
        let returning = startAzureRead(store, key, account, now: day, force: false)
        await Task.yield()
        leaving.cancel()
        await gate.release(.failure(CancellationError()))
        await leaving.value
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 70).utf8))))
        await returning.value
        let warm = startAzureRead(store, key, account, now: day.addingTimeInterval(1), force: false)
        await Task.yield()
        await warm.value
        let count = await gate.requests
        XCTAssertEqual(count, 2)
        XCTAssertEqual(store.azureSlot(key, for: account).value?.bill.value?.total, 70)
        let pull = startAzureRead(store, key, account, now: day.addingTimeInterval(2), force: true)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 71).utf8))))
        await pull.value
        XCTAssertEqual(store.azureSlot(key, for: account).value?.bill.value?.total, 71)
    }

    @MainActor
    func testAzureRefusalRemovesThePreviousBill() async throws {
        let day = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let store = JarvisProviderUsageStore(clock: { day })
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")
        let first = startAzureRead(store, key, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 70).utf8))))
        await first.value
        let second = startAzureRead(store, key, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 403)))
        await second.value
        let slot = store.azureSlotOrSamePeriod(key, for: account, now: day)
        XCTAssertNil(slot.value)
        XCTAssertEqual(slot.failure, .signInRequired)
    }

    @MainActor
    func testACancelledReadLeavesTheHeldFigureAndClearsLoading() async throws {
        // The fixture bill belongs to this local day. A different day correctly discards it before the read.
        let day = try XCTUnwrap(JarvisUsageDates.instant("2026-12-13T11:00:00Z"))
        let store = JarvisProviderUsageStore(clock: { day })
        let (account, gate) = try makeGatedClient()
        let key = JarvisProviderUsageStore.AzureKey(period: .currentMonth, groupBy: "service")

        let first = startAzureRead(store, key, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(azureBody(total: 70).utf8))))
        await first.value

        let second = startAzureRead(store, key, account, now: day)
        try await waitForRead(on: gate)
        await gate.release(.failure(CancellationError()))
        await second.value
        let slot = store.azureSlot(key, for: account)
        XCTAssertFalse(slot.isLoading)
        XCTAssertNil(slot.failure, "a cancelled read is not a failure")
        XCTAssertEqual(slot.value?.bill.value?.total, 70)
    }

    @MainActor
    func testAGitHubFigureFromTheMonthThatEndedIsNeverDrawnReusedOrCarriedAfterMidnightUTC() async throws {
        let beforeMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-11-30T23:59:00Z"))
        let afterMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-12-01T00:01:00Z"))
        var clockNow = beforeMidnight
        let store = JarvisProviderUsageStore(clock: { clockNow })
        let (account, gate) = try makeGatedClient()
        let november = #"{"status":"ok","fetchedAt":"2026-11-30T23:58:00Z","stale":false,"month":"2026-11"}"#

        let first = startGitHubRead(store, account, now: beforeMidnight)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
        await first.value
        XCTAssertEqual(store.githubSlot(for: account, now: beforeMidnight).value?.value?.month, "2026-11")

        // Two minutes later it is December UTC: the header and the tab draw nothing from November.
        let drawn = store.githubSlot(for: account, now: afterMidnight)
        XCTAssertNil(drawn.value)
        XCTAssertNil(drawn.receivedAt)

        // The refresh fails: the old month is not kept as a fallback, and the wait after a failure still applies.
        clockNow = afterMidnight
        let second = Task { await store.loadGitHub(client: account, force: false, now: afterMidnight) }
        try await waitForRead(on: gate)
        XCTAssertNil(store.githubSlot(for: account, now: afterMidnight).value)
        await gate.release(.success(HTTPResponse(statusCode: 500)))
        await second.value
        let failed = store.githubSlot(for: account, now: afterMidnight)
        XCTAssertNil(failed.value, "a failed refresh never brings November back")
        XCTAssertNotNil(failed.failure)
        let again = Task { await store.loadGitHub(client: account, force: false, now: afterMidnight.addingTimeInterval(60)) }
        await again.value
        let asked = await gate.pending
        XCTAssertEqual(asked, 0, "the provider is not asked again inside the cooldown just because the month turned")

        // A read begun before midnight that lands after it, with the provider unable to answer, does not carry November.
        let other = JarvisProviderUsageStore(clock: { clockNow })
        clockNow = beforeMidnight
        let held = startGitHubRead(other, account, now: beforeMidnight)
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
        await held.value
        let delayed = startGitHubRead(other, account, now: beforeMidnight)
        try await waitForRead(on: gate)
        clockNow = afterMidnight
        let unavailable = #"{"status":"unavailable","reason":"GitHub is limiting requests.","checkedAt":"x"}"#
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(unavailable.utf8))))
        await delayed.value
        XCTAssertEqual(
            other.githubSlot(for: account, now: afterMidnight).value,
            .unavailable(reason: "GitHub is limiting requests.")
        )
    }

    @MainActor
    func testADelayedGitHubSuccessForTheMonthThatEndedIsRejectedAndTheNewMonthIsReadExactlyOnce() async throws {
        let beforeMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-11-30T23:59:59Z"))
        let afterMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-12-01T00:00:02Z"))
        let november = #"{"status":"ok","fetchedAt":"2026-11-30T23:59:58Z","stale":false,"month":"2026-11"}"#
        let december = #"{"status":"ok","fetchedAt":"2026-12-01T00:00:03Z","stale":false,"month":"2026-12"}"#

        // Begun before midnight, the answer is still November and lands after it: it is never stored, and December
        // is read once.
        var clockNow = beforeMidnight
        let store = JarvisProviderUsageStore(clock: { clockNow })
        let (account, gate) = try makeGatedClient()
        let read = startGitHubRead(store, account, now: beforeMidnight)
        try await waitForRead(on: gate)
        clockNow = afterMidnight
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
        try await waitForRead(on: gate)
        XCTAssertNil(store.githubSlot(for: account, now: afterMidnight).value, "November is not drawn while December loads")
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(december.utf8))))
        await read.value
        let landed = store.githubSlot(for: account, now: afterMidnight)
        XCTAssertEqual(landed.value?.value?.month, "2026-12")
        XCTAssertFalse(landed.isLoading)
        XCTAssertNil(landed.failure)
        for _ in 0..<50 { await Task.yield() }
        let extra = await gate.pending
        XCTAssertEqual(extra, 0, "one recovery read, no more")

        // The server is still on November for the recovery read too: a retryable failure, nothing drawn, no loop,
        // no spinner, and the wait after a failure applies to a read that is not forced.
        clockNow = beforeMidnight
        let stuck = JarvisProviderUsageStore(clock: { clockNow })
        let again = startGitHubRead(stuck, account, now: beforeMidnight)
        try await waitForRead(on: gate)
        clockNow = afterMidnight
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
        await again.value
        let failed = stuck.githubSlot(for: account, now: afterMidnight)
        XCTAssertNil(failed.value)
        XCTAssertNotNil(failed.failure)
        XCTAssertFalse(failed.isLoading)
        for _ in 0..<50 { await Task.yield() }
        let stillOne = await gate.pending
        XCTAssertEqual(stillOne, 0, "no third read")
        await stuck.loadGitHub(client: account, force: false, now: afterMidnight.addingTimeInterval(30))
        let quiet = await gate.pending
        XCTAssertEqual(quiet, 0, "inside the cooldown a plain read does not ask again")
        let retry = startGitHubRead(stuck, account, now: afterMidnight.addingTimeInterval(30))
        try await waitForRead(on: gate)
        await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(december.utf8))))
        await retry.value
        XCTAssertEqual(stuck.githubSlot(for: account, now: afterMidnight).value?.value?.month, "2026-12")
        XCTAssertNil(stuck.githubSlot(for: account, now: afterMidnight).failure)
    }

    @MainActor
    func testAFailedOrCancelledGitHubRecoveryReadAfterTheMonthTurnedLeavesNothingFromLastMonth() async throws {
        let beforeMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-11-30T23:59:59Z"))
        let afterMidnight = try XCTUnwrap(JarvisUsageDates.instant("2026-12-01T00:00:02Z"))
        let november = #"{"status":"ok","fetchedAt":"2026-11-30T23:59:58Z","stale":false,"month":"2026-11"}"#
        let (account, gate) = try makeGatedClient()

        for ending in [Result<HTTPResponse, Error>.success(HTTPResponse(statusCode: 500)), .failure(CancellationError())] {
            var clockNow = beforeMidnight
            let store = JarvisProviderUsageStore(clock: { clockNow })
            let read = startGitHubRead(store, account, now: beforeMidnight)
            try await waitForRead(on: gate)
            clockNow = afterMidnight
            await gate.release(.success(HTTPResponse(statusCode: 200, body: Data(november.utf8))))
            try await waitForRead(on: gate)
            await gate.release(ending)
            await read.value
            let slot = store.githubSlot(for: account, now: afterMidnight)
            XCTAssertNil(slot.value)
            XCTAssertFalse(slot.isLoading)
            if case .failure(let error) = ending, error is CancellationError {
                XCTAssertNil(slot.failure, "a cancelled read is not a failure")
            } else {
                XCTAssertNotNil(slot.failure)
            }
        }
    }

    func testTheNextUTCMonthStartIsExactAcrossAMonthAndAYear() throws {
        let late = try XCTUnwrap(JarvisUsageDates.instant("2026-11-30T23:59:59Z"))
        let december = try XCTUnwrap(JarvisUsageDates.instant("2026-12-01T00:00:00Z"))
        let newYear = try XCTUnwrap(JarvisUsageDates.instant("2027-01-01T00:00:00Z"))
        XCTAssertEqual(JarvisGitHubUsage.nextMonthStart(after: late), december)
        XCTAssertEqual(JarvisGitHubUsage.nextMonthStart(after: december.addingTimeInterval(86_400 * 20)), newYear)
        XCTAssertEqual(JarvisGitHubUsage.monthKey(for: december), "2026-12")
    }

    @MainActor
    func testALateGitHubReadForThePreviousAccountNeverTouchesTheNewOne() async throws {
        let store = JarvisProviderUsageStore()
        let (accountA, gateA) = try makeGatedClient()
        let (accountB, gateB) = try makeGatedClient()

        let first = startGitHubRead(store, accountA)
        try await waitForRead(on: gateA)
        let second = startGitHubRead(store, accountB)
        try await waitForRead(on: gateB)

        await gateA.release(.success(HTTPResponse(statusCode: 500)))
        await first.value
        XCTAssertTrue(store.githubSlot(for: accountB).isLoading)
        XCTAssertNil(store.githubSlot(for: accountB).failure)

        await gateB.release(.success(HTTPResponse(
            statusCode: 200, body: Data(#"{"status":"not_connected","reason":"No token."}"#.utf8)
        )))
        await second.value
        let slot = store.githubSlot(for: accountB)
        XCTAssertFalse(slot.isLoading)
        XCTAssertEqual(slot.value, .notConnected(reason: "No token."))
        XCTAssertNil(store.githubSlot(for: accountA).value)
    }

    private func azureBody(total: Double) -> String {
        azureJSON(bill: billJSON(total: total))
    }

    private func makeGatedClient() throws -> (JarvisUsageClient, GatedTransport) {
        let gate = GatedTransport()
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 0, delay: .zero, maximumDelay: .zero)
            ),
            transport: gate,
            tokenStore: UsageTokenStore(),
            accessTokenProvider: UsageTokenProvider()
        )
        return (JarvisUsageClient(client: client), gate)
    }

}


private func waitForRead(on gate: GatedTransport) async throws {
    for _ in 0..<20_000 {
        if await gate.pending > 0 { return }
        await Task.yield()
    }
    XCTFail("the read never reached the transport")
}

/// Free functions, so the reads that run in the background capture neither the test case nor anything else but the store.
@MainActor
private func startAzureRead(
    _ store: JarvisProviderUsageStore, _ key: JarvisProviderUsageStore.AzureKey, _ client: JarvisUsageClient,
    now: Date = Date(), force: Bool = true
) -> Task<Void, Never> {
    Task { await store.loadAzure(key, client: client, force: force, now: now) }
}

@MainActor
private func startGitHubRead(
    _ store: JarvisProviderUsageStore, _ client: JarvisUsageClient, now: Date = Date()
) -> Task<Void, Never> {
    Task { await store.loadGitHub(client: client, force: true, now: now) }
}

/// Holds each request until the test lets it end, so a read can finish after the account has changed.
private actor GatedTransport: HTTPTransport {
    private(set) var requests = 0
    private var waiting: [CheckedContinuation<HTTPResponse, Error>] = []
    var pending: Int { waiting.count }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        requests += 1
        return try await withCheckedThrowingContinuation { waiting.append($0) }
    }

    func release(_ result: Result<HTTPResponse, Error>) {
        guard !waiting.isEmpty else { return }
        waiting.removeFirst().resume(with: result)
    }
}

private actor UsageTokenStore: TokenStore {
    func read() async throws -> String? { "token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private actor UsageTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "token" }
    func requestSignIn() async {}
}
