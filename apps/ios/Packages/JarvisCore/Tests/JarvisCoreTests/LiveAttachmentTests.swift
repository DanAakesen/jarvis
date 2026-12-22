import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class LiveAttachmentTests: XCTestCase {
    private struct Refused: Error {}

    @MainActor private final class Call {
        private(set) var received: [LiveAttachment] = []
        private var waiting: CheckedContinuation<Void, any Error>?

        func take(_ attachment: LiveAttachment) async throws {
            received.append(attachment)
            try await withCheckedThrowingContinuation { waiting = $0 }
        }

        func answer(_ result: Result<Void, any Error>) async {
            while waiting == nil { await Task.yield() }
            waiting?.resume(with: result)
            waiting = nil
        }
    }

    private let photo = Data([0xFF, 0xD8, 0xFF])

    func testOnePressSendsOnceAndAFailureKeepsTheSameDraftToSendAgain() async throws {
        let delivery = LiveAttachmentDelivery()
        let call = Call()
        var accepted = 0
        delivery.hold(try .photo(photo))
        let id = delivery.draft?.id

        let first = delivery.send(using: call.take) { accepted += 1 }
        XCTAssertNil(delivery.send(using: call.take) { accepted += 1 })
        await call.answer(.failure(Refused()))
        await first?.value

        XCTAssertTrue(delivery.hasFailed)
        XCTAssertFalse(delivery.isSending)
        XCTAssertEqual(accepted, 0)

        delivery.hold(try .photo(photo))
        XCTAssertTrue(delivery.hasFailed)
        let second = delivery.send(using: call.take) { accepted += 1 }
        await call.answer(.success(()))
        await second?.value

        XCTAssertEqual(call.received.map(\.id), [id, id])
        XCTAssertEqual(accepted, 1)
        XCTAssertNil(delivery.draft)
        XCTAssertFalse(delivery.isSending)
    }

    func testDroppingBeforeTheSendStartsSendsNothing() async throws {
        let delivery = LiveAttachmentDelivery()
        let call = Call()
        delivery.hold(try .photo(photo))

        let task = delivery.send(using: call.take) {}
        delivery.discard()
        await task?.value

        XCTAssertTrue(call.received.isEmpty)
    }

    func testALateAnswerAfterTheCallEndedChangesNothing() async throws {
        let delivery = LiveAttachmentDelivery()
        let call = Call()
        var accepted = false
        delivery.hold(try .photo(photo))

        let task = delivery.send(using: call.take) { accepted = true }
        while call.received.isEmpty { await Task.yield() }
        delivery.discard()
        await call.answer(.success(()))
        await task?.value

        XCTAssertFalse(accepted)
        XCTAssertNil(delivery.draft)
        XCTAssertFalse(delivery.hasFailed)
    }

    func testPickedFilesFollowChatsTypesAndLimits() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        func file(_ name: String, bytes: Int = 4) throws -> URL {
            let url = folder.appendingPathComponent(name)
            try Data(count: bytes).write(to: url)
            return url
        }
        func refusal(_ urls: [URL]) -> LiveAttachmentRefusal? {
            do {
                _ = try LiveAttachment.reading(urls)
                return nil
            } catch {
                return error as? LiveAttachmentRefusal
            }
        }
        let note = try file("note.md")

        let taken = try LiveAttachment.reading([note, try file("shot.PNG")])
        XCTAssertEqual(taken.files.map(\.fileName), ["note.md", "shot.PNG"])
        XCTAssertEqual(taken.files.map(\.contentType), ["text/markdown", "image/png"])
        XCTAssertNil(refusal([try file("sheet.pdf", bytes: ChatAttachmentLimits.maximumImageBytes + 1)]))

        XCTAssertEqual(refusal(Array(repeating: note, count: 6)), .tooMany)
        XCTAssertEqual(refusal([note, try file("run.exe")]), .unsupported)
        XCTAssertEqual(refusal([try file("empty.txt", bytes: 0)]), .unreadable)
        XCTAssertEqual(refusal([folder.appendingPathComponent("gone.txt")]), .unreadable)
        XCTAssertEqual(
            refusal([try file("big.jpg", bytes: ChatAttachmentLimits.maximumImageBytes + 1)]), .imageTooLarge
        )
        XCTAssertEqual(
            refusal([try file("huge.log", bytes: ChatAttachmentLimits.maximumFileBytes + 1)]), .tooLarge
        )
    }
}
