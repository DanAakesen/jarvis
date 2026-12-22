import Foundation
import XCTest
@testable import JarvisCore

@MainActor
final class LiveAttachmentTests: XCTestCase {
    private struct Refused: Error {}

    @MainActor private final class Call {
        var id: UUID? = UUID()
        private(set) var uploads: [String] = []
        private(set) var received: [LiveAttachmentMessage] = []
        private(set) var preparations = 0
        private(set) var opened: [Bool] = []
        /// What the next uploads report; nil fails them.
        var status: ChatAttachmentDescriptor.Status? = .ready
        var whileUploading: (() -> Void)?
        private var waiting: [CheckedContinuation<Void, any Error>] = []

        func upload(_ file: ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor {
            whileUploading?()
            guard let status else { throw Refused() }
            uploads.append(file.fileName)
            return ChatAttachmentDescriptor(
                id: "stored-\(uploads.count)", name: file.fileName, contentType: file.contentType,
                size: file.data.count, status: status
            )
        }

        func take(_ message: LiveAttachmentMessage) async throws {
            received.append(message)
            try await withCheckedThrowingContinuation { waiting.append($0) }
        }

        func send(_ delivery: LiveAttachmentDelivery, done: @escaping @MainActor () -> Void = {}) -> Task<Void, Never>? {
            delivery.send(upload: upload, send: take, activeSessionID: { self.id }, onDone: done)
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

        var releasedAfter = 0
        var polls = 0
        var whilePolling: (() -> Void)?

        func openOnRelease(_ delivery: LiveAttachmentDelivery) -> Task<Void, Never>? {
            delivery.open(activeSessionID: { self.id }) {
                let bound = self.id
                try await LiveAttachmentDelivery.awaitRelease(
                    within: .seconds(1), poll: .milliseconds(250),
                    isWanted: { self.id == bound },
                    isReleased: { self.polls >= self.releasedAfter },
                    sleep: { _ in
                        self.polls += 1
                        self.whilePolling?()
                    })
            } then: { self.opened.append($0) }
        }
    }

    private let photo = Data([0xFF, 0xD8, 0xFF])

    private func held(for call: Call) throws -> LiveAttachmentDelivery {
        let delivery = LiveAttachmentDelivery()
        delivery.hold(try .photo(photo, sessionID: XCTUnwrap(call.id)))
        return delivery
    }

    func testThePickerOpensOnlyOnceCaptureIsReallyReleased() async {
        let call = Call()
        let delivery = LiveAttachmentDelivery()

        call.releasedAfter = 3
        await call.openOnRelease(delivery)?.value
        XCTAssertEqual(call.opened, [true])
        XCTAssertEqual(call.polls, 3)

        call.releasedAfter = .max
        call.polls = 0
        await call.openOnRelease(delivery)?.value
        XCTAssertEqual(call.opened, [true, false])
        XCTAssertEqual(call.polls, 4)

        call.releasedAfter = 3
        call.polls = 0
        call.whilePolling = { call.id = UUID() }
        await call.openOnRelease(delivery)?.value
        XCTAssertEqual(call.polls, 1)

        call.polls = 0
        call.whilePolling = { delivery.endSession() }
        await call.openOnRelease(delivery)?.value
        XCTAssertEqual(call.polls, 1)
        XCTAssertEqual(call.opened, [true, false])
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

        let first = call.send(delivery) { done += 1 }
        XCTAssertNil(call.send(delivery) { done += 1 })
        await call.answer(.failure(Refused()))
        await first?.value

        XCTAssertEqual(delivery.failure, .notConfirmed)
        XCTAssertFalse(delivery.isSending)
        XCTAssertEqual(done, 0)

        delivery.hold(try .photo(photo, sessionID: XCTUnwrap(call.id)))
        XCTAssertEqual(delivery.failure, .notConfirmed)
        let second = call.send(delivery) { done += 1 }
        await call.answer(.success(()))
        await second?.value

        XCTAssertEqual(call.uploads, ["Photo.jpg"])
        XCTAssertEqual(call.received.map(\.clientMessageId), [id, id])
        XCTAssertEqual(call.received.map(\.attachmentId), ["stored-1", "stored-1"])
        XCTAssertEqual(done, 1)
        XCTAssertNil(delivery.draft)
        XCTAssertFalse(delivery.isSending)
    }

    func testOnlyAPhotoTheServerHasReadIsSent() async throws {
        let call = Call()
        let delivery = try held(for: call)

        for (status, failure) in [
            (nil, LiveAttachmentFailure.notUploaded), (.failed, .unreadable), (.uploaded, .notUploaded),
        ] as [(ChatAttachmentDescriptor.Status?, LiveAttachmentFailure)] {
            call.status = status
            await call.send(delivery)?.value
            XCTAssertEqual(delivery.failure, failure)
        }
        XCTAssertTrue(call.received.isEmpty)

        call.status = .ready
        let sent = call.send(delivery)
        await call.answer(.success(()))
        await sent?.value

        XCTAssertEqual(call.received.map(\.attachmentId), ["stored-3"])
        XCTAssertNil(delivery.draft)
    }

    func testABusyCallAndALostUploadKeepTheSameMessage() async throws {
        let call = Call()
        let delivery = try held(for: call)
        let id = delivery.draft?.id

        for (refusal, failure) in [
            (LiveAttachmentBusy() as any Error, LiveAttachmentFailure.busy),
            (LiveAttachmentFilesGone(), .filesGone),
            (LiveAttachmentUnreadable(), .unreadable),
        ] {
            let press = call.send(delivery)
            await call.answer(.failure(refusal))
            await press?.value
            XCTAssertEqual(delivery.failure, failure)
        }
        let last = call.send(delivery)
        await call.answer(.success(()))
        await last?.value

        XCTAssertEqual(call.received.map(\.clientMessageId), [id, id, id, id])
        XCTAssertEqual(call.received.map(\.attachmentId), ["stored-1", "stored-1", "stored-2", "stored-3"])
    }

    func testNothingIsSentOrKeptForAnotherCall() async throws {
        let call = Call()
        var done = 0

        let early = try held(for: call)
        let unsent = call.send(early) { done += 1 }
        call.id = UUID()
        await unsent?.value

        XCTAssertTrue(call.uploads.isEmpty)
        XCTAssertNil(early.draft)

        let midUpload = try held(for: call)
        call.whileUploading = { call.id = UUID() }
        await call.send(midUpload) { done += 1 }?.value
        call.whileUploading = nil

        XCTAssertTrue(call.received.isEmpty)
        XCTAssertNil(midUpload.draft)

        let late = try held(for: call)
        let refused = call.send(late) { done += 1 }
        while call.received.isEmpty { await Task.yield() }
        XCTAssertTrue(late.isWithCall)
        call.id = UUID()
        await call.answer(.failure(Refused()))
        await refused?.value

        XCTAssertNil(late.draft)
        XCTAssertNil(late.failure)
        XCTAssertEqual(done, 3)
    }

    func testDroppingBeforeOrDuringTheUploadSendsNothing() async throws {
        let call = Call()
        let early = try held(for: call)
        let task = call.send(early)
        early.discard()
        await task?.value
        XCTAssertTrue(call.uploads.isEmpty)

        let midUpload = try held(for: call)
        call.whileUploading = { midUpload.discard() }
        await call.send(midUpload)?.value

        XCTAssertEqual(call.uploads, ["Photo.jpg"])
        XCTAssertTrue(call.received.isEmpty)
    }

    func testALateAnswerAfterTheCallEndedChangesNothing() async throws {
        let call = Call()
        let delivery = try held(for: call)
        var done = false

        let task = call.send(delivery) { done = true }
        while call.received.isEmpty { await Task.yield() }
        delivery.endSession()
        await call.answer(.success(()))
        await task?.value

        XCTAssertFalse(done)
        XCTAssertNil(delivery.draft)
        XCTAssertNil(delivery.failure)
    }

    func testOnlyAnAcceptedPhotoCountsAndARepeatKeepsItsIds() async throws {
        for answer in [LiveAttachmentAnswer.accepted, .refused, .filesGone, .unreadable, .busy, .unsure, .declined] {
            do {
                try answer.confirm()
                XCTAssertEqual(answer, .accepted)
            } catch {
                XCTAssertNotEqual(answer, .accepted)
                XCTAssertEqual(error is LiveAttachmentFilesGone, answer == .filesGone)
                XCTAssertEqual(error is LiveAttachmentUnreadable, answer == .unreadable)
                XCTAssertEqual(error is LiveAttachmentBusy, answer == .busy)
                XCTAssertEqual(error is LiveAttachmentDeclined, answer == .declined)
                XCTAssertEqual(error is LiveAttachmentNotConfirmed, answer == .refused || answer == .unsure)
            }
        }

        // An unsure send may be stored already: the draft stays, and the next press repeats it without a new upload.
        let call = Call()
        let delivery = try held(for: call)
        var sent: [LiveAttachmentMessage] = []
        var answers = [LiveAttachmentAnswer.unsure, .accepted]
        var finished = 0
        func press() -> Task<Void, Never>? {
            delivery.send(
                upload: call.upload,
                send: {
                    sent.append($0)
                    try answers.removeFirst().confirm()
                },
                activeSessionID: { call.id }, onDone: { finished += 1 })
        }
        await press()?.value
        XCTAssertEqual(delivery.failure, .notConfirmed)
        XCTAssertEqual(finished, 0)
        await press()?.value
        XCTAssertEqual(sent, [sent[0], sent[0]])
        XCTAssertEqual(call.uploads.count, 1)
        XCTAssertEqual(finished, 1)

        // A message the call declines is final: the same draft is sent no second time.
        answers = [.declined]
        delivery.hold(try .photo(photo, sessionID: XCTUnwrap(call.id)))
        await press()?.value
        XCTAssertEqual(delivery.failure, .declined)
        XCTAssertNil(press())
        XCTAssertEqual(sent.count, 3)
    }

    func testAnUnconfirmedPhotoIsNeverRepeatedOnceANewerOneIsSent() async throws {
        let call = Call()
        let session = try XCTUnwrap(call.id)
        let delivery = try held(for: call)
        var sent: [LiveAttachmentMessage] = []
        var answers = [LiveAttachmentAnswer.unsure, .accepted]
        func press() -> Task<Void, Never>? {
            delivery.send(
                upload: call.upload,
                send: {
                    sent.append($0)
                    try answers.removeFirst().confirm()
                },
                activeSessionID: { call.id }, onDone: {})
        }
        await press()?.value
        XCTAssertEqual(delivery.failure, .notConfirmed)

        delivery.discard() // Retry: back to the camera for another photo.
        delivery.hold(try .photo(photo + Data([1]), sessionID: session))
        await press()?.value
        XCTAssertNil(press())
        XCTAssertEqual(sent.count, 2)
        XCTAssertNotEqual(sent[0].clientMessageId, sent[1].clientMessageId)
        XCTAssertNotEqual(sent[0].attachmentId, sent[1].attachmentId)
    }

    func testOnlyAPhotoWithinChatsImageLimitIsTakenAndARetakeIsANewPhoto() throws {
        let call = Call()
        let session = try XCTUnwrap(call.id)
        func refusal(_ data: Data) -> LiveAttachmentRefusal? {
            do {
                _ = try LiveAttachment.photo(data, sessionID: session)
                return nil
            } catch {
                return error as? LiveAttachmentRefusal
            }
        }

        XCTAssertEqual(try LiveAttachment.photo(photo, sessionID: session).upload.contentType, "image/jpeg")
        XCTAssertEqual(refusal(Data()), .unreadable)
        XCTAssertEqual(refusal(photo + Data(count: ChatAttachmentLimits.maximumImageBytes)), .imageTooLarge)

        let delivery = try held(for: call)
        let first = delivery.draft?.id
        delivery.discard()
        delivery.hold(try .photo(photo, sessionID: session))
        XCTAssertNotEqual(delivery.draft?.id, first)
    }
}
