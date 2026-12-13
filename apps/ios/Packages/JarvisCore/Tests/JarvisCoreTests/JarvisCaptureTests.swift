import Foundation
import XCTest
@testable import JarvisCore

final class JarvisCaptureTests: XCTestCase {
    func testABusyCaptureIsRetriedByHandWithTheSameSubmissionAndThenFiled() async throws {
        let id = try XCTUnwrap(UUID(uuidString: "6F1C2A8E-3B4D-4E5F-8A9B-0C1D2E3F4A5B"))
        let request = try XCTUnwrap(JarvisCaptureRequest(
            text: "  Buy oat milk tomorrow \n", timeZone: try XCTUnwrap(TimeZone(identifier: "Europe/Oslo")), submissionId: id
        ))
        let filed = #"{"submissionId":"6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b","undoId":"u-1","kind":"task","#
            + #""summary":"Added to Personal tasks: Buy oat milk","decidedBy":"model","undoable":true,"#
            + #""undoExpiresAt":"2026-12-13T09:00:00Z"}"#
        let transport = CaptureTransport([
            HTTPResponse(statusCode: 503, body: Data(#"{"error":"busy","code":"capture_unavailable","retryable":true}"#.utf8)),
            HTTPResponse(statusCode: 200, body: Data(filed.utf8)),
        ])
        let client = try JarvisCaptureClient(client: captureClient(transport))

        do {
            _ = try await client.capture(request)
            XCTFail("Expected the busy answer")
        } catch let failure as JarvisCaptureFailure {
            XCTAssertEqual(failure, .unavailable)
            XCTAssertTrue(failure.canRetryCapture)
        }
        let result = try await client.capture(request)

        XCTAssertEqual(result.kind, .task)
        XCTAssertEqual(result.summary, "Added to Personal tasks: Buy oat milk")
        XCTAssertTrue(result.undoable)
        let sent = await transport.sent
        XCTAssertEqual(sent.map(\.url.path), ["/api/capture", "/api/capture"])
        XCTAssertEqual(sent[0].body, sent[1].body)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sent[0].body)) as? [String: String])
        XCTAssertEqual(body, [
            "submissionId": "6f1c2a8e-3b4d-4e5f-8a9b-0c1d2e3f4a5b", "text": "Buy oat milk tomorrow", "timeZone": "Europe/Oslo",
        ])
        XCTAssertNil(JarvisCaptureRequest(text: " \n "))
        XCTAssertNil(JarvisCaptureRequest(text: String(repeating: "a", count: 2_001)))
    }

    func testEachRefusalIsReadHonestlyAndAnOrderOfUnknownOutcomeIsNeverResent() {
        func failure(_ status: Int, _ code: String) -> JarvisCaptureFailure {
            JarvisCaptureFailure(status: status, body: Data(#"{"error":"x","code":"\#(code)","retryable":false}"#.utf8))
        }
        XCTAssertEqual(failure(409, "capture_undone"), .undone)
        XCTAssertEqual(failure(409, "item_changed"), .itemChanged)
        XCTAssertEqual(failure(409, "order_started"), .orderStarted)
        XCTAssertEqual(failure(410, "capture_expired"), .expired)
        XCTAssertEqual(failure(410, "undo_expired"), .expired)
        XCTAssertEqual(failure(404, "not_found"), .notFound)

        let unknown = failure(503, "capture_outcome_unknown")
        XCTAssertEqual(unknown, .outcomeUnknown)
        XCTAssertFalse(unknown.canRetryCapture)
        XCTAssertTrue(unknown.canRetryUndo)
        XCTAssertTrue(unknown.captureMessage.contains("may already have been sent"))
        XCTAssertFalse(failure(409, "capture_undone").canRetryCapture)
        XCTAssertFalse(failure(410, "capture_expired").canRetryCapture)
        XCTAssertEqual(JarvisCaptureFailure(JarvisClientError.networkFailure), .offline)
    }

    private func captureClient(_ transport: CaptureTransport) throws -> JarvisClient {
        try JarvisClient(
            configuration: JarvisClientConfiguration(baseURL: URL(string: "https://api.example.invalid/api")!),
            transport: transport,
            tokenStore: CaptureTokenStore(),
            accessTokenProvider: CaptureTokenProvider()
        )
    }
}

/// Answers each request with the next scripted response and keeps what was sent.
private actor CaptureTransport: HTTPTransport {
    private var responses: [HTTPResponse]
    private(set) var sent: [HTTPRequest] = []

    init(_ responses: [HTTPResponse]) {
        self.responses = responses
    }

    func send(_ request: HTTPRequest) async throws -> HTTPResponse {
        sent.append(request)
        return responses.removeFirst()
    }
}

private struct CaptureTokenStore: TokenStore {
    func read() async throws -> String? { "session.fixture.token" }
    func write(_ token: String) async throws {}
    func delete() async throws {}
}

private struct CaptureTokenProvider: AccessTokenProvider {
    func currentToken(for request: HTTPRequest) async throws -> String { "entra.fixture.token" }
    func requestSignIn() async {}
}
