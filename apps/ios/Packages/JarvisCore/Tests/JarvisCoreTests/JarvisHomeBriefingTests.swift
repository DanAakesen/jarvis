import Foundation
import XCTest
@testable import JarvisCore

final class JarvisHomeBriefingTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func iso(_ offset: TimeInterval) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: now.addingTimeInterval(offset))
    }

    private func itemJSON(
        id: String = "a", revision: String = "r1", headline: String = "Leave at 14:10 for Sofie",
        body: String = "Traffic is heavy, so leave at 14:10 to arrive on time.", highlights: String = #"["14:10"]"#,
        expires: TimeInterval = 600, feedback: String = "null"
    ) -> String {
        #"{"id":"\#(id)","revision":"\#(revision)","headline":"\#(headline)","body":"\#(body)","highlights":\#(highlights),"expiresAt":"\#(iso(expires))","feedback":\#(feedback)}"#
    }

    private func answer(state: String = "ready", generated: String? = nil, items: [String]) -> Data {
        let stamp = generated ?? #""\#(iso(-60))""#
        return Data(#"{"state":"\#(state)","generatedAt":\#(stamp),"items":[\#(items.joined(separator: ","))]}"#.utf8)
    }

    private func briefing(_ items: [String]) throws -> JarvisHomeBriefing {
        try XCTUnwrap(JarvisHomeBriefing.decode(answer(items: items)))
    }

    // MARK: Wire

    func testDecodesAnAnswerInServerOrder() throws {
        let value = try briefing([itemJSON(id: "b", expires: 900), itemJSON(id: "a", expires: 300)])
        XCTAssertEqual(value.items.map(\.id), ["b", "a"])
        XCTAssertEqual(value.live(at: now).map(\.id), ["b", "a"])
        XCTAssertEqual(value.nextExpiry(after: now), now.addingTimeInterval(300).rounded())
    }

    func testEmptyAnswerNeedsNoItemsAndReadyNeedsSome() {
        XCTAssertNotNil(JarvisHomeBriefing.decode(answer(state: "empty", generated: "null", items: [])))
        XCTAssertNotNil(JarvisHomeBriefing.decode(answer(state: "unavailable", generated: "null", items: [])))
        XCTAssertNil(JarvisHomeBriefing.decode(answer(state: "ready", items: [])))
        XCTAssertNil(JarvisHomeBriefing.decode(answer(state: "empty", items: [itemJSON()])))
    }

    func testAnythingOffRefusesTheWholeAnswer() {
        let refused: [Data] = [
            Data("not json".utf8),
            Data(#"{"state":"ready","generatedAt":null,"items":[],"extra":1}"#.utf8),
            answer(state: "later", items: [itemJSON()]),
            answer(items: [itemJSON(), itemJSON()]),
            answer(items: [itemJSON(headline: " padded")]),
            answer(items: [itemJSON(headline: String(repeating: "x", count: 121))]),
            answer(items: [itemJSON(body: "two\\nlines")]),
            answer(items: [itemJSON(highlights: #"["not in the text"]"#)]),
            answer(items: [itemJSON(highlights: #"["14:10","14:10"]"#)]),
            answer(items: [itemJSON(highlights: #"[]"#)]),
            answer(items: [itemJSON(highlights: #"["a","b","c"]"#)]),
            answer(items: [itemJSON(feedback: #""sideways""#)]),
            answer(generated: #""2026-02-30T10:00:00Z""#, items: [itemJSON()]),
            answer(generated: #""2026-05-01T10:00:00+02:00""#, items: [itemJSON()]),
            answer(items: (0..<8).map { itemJSON(id: "i\($0)") }),
        ]
        for (index, data) in refused.enumerated() {
            XCTAssertNil(JarvisHomeBriefing.decode(data), "answer \(index) should be refused")
        }
    }

    func testInstantsAcceptFractionsAndRefuseImpossibleDates() {
        XCTAssertEqual(JarvisHomeBriefingWire.instant("2026-01-02T03:04:05Z"), Date(timeIntervalSince1970: 1_767_323_045))
        XCTAssertEqual(try XCTUnwrap(JarvisHomeBriefingWire.instant("2026-01-02T03:04:05.250Z")).timeIntervalSince1970, 1_767_323_045.25, accuracy: 0.001)
        for bad in ["2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00", "2026-01-01 00:00:00Z", "2026-01-01T00:00:00.Z"] {
            XCTAssertNil(JarvisHomeBriefingWire.instant(bad), bad)
        }
    }

    func testFeedbackIsKeptAndNeverNeededForTheWidget() throws {
        let value = try briefing([itemJSON(feedback: #""up""#)])
        XCTAssertEqual(value.items[0].feedback, .up)
    }

    func testSeenIsOptionalPerMessageAndMustBeAFlagWhenPresent() throws {
        let marked = itemJSON(id: "a").dropLast() + #","seen":true}"#
        let plain = itemJSON(id: "b")
        let value = try briefing([String(marked), plain])
        XCTAssertEqual(value.items.map(\.seen), [true, nil])
        XCTAssertEqual(try briefing([String(itemJSON().dropLast() + #","seen":false}"#)]).items[0].seen, false)
        for bad in [#""yes""#, "null"] {
            XCTAssertNil(JarvisHomeBriefing.decode(answer(items: [String(itemJSON().dropLast() + #","seen":\#(bad)}"#)])), bad)
        }
    }

    // MARK: Opening

    func testOpeningMatchesTheMessageTheWidgetDrew() throws {
        let value = try briefing([itemJSON(id: "a", revision: "r2"), itemJSON(id: "b", expires: 900)])
        guard case .current(let same) = JarvisHomeBriefingOpening.resolve(.init(id: "b", revision: "r1"), in: value, now: now) else {
            return XCTFail("Expected the same message")
        }
        XCTAssertEqual(same.id, "b")
        guard case .revised(let changed) = JarvisHomeBriefingOpening.resolve(.init(id: "a", revision: "r1"), in: value, now: now) else {
            return XCTFail("Expected a revised message")
        }
        XCTAssertEqual(changed.revision, "r2")
        guard case .gone(let remaining) = JarvisHomeBriefingOpening.resolve(.init(id: "dismissed", revision: "r1"), in: value, now: now) else {
            return XCTFail("Expected a gone message")
        }
        XCTAssertEqual(remaining.map(\.id), ["a", "b"])
        guard case .current(let first) = JarvisHomeBriefingOpening.resolve(nil, in: value, now: now) else {
            return XCTFail("Expected the first live message")
        }
        XCTAssertEqual(first.id, "a")
    }

    func testOpeningNeverShowsAnExpiredMessage() throws {
        let value = try briefing([itemJSON(id: "a", expires: 60)])
        XCTAssertEqual(
            JarvisHomeBriefingOpening.resolve(.init(id: "a", revision: "r1"), in: value, now: now.addingTimeInterval(120)),
            .nothing(.ready)
        )
        let empty = try XCTUnwrap(JarvisHomeBriefing.decode(answer(state: "unavailable", generated: "null", items: [])))
        XCTAssertEqual(JarvisHomeBriefingOpening.resolve(nil, in: empty, now: now), .nothing(.unavailable))
    }

    // MARK: Widget data

    private func widgetData(_ items: [String], at date: Date? = nil) throws -> JarvisHomeBriefingWidgetData {
        let live = try briefing(items).live(at: date ?? now)
        return JarvisHomeBriefingWidgetData(
            generatedAt: date ?? now, state: live.isEmpty ? .empty : .ready, serverGeneratedAt: nil,
            entries: live.map { .init(id: $0.id, revision: $0.revision, headline: $0.headline, highlights: $0.highlights, expiresAt: $0.expiresAt) }
        )
    }

    func testTimelineAdvancesInServerOrderAtEachExpiryAndThenOnlyPointsToTheApp() throws {
        let data = try widgetData([itemJSON(id: "a", expires: 300), itemJSON(id: "b", expires: 900)])
        let snapshot = JarvisWidgetSnapshot(homeBriefing: .init(status: .ok, value: data))
        let plan = JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .briefing, now: now)
        func glance(_ at: TimeInterval) throws -> JarvisWidgetEntry.BriefingGlance {
            try XCTUnwrap(plan.entries.last { $0.date <= now.addingTimeInterval(at) }).briefingGlance
        }
        XCTAssertEqual(try glance(0), .current(data.entries[0]))
        XCTAssertEqual(try glance(301), .current(data.entries[1]))
        XCTAssertEqual(try glance(901), .notCurrent, "messages that ran out locally are not a confirmed empty briefing")
    }

    func testNoBriefingIsOnlyAConfirmedFreshEmpty() throws {
        func glance(
            _ state: JarvisHomeBriefingWidgetData.State, status: JarvisWidgetSnapshot.Section<JarvisHomeBriefingWidgetData>.Status = .ok,
            readAt: Date? = nil, at moment: Date? = nil
        ) -> JarvisWidgetEntry.BriefingGlance {
            let data = JarvisHomeBriefingWidgetData(generatedAt: readAt ?? now, state: state, serverGeneratedAt: nil, entries: [])
            let snapshot = JarvisWidgetSnapshot(homeBriefing: .init(status: status, value: data))
            return JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .briefing, now: moment ?? now).entries[0].briefingGlance
        }
        XCTAssertEqual(glance(.empty), .empty)
        XCTAssertEqual(glance(.empty, status: .error), .notCurrent)
        XCTAssertEqual(glance(.empty, status: .offline), .notCurrent)
        XCTAssertEqual(glance(.empty, at: now.addingTimeInterval(JarvisWidgetPolicy.staleAfter(.briefing) + 1)), .notCurrent)
        XCTAssertEqual(glance(.ready), .notCurrent, "ready with nothing live ran out here and was not confirmed empty")
        XCTAssertEqual(glance(.unavailable), .notCurrent)
        XCTAssertEqual(glance(.olderServer), .notCurrent)

        let confirmed = JarvisHomeBriefingWidgetData(generatedAt: now, state: .empty, serverGeneratedAt: nil, entries: [])
        let plan = JarvisWidgetTimeline.plan(
            for: .snapshot(JarvisWidgetSnapshot(homeBriefing: .init(status: .ok, value: confirmed))), topic: .briefing, now: now
        )
        let late = try XCTUnwrap(plan.entries.last)
        XCTAssertEqual(late.briefingGlance, .notCurrent, "a confirmed empty turns into Open Jarvis when it is overdue")
    }

    func testAnOverdueReadIsNeverDrawnAsCurrent() throws {
        let data = try widgetData([itemJSON(expires: 7200)])
        let late = now.addingTimeInterval(JarvisWidgetPolicy.staleAfter(.briefing) + 60)
        XCTAssertEqual(JarvisWidgetTimeline.plan(for: .snapshot(JarvisWidgetSnapshot(homeBriefing: .init(status: .ok, value: data))),
                                                 topic: .briefing, now: late).entries[0].briefingGlance, .notCurrent)
        let failed = JarvisWidgetSnapshot(homeBriefing: .init(status: .offline, value: data))
        XCTAssertEqual(JarvisWidgetTimeline.plan(for: .snapshot(failed), topic: .briefing, now: now).entries[0].briefingGlance, .notCurrent)
        XCTAssertEqual(JarvisWidgetTimeline.plan(for: .snapshot(JarvisWidgetSnapshot()), topic: .briefing, now: now).entries[0].briefingGlance, .notCurrent)
    }

    func testSnapshotsWrittenBeforeTheBriefingStillDecode() throws {
        let value = JarvisWidgetSnapshot(homeBriefing: .init(status: .ok, value: try widgetData([itemJSON()])))
        let encoded = try JSONEncoder().encode(value)
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: encoded) as? [String: Any])
        object.removeValue(forKey: "homeBriefing")
        let old = try JSONSerialization.data(withJSONObject: object)
        let decoded = try JSONDecoder().decode(JarvisWidgetSnapshot.self, from: old)
        XCTAssertNil(decoded.homeBriefing.value)
        XCTAssertEqual(decoded.homeBriefing.status, .loading)
    }

    // MARK: Identity, glance and link

    func testPlacedLockWidgetsKeepTheirIdentity() {
        XCTAssertEqual(JarvisWidgetKind.lockUpNext.rawValue, "jarvis.widget.lock.upnext")
        XCTAssertEqual(JarvisWidgetKind.lockUpNext.topic, .briefing)
        XCTAssertEqual(JarvisWidgetKind.agendaSmall.topic, .agenda)
    }

    func testGlanceTextFitsTheInlineAndRectangularWidgets() {
        let short = JarvisHomeBriefingWidgetData.Entry(id: "a", revision: "r", headline: "Leave at 14:10", highlights: ["14:10"], expiresAt: now)
        XCTAssertEqual(JarvisHomeBriefingGlance.inline(short), "Leave at 14:10")
        let long = JarvisHomeBriefingWidgetData.Entry(
            id: "a", revision: "r", headline: "Leave at 14:10 to reach Sofie before the rain starts",
            highlights: ["Leave at 14:10 to reach Sofie before the rain", "14:10", "rain"], expiresAt: now
        )
        XCTAssertEqual(JarvisHomeBriefingGlance.inline(long), "14:10")
        XCTAssertTrue(JarvisHomeBriefingGlance.accessibilityLabel(short, language: .en).contains("Leave at 14:10"))
    }

    func testRectangularLineSaysOnlyWhatTheHeadlineDoesNot() {
        func entry(_ headline: String, _ highlights: [String]) -> JarvisHomeBriefingWidgetData.Entry {
            .init(id: "a", revision: "r", headline: headline, highlights: highlights, expiresAt: now)
        }
        let headline = "Leave at 14:10 to reach Sofie before the rain starts"
        // Some highlights are in the headline, some are not: only the others are drawn and read.
        let mixed = entry(headline, ["14:10", "Design review"])
        XCTAssertEqual(JarvisHomeBriefingGlance.highlightsLine(mixed), "Design review")
        XCTAssertEqual(
            JarvisHomeBriefingGlance.accessibilityLabel(mixed, language: .en),
            "\(JarvisWidgetCopy.displayNameHomeBriefing.text(language: .en)). \(headline). Design review"
        )
        // The headline carries them all: no second line, and VoiceOver reads the headline once.
        let all = entry(headline, ["14:10", "rain"])
        XCTAssertEqual(JarvisHomeBriefingGlance.highlightsLine(all), "")
        XCTAssertEqual(
            JarvisHomeBriefingGlance.accessibilityLabel(all, language: .en),
            "\(JarvisWidgetCopy.displayNameHomeBriefing.text(language: .en)). \(headline)"
        )
        // None is in the headline: both stay, in the backend's order.
        let none = entry(headline, ["Design review", "Sofie's flat"])
        XCTAssertEqual(JarvisHomeBriefingGlance.highlightsLine(none), "Design review \u{00b7} Sofie's flat")
        // The matching is the Home card's: case-sensitive, and only the first two highlights count.
        XCTAssertEqual(JarvisHomeBriefingGlance.highlightsLine(entry(headline, ["RAIN", "14:10", "Extra"])), "RAIN")
        // The inline widget stands on its own and ignores what the rectangular line leaves out.
        XCTAssertEqual(JarvisHomeBriefingGlance.inline(all), "14:10")
    }

    func testTapLinkNamesTheMessageDrawnAndRoundTrips() throws {
        let ref = JarvisHomeBriefingRef(id: "a b&c=é", revision: "r#1")
        let url = JarvisWidgetLink.briefingURL(ref)
        XCTAssertTrue(JarvisWidgetLink.isBriefingLink(url))
        XCTAssertEqual(JarvisWidgetLink.briefingRef(for: url), ref)
        XCTAssertEqual(JarvisWidgetLink.destination(for: url), .today)

        let bare = JarvisWidgetLink.url(for: .briefing)
        XCTAssertTrue(JarvisWidgetLink.isBriefingLink(bare))
        XCTAssertNil(JarvisWidgetLink.briefingRef(for: bare))
        XCTAssertNil(JarvisWidgetLink.briefingRef(for: try XCTUnwrap(URL(string: "jarvis-widget://briefing?id=a"))))
        XCTAssertNil(JarvisWidgetLink.briefingRef(for: try XCTUnwrap(URL(string: "jarvis-widget://agenda?id=a&revision=b"))))
        XCTAssertFalse(JarvisWidgetLink.isBriefingLink(JarvisWidgetLink.url(for: .agenda)))
    }

    func testRectangularLinkOpensTheCurrentMessageElseTheBriefing() throws {
        let data = try widgetData([itemJSON(id: "a")])
        let snapshot = JarvisWidgetSnapshot(homeBriefing: .init(status: .ok, value: data))
        let entry = try XCTUnwrap(JarvisWidgetTimeline.plan(for: .snapshot(snapshot), topic: .briefing, now: now).entries.first)
        XCTAssertEqual(JarvisWidgetLink.briefingRef(for: entry.briefingLink), JarvisHomeBriefingRef(id: "a", revision: "r1"))
        let empty = try XCTUnwrap(JarvisWidgetTimeline.plan(for: .snapshot(JarvisWidgetSnapshot()), topic: .briefing, now: now).entries.first)
        XCTAssertNil(JarvisWidgetLink.briefingRef(for: empty.briefingLink))
        XCTAssertTrue(JarvisWidgetLink.isBriefingLink(empty.briefingLink))
    }

    // MARK: Client

    func testReadIsOneGetWithNoQueryAndOlderServersAreRecognised() async throws {
        let transport = BriefingTransport([
            HTTPResponse(statusCode: 200, body: answer(items: [itemJSON()])),
            HTTPResponse(statusCode: 404, body: Data()),
            HTTPResponse(statusCode: 200, body: Data("{}".utf8)),
        ])
        let client = JarvisHomeBriefingClient(client: try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport, tokenStore: BriefingTokenStore(), accessTokenProvider: BriefingTokenProvider()
        ))
        guard case .briefing(let value) = try await client.read() else { return XCTFail("Expected a briefing") }
        XCTAssertEqual(value.items.count, 1)
        let olderServerResponse = try await client.read()
        XCTAssertEqual(olderServerResponse, .olderServer)
        do {
            _ = try await client.read()
            XCTFail("A malformed answer must not read as a briefing")
        } catch {
            XCTAssertEqual(error as? JarvisClientError, .responseDecodingFailure)
        }
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/home/briefing", "/api/home/briefing", "/api/home/briefing"])
        XCTAssertTrue(sent.allSatisfy { $0.method == .get && $0.url.query == nil && $0.body == nil })
    }
}

private extension Date {
    /// The wire carries milliseconds; the tests compare at that precision.
    func rounded() -> Date { Date(timeIntervalSince1970: (timeIntervalSince1970 * 1000).rounded() / 1000) }
}

private actor BriefingTransport: HTTPTransport {
    private var responses: [HTTPResponse]
    private(set) var sent: [HTTPRequest] = []

    init(_ responses: [HTTPResponse]) { self.responses = responses }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        sent.append(request)
        return responses.removeFirst()
    }
}

private struct BriefingTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct BriefingTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}
