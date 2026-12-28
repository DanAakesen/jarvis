import Foundation
import XCTest
@testable import JarvisCore

/// Pages follow the service's size cut (#2913): the newest row is always whole, older rows follow only while they fit,
/// and `nextCursor` covers the rest.
@MainActor
final class WatchChatHistoryTests: XCTestCase {
    func testNormalPagesTakeOneReadAndShortPagesAreReadBack() async throws {
        let plain = SizedHistory(newest: 40)
        var rows = try await recent(plain)
        XCTAssertEqual(rows.map(\.id), ["35", "36", "37", "38", "39", "40"])
        var reads = await plain.reads
        XCTAssertEqual(reads, ["6 -"])

        // Large blocks, short words: a reply leaves room for one short message beside it.
        let large = SizedHistory(newest: 40, large: [36, 38, 40], largeSize: 990)
        rows = try await recent(large)
        XCTAssertEqual(rows.map(\.id), ["35", "36", "37", "38", "39", "40"])
        reads = await large.reads
        XCTAssertEqual(reads, ["6 -", "4 39", "2 37"])

        // The largest replies fill a page alone; the reads stop rather than chase six rows.
        let largest = SizedHistory(newest: 40, large: [36, 38, 40])
        rows = try await recent(largest)
        XCTAssertEqual(rows.map(\.id), ["38", "39", "40"])
        reads = await largest.reads
        XCTAssertEqual(reads, ["6 -", "5 40", "4 39"])
    }

    func testALargeNewestTextFitsThePayloadWithoutMoreReads() async throws {
        let server = SizedHistory(newest: 40, large: [40], words: [40: String(repeating: "\"", count: 30_000)])

        let rows = try await recent(server)

        XCTAssertEqual(rows.map(\.id), ["40"])
        XCTAssertLessThanOrEqual(try WatchCodec.encode(rows).count, WatchLimits.payloadBytes)
        let reads = await server.reads
        XCTAssertEqual(reads, ["6 -"])
    }

    func testATargetKeepsItsContextAcrossPageCutsAndIsNeverPagedTo() async throws {
        // The newest reply is the target and fills its page; its context is read once.
        let newest = SizedHistory(newest: 40, large: [40])
        var rows = try await around("40", newest)
        XCTAssertEqual(rows.map(\.id), ["37", "38", "39", "40"])
        var reads = await newest.reads
        XCTAssertEqual(reads, ["20 -", "3 40"])

        // Behind many large replies it is read by its own cursor, and nothing across the gap is stitched on.
        let old = SizedHistory(newest: 400, large: Set(stride(from: 100, through: 400, by: 2)))
        rows = try await around("100", old)
        XCTAssertEqual(rows.map(\.id), ["97", "98", "99", "100"])
        reads = await old.reads
        XCTAssertEqual(reads, ["20 -", "4 101", "3 100"])

        // Among the latest rows, what followed it comes too.
        let recent = SizedHistory(newest: 40)
        rows = try await around("35", recent)
        XCTAssertEqual(rows.map(\.id), ["32", "33", "34", "35", "36", "37", "38"])

        let missing = SizedHistory(newest: 40, hidden: [35])
        rows = try await around("35", missing)
        XCTAssertEqual(rows.map(\.id), [])
        reads = await missing.reads
        XCTAssertEqual(reads, ["20 -"])
    }

    func testAWindowOfLongRepliesKeepsTheTargetInsideThePayload() async throws {
        let long = String(repeating: "a", count: 15_000)
        let server = SizedHistory(newest: 40, words: Dictionary(uniqueKeysWithValues: (32...40).map { ($0, long) }))

        let rows = try await around("35", server)

        XCTAssertEqual(rows.map(\.id), ["34", "35"])
        XCTAssertLessThanOrEqual(try WatchCodec.encode(rows).count, WatchLimits.payloadBytes)
    }

    func testAFailedContextReadKeepsTheTargetAndAnOwnerChangeShowsNothing() async throws {
        let offline = SizedHistory(newest: 40, large: [40], failingAfter: 1)
        let rows = try await around("40", offline)
        XCTAssertEqual(rows.map(\.id), ["40"])

        for reads in [0, 1] {
            let server = SizedHistory(newest: 40, large: [40])
            var seen = 0
            do {
                _ = try await WatchChatHistory.around("40", isCurrent: {
                    defer { seen += 1 }
                    return seen < reads
                }) { try await server.page(limit: $0, before: $1) }
                XCTFail("Expected the account change to stop the read")
            } catch {
                XCTAssertEqual(error as? WatchFailure, .signInRequired)
            }
            let made = await server.reads
            XCTAssertEqual(made.count, reads + 1)
        }
    }

    private func recent(_ server: SizedHistory) async throws -> [WatchHistoryMessage] {
        try await WatchChatHistory.recent(isCurrent: { true }) { try await server.page(limit: $0, before: $1) }
    }

    private func around(_ id: String, _ server: SizedHistory) async throws -> [WatchHistoryMessage] {
        try await WatchChatHistory.around(id, isCurrent: { true }) { try await server.page(limit: $0, before: $1) }
    }
}

/// Messages 1...`newest`. A page holds 1,000 units; a message costs 10 and a `large` one `largeSize`.
private actor SizedHistory {
    private let newest: Int
    private let large: Set<Int>
    private let largeSize: Int
    private let words: [Int: String]
    private let hidden: Set<Int>
    private let failingAfter: Int
    private(set) var reads: [String] = []

    init(newest: Int, large: Set<Int> = [], largeSize: Int = 1_000, words: [Int: String] = [:], hidden: Set<Int> = [],
         failingAfter: Int = .max) {
        self.newest = newest
        self.large = large
        self.largeSize = largeSize
        self.words = words
        self.hidden = hidden
        self.failingAfter = failingAfter
    }

    func page(limit: Int, before: String?) throws -> ChatHistoryPage {
        reads.append("\(limit) \(before ?? "-")")
        if reads.count > failingAfter { throw JarvisClientError.networkFailure }
        var id = (before.flatMap(Int.init) ?? newest + 1) - 1
        var rows: [[String: Any]] = []
        var size = 0
        var oldest: Int?
        while id > 0, rows.count < limit {
            if !hidden.contains(id) {
                size += large.contains(id) ? largeSize : 10
                if !rows.isEmpty, size > 1_000 { break }
                rows.insert(row(id), at: 0)
                oldest = id
            }
            id -= 1
        }
        let body: [String: Any] = ["messages": rows, "nextCursor": id > 0 ? oldest.map(String.init) as Any : NSNull()]
        return try JSONDecoder().decode(ChatHistoryPage.self, from: JSONSerialization.data(withJSONObject: body))
    }

    private func row(_ id: Int) -> [String: Any] {
        ["id": String(id), "sessionId": "12", "channel": "chat", "language": "en",
         "role": id.isMultiple(of: 2) ? "jarvis" : "dan", "text": words[id] ?? "Message \(id)", "interrupted": false,
         "at": "2026-12-28T10:00:00Z", "toolCalls": [Any](), "attachments": [Any]()]
    }
}
