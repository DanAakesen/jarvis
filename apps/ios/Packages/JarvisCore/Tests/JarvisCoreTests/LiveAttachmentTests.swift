import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class LiveAttachmentTests: XCTestCase {
    private struct Refused: Error {}

    @MainActor private final class Call {
        var id: UUID? = UUID()
        private(set) var received: [LiveAttachment] = []
        private(set) var preparations = 0
        private(set) var opened: [Bool] = []
        private var waiting: [CheckedContinuation<Void, any Error>] = []

        func take(_ attachment: LiveAttachment) async throws {
            received.append(attachment)
            try await withCheckedThrowingContinuation { waiting.append($0) }
        }

        func open(_ delivery: LiveAttachmentDelivery) -> Task<Void, Never>? {
            delivery.open(activeSessionID: { self.id }) {
                self.preparations += 1
                try await withCheckedThrowingContinuation { self.waiting.append($0) }
            } then: { self.opened.append($0) }
        }

        /// Answers the oldest wait.
        func answer(_ result: Result<Void, any Error>) async {
            while waiting.isEmpty { await Task.yield() }
            waiting.removeFirst().resume(with: result)
        }

        func waitFor(preparations count: Int) async {
            while preparations < count { await Task.yield() }
        }
    }

    private let photo = Data([0xFF, 0xD8, 0xFF])

    private func held(for call: Call) throws -> LiveAttachmentDelivery {
        let delivery = LiveAttachmentDelivery()
        delivery.hold(try .photo(photo, sessionID: XCTUnwrap(call.id)))
        return delivery
    }

    func testNothingOpensBeforeSharingHasStoppedAndAFailureIsReported() async {
        let delivery = LiveAttachmentDelivery()
        let call = Call()

        let first = call.open(delivery)
        await call.waitFor(preparations: 1)
        XCTAssertEqual(call.opened, [])
        await call.answer(.success(()))
        await first?.value

        let second = call.open(delivery)
        await call.answer(.failure(Refused()))
        await second?.value

        XCTAssertEqual(call.opened, [true, false])
    }

    func testAWaitingRequestOpensNothingOnceItIsStale() async {
        let delivery = LiveAttachmentDelivery()
        let call = Call()

        let restarted = call.open(delivery)
        await call.waitFor(preparations: 1)
        call.id = UUID()
        await call.answer(.success(()))
        await restarted?.value

        let ended = call.open(delivery)
        await call.waitFor(preparations: 2)
        delivery.endSession()
        await call.answer(.success(()))
        await ended?.value

        let replaced = call.open(delivery)
        await call.waitFor(preparations: 3)
        let newer = call.open(delivery)
        await call.answer(.success(()))
        await call.answer(.failure(Refused()))
        await replaced?.value
        await newer?.value

        XCTAssertEqual(call.opened, [false])

        call.id = nil
        XCTAssertNil(call.open(delivery))
        XCTAssertEqual(call.preparations, 4)
    }

    func testOnePressSendsOnceAndAFailureKeepsTheSameDraftToSendAgain() async throws {
        let call = Call()
        let delivery = try held(for: call)
        var done = 0
        let id = delivery.draft?.id

        let first = delivery.send(using: call.take, activeSessionID: { call.id }) { done += 1 }
        XCTAssertNil(delivery.send(using: call.take, activeSessionID: { call.id }) { done += 1 })
        await call.answer(.failure(Refused()))
        await first?.value

        XCTAssertTrue(delivery.hasFailed)
        XCTAssertFalse(delivery.isSending)
        XCTAssertEqual(done, 0)

        delivery.hold(try .photo(photo, sessionID: XCTUnwrap(call.id)))
        XCTAssertTrue(delivery.hasFailed)
        let second = delivery.send(using: call.take, activeSessionID: { call.id }) { done += 1 }
        await call.answer(.success(()))
        await second?.value

        XCTAssertEqual(call.received.map(\.id), [id, id])
        XCTAssertEqual(done, 1)
        XCTAssertNil(delivery.draft)
        XCTAssertFalse(delivery.isSending)
    }

    func testNothingIsSentOrKeptForAnotherCall() async throws {
        let call = Call()
        var done = 0

        let early = try held(for: call)
        let unsent = early.send(using: call.take, activeSessionID: { call.id }) { done += 1 }
        call.id = UUID()
        await unsent?.value

        XCTAssertTrue(call.received.isEmpty)
        XCTAssertNil(early.draft)

        let late = try held(for: call)
        let refused = late.send(using: call.take, activeSessionID: { call.id }) { done += 1 }
        while call.received.isEmpty { await Task.yield() }
        call.id = UUID()
        await call.answer(.failure(Refused()))
        await refused?.value

        XCTAssertNil(late.draft)
        XCTAssertFalse(late.hasFailed)
        XCTAssertEqual(done, 2)
    }

    func testDroppingBeforeTheSendStartsSendsNothing() async throws {
        let call = Call()
        let delivery = try held(for: call)

        let task = delivery.send(using: call.take, activeSessionID: { call.id }) {}
        delivery.discard()
        await task?.value

        XCTAssertTrue(call.received.isEmpty)
    }

    func testALateAnswerAfterTheCallEndedChangesNothing() async throws {
        let call = Call()
        let delivery = try held(for: call)
        var done = false

        let task = delivery.send(using: call.take, activeSessionID: { call.id }) { done = true }
        while call.received.isEmpty { await Task.yield() }
        delivery.endSession()
        await call.answer(.success(()))
        await task?.value

        XCTAssertFalse(done)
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
        let session = UUID()
        func refusal(_ urls: [URL]) -> LiveAttachmentRefusal? {
            do {
                _ = try LiveAttachment.reading(urls, sessionID: session)
                return nil
            } catch {
                return error as? LiveAttachmentRefusal
            }
        }
        let note = try file("note.md")

        let taken = try LiveAttachment.reading([note, try file("shot.PNG")], sessionID: session)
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
