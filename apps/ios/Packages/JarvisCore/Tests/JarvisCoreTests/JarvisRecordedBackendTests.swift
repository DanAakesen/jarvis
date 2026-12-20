import Foundation
import XCTest
@testable import JarvisCore

/// Replays what the real `48ed543cb` Proactive routes answered (memory stores, real handlers, Fastify `inject`; see
/// `Resources/proactive-backend-48ed543cb.json`) through the real model and client. The replay refuses any request the capture
/// did not make, or one whose body differs from the captured request, so a blind or unguarded POST fails the test.
final class JarvisRecordedBackendTests: XCTestCase {
    @MainActor
    func testASavedLinkedWriteWhoseReadBackFailedStaysSavedIsNotReplayedAndTheNextVoteLooksTheItemUpAgain() async throws {
        let replay = try RecordedBackend(session: "readBackFailed")
        let (model, proactive) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        model.setOutreachNote("typed on the phone", for: record)

        var prepared = await model.beginFindingThumb(itemID: replay.itemID, up: true, using: proactive)
        guard case .ready(.revision(let first)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        let saved = try await proactive.apply(.useful, to: replay.itemID, linkedVote: .revision(first))
        XCTAssertEqual(saved.feedback, "useful", "the real 200 without `outreachRevision` is a saved thumb")
        model.endFindingThumb(itemID: replay.itemID)
        await model.loadOutreach()
        XCTAssertFalse(model.hasUnconfirmedFindingThumb(itemID: replay.itemID, up: true))
        let retry = await model.retryFindingThumb(itemID: replay.itemID, using: proactive)
        XCTAssertEqual(retry, .notPending)
        let postsAfterSave = await replay.posts
        XCTAssertEqual(postsAfterSave, 1, "never reposted")
        XCTAssertTrue(model.hasOutreachDraft(record.id), "the typed note stays")

        prepared = await model.beginFindingThumb(itemID: replay.itemID, up: false, using: proactive)
        guard case .ready(.revision(let second)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        XCTAssertNotEqual(second, first, "read again from the item, not the revision from before the save")
        _ = try await proactive.apply(.wrong, to: replay.itemID, linkedVote: .revision(second))
        await replay.assertFinished()
    }

    @MainActor
    func testARealConflictWithoutCurrentKeepsTheDraftAndReplaysNothing() async throws {
        let replay = try RecordedBackend(session: "vanished")
        let (model, proactive) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        model.setOutreachNote("typed on the phone", for: record)
        let prepared = await model.beginFindingThumb(itemID: replay.itemID, up: true, using: proactive)
        guard case .ready(.revision(let revision)) = prepared else { return XCTFail("expected a revision, got \(prepared)") }
        do {
            _ = try await proactive.apply(.useful, to: replay.itemID, linkedVote: .revision(revision))
            XCTFail("a vanished link must refuse the write")
        } catch JarvisInsightsError.outreachRatingChanged(let current) {
            XCTAssertNil(current)
            await model.findingThumbRefused(itemID: replay.itemID)
        }
        XCTAssertTrue(model.hasOutreachDraft(record.id))
        await replay.assertFinished()
    }

    @MainActor
    func testAnUnlinkedFindingIsSentWithLiteralNullAndTheExplicitNullAnswerIsSaved() async throws {
        let replay = try RecordedBackend(session: "unlinked")
        let (model, proactive) = try makeModel(replay)
        await model.loadOutreach()
        let prepared = await model.beginFindingThumb(itemID: replay.itemID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        let saved = try await proactive.apply(.useful, to: replay.itemID, linkedVote: .absent)
        XCTAssertEqual(saved.feedback, "useful")
        await replay.assertFinished()
    }

    @MainActor
    func testALinkThatAppearedAfterTheUnlinkedLookupIsRefusedWithTheRealCurrentVote() async throws {
        let replay = try RecordedBackend(session: "linkAppeared")
        let (model, proactive) = try makeModel(replay)
        await model.loadOutreach()
        let prepared = await model.beginFindingThumb(itemID: replay.itemID, up: true, using: proactive)
        XCTAssertEqual(prepared, .ready(.absent))
        do {
            _ = try await proactive.apply(.useful, to: replay.itemID, linkedVote: .absent)
            XCTFail("the link that appeared must refuse the null write")
        } catch JarvisInsightsError.outreachRatingChanged(let current) {
            XCTAssertEqual(current?.rating, "down")
            XCTAssertEqual(current?.ratingNote, "phone note")
            await model.findingThumbRefused(itemID: replay.itemID)
        }
        XCTAssertEqual(model.outreach.value?.first?.rating, "down", "the list shows the other device's vote")
        await replay.assertFinished()
    }

    @MainActor
    func testARealUnavailableLookupSendsNothing() async throws {
        let replay = try RecordedBackend(session: "lookupFailed")
        let (model, proactive) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        model.setOutreachNote("typed on the phone", for: record)
        let prepared = await model.beginFindingThumb(itemID: replay.itemID, up: true, using: proactive)
        XCTAssertEqual(prepared, .unverified)
        XCTAssertTrue(model.hasOutreachDraft(record.id))
        await replay.assertFinished()
    }

    @MainActor
    func testARealGuardedMessageVoteIsSavedWithTheShownRevision() async throws {
        let replay = try RecordedBackend(session: "messageSaved")
        let (model, _) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        XCTAssertNotNil(record.revision)
        let outcome = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(outcome, .saved)
        XCTAssertEqual(model.outreach.value?.first?.rating, "up")
        let posts = await replay.posts
        XCTAssertEqual(posts, 1)
        await replay.assertFinished()
    }

    @MainActor
    func testAMessageVotedOnAnotherDeviceBeforeTheTapSendsNothingAndKeepsTheDraft() async throws {
        let replay = try RecordedBackend(session: "messageMovedBeforeTap")
        let (model, _) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        model.setOutreachNote("typed on the phone", for: record)
        let outcome = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(outcome, .noteChanged)
        XCTAssertEqual(model.outreach.value?.first?.rating, "down", "the list shows the other device's vote")
        XCTAssertTrue(model.hasOutreachDraft(record.id))
        let posts = await replay.posts
        XCTAssertEqual(posts, 0)
        await replay.assertFinished()
    }

    @MainActor
    func testARealMessageConflictShowsTheNewerVoteAndIsNeverReplayed() async throws {
        let replay = try RecordedBackend(session: "messageRaced")
        let (model, _) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        let outcome = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(outcome, .noteChanged)
        XCTAssertEqual(model.outreach.value?.first?.rating, "down")
        let posts = await replay.posts
        XCTAssertEqual(posts, 1, "the refused write is not sent again")
        await replay.assertFinished()
    }

    /// The captured list comes from the real backend at the parent of `47f316036`, which has no revisions.
    @MainActor
    func testARealOlderServerWithNoRevisionIsNeverWrittenAndEveryTapReReadsTheList() async throws {
        let replay = try RecordedBackend(session: "messageOlderServer")
        let (model, _) = try makeModel(replay)
        await model.loadOutreach()
        let record = try XCTUnwrap(model.outreach.value?.first)
        XCTAssertNil(record.revision)
        model.setOutreachNote("typed on the phone", for: record)
        let first = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(first, .unverified)
        XCTAssertTrue(model.hasOutreachDraft(record.id), "kept as Not sent")
        let retry = await model.rateOutreachWithDraft(record, up: true)
        XCTAssertEqual(retry, .unverified, "the explicit retry reads the list again and still has nothing to confirm")
        XCTAssertEqual(model.outreach.value?.first?.rating, "down")
        let posts = await replay.posts
        XCTAssertEqual(posts, 0)
        await replay.assertFinished()
    }

    @MainActor
    private func makeModel(_ transport: RecordedBackend) throws -> (JarvisOwnerControlsModel, JarvisProactiveClient) {
        let client = try JarvisClient(
            configuration: JarvisClientConfiguration(
                baseURL: URL(string: "https://api.example.invalid/api")!,
                retryPolicy: RetryPolicy(maximumRetries: 0, delay: .zero, maximumDelay: .zero)
            ),
            transport: transport,
            tokenStore: RecordedTokenStore(),
            accessTokenProvider: RecordedTokenProvider()
        )
        return (
            JarvisOwnerControlsModel(client: JarvisOwnerControlsClient(client: client)),
            JarvisProactiveClient(client: client)
        )
    }
}

/// Serves the captured answers in order, per method and path, and fails on anything else.
private actor RecordedBackend: HTTPTransport {
    nonisolated let itemID: String
    private var queues: [String: [(request: NSDictionary?, status: Int, body: Data)]] = [:]
    private var unexpected: [String] = []
    private(set) var posts = 0

    init(session: String) throws {
        let url = try XCTUnwrap(Bundle.module.url(
            forResource: "proactive-backend-48ed543cb", withExtension: "json", subdirectory: "Resources"
        ))
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        let one = try XCTUnwrap(all[session] as? [String: Any])
        itemID = try XCTUnwrap(one["itemId"] as? String)
        for step in try XCTUnwrap(one["steps"] as? [[String: Any]]) {
            let key = "\(step["method"] as! String) \(step["path"] as! String)"
            let request = step["request"] as? NSDictionary
            let body = try JSONSerialization.data(withJSONObject: step["body"] as Any)
            queues[key, default: []].append((request, step["status"] as! Int, body))
        }
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        let method = request.method.rawValue.uppercased()
        let key = "\(method) \(request.url.path.replacingOccurrences(of: "/api", with: "", options: .anchored))"
        if method == "POST" { posts += 1 }
        guard var queue = queues[key], !queue.isEmpty else {
            unexpected.append(key)
            return HTTPResponse(statusCode: 599, body: Data())
        }
        let step = queue.removeFirst()
        queues[key] = queue
        let sent = request.body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? NSDictionary }
        if (step.request ?? [:]) != (sent ?? [:]) { unexpected.append("\(key) with body \(sent?.description ?? "none")") }
        return HTTPResponse(statusCode: step.status, headers: ["Content-Type": "application/json"], body: step.body)
    }

    func assertFinished(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertEqual(unexpected, [], "requests the real backend was never asked", file: file, line: line)
        XCTAssertEqual(queues.values.flatMap { $0 }.count, 0, "captured answers the client never asked for", file: file, line: line)
    }
}

private actor RecordedTokenStore: TokenStore {
    func read() async throws -> String? { "token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private actor RecordedTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "token" }
    func requestSignIn() async {}
}
