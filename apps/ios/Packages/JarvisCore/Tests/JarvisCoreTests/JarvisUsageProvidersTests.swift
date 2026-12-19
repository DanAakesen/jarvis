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
}
