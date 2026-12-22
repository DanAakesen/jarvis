import Foundation
import Observation

/// Why a photo was not taken for a Live call. The limit and type are Chat's.
public enum LiveAttachmentRefusal: Error, Equatable, Sendable {
    case imageTooLarge, unreadable

    public var messageKey: JarvisVoiceLocalizationKey {
        switch self {
        case .imageTooLarge: .attachImageTooLarge
        case .unreadable: .attachUnreadable
        }
    }
}

/// The one still photo Dan is sending into the running Live call.
public struct LiveAttachment: Sendable, Equatable {
    /// The same for every retry of this photo, so a receiver can tell a retry from a new one.
    public let id: UUID
    /// The call it was taken in. It goes into no other.
    public let sessionID: UUID
    public let upload: ChatAttachmentUpload

    /// A photo from Jarvis' camera, named and typed as Chat sends it.
    public static func photo(_ data: Data, sessionID: UUID) throws -> LiveAttachment {
        let upload = ChatAttachmentUpload(fileName: "Photo.jpg", contentType: "image/jpeg", data: data)
        guard data.count <= ChatAttachmentLimits.maximumImageBytes else { throw LiveAttachmentRefusal.imageTooLarge }
        guard JarvisChatClient.acceptsUpload(upload) else { throw LiveAttachmentRefusal.unreadable }
        return LiveAttachment(id: UUID(), sessionID: sessionID, upload: upload)
    }
}

/// The uploaded photo, for the call to keep as one message. A retry carries the same ids.
public struct LiveAttachmentMessage: Sendable, Equatable {
    public let clientMessageId: UUID
    public let sessionID: UUID
    public let attachmentId: String
}

/// `send` throws this when the call no longer has the uploaded photo (`attachment_unavailable`).
public struct LiveAttachmentFilesGone: Error, Sendable {
    public init() {}
}

/// `send` throws this when the call cannot read the uploaded photo (`unreadable`, `not_a_photo`). Nothing was stored.
public struct LiveAttachmentUnreadable: Error, Sendable {
    public init() {}
}

/// `send` throws this when the call is still busy with earlier photos (`busy`). Nothing was stored.
public struct LiveAttachmentBusy: Error, Sendable {
    public init() {}
}

/// The camera or the screen was not let go in time, or the call is no longer waiting for it.
public struct LiveAttachmentNotReleased: Error, Sendable {
    public init() {}
}

/// Why the photo is still here after a press.
public enum LiveAttachmentFailure: Equatable, Sendable {
    /// The photo did not upload, or the server has not finished reading it. Nothing was sent.
    case notUploaded
    /// The server cannot read the photo. Nothing was sent; the next press uploads it again.
    case unreadable
    /// The uploaded photo is gone. The next press uploads it again.
    case filesGone
    /// The call is busy with earlier photos. The next press repeats the same message.
    case busy
    /// The call refused it or did not answer. The next press repeats the same message.
    case notConfirmed
    /// This photo will not be sent again; Dan has to take a new one.
    case declined
}

/// The one photo going into one call. The camera opens only for the call that asked, once that call has let go of
/// its camera and screen; the photo stays until the call accepts it, Dan drops it or the call is over.
@MainActor @Observable
public final class LiveAttachmentDelivery {
    /// The call the latest request was made in.
    @ObservationIgnored public private(set) var sessionID: UUID?
    public private(set) var draft: LiveAttachment?
    /// From the press until its answer: uploading, then with the call.
    public private(set) var isSending = false
    /// The message was handed to the call and can no longer be taken back.
    public private(set) var isWithCall = false
    public private(set) var failure: LiveAttachmentFailure?
    /// The server's id of the draft, once it can be read there.
    @ObservationIgnored private var storedID: String?
    @ObservationIgnored private var attempt = 0
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var opening: Task<Void, Never>?

    public init() {}

    /// For `prepare`, after capture was told to stop: returns once `isReleased` says it has. Throws when that takes
    /// longer than `limit`, or as soon as `isWanted` is false, so nothing opens over a feed that is still capturing.
    public static func awaitRelease(
        within limit: Duration,
        poll: Duration = .milliseconds(50),
        isWanted: @MainActor () -> Bool,
        isReleased: @MainActor () -> Bool,
        sleep: @MainActor (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) async throws {
        var waited = Duration.zero
        while true {
            try Task.checkCancellation()
            guard isWanted() else { throw LiveAttachmentNotReleased() }
            if isReleased() { return }
            guard waited < limit else { throw LiveAttachmentNotReleased() }
            try await sleep(poll)
            waited += poll
        }
    }

    /// Binds to the running call and awaits `prepare`, replacing a request still waiting. `then` gets false when
    /// `prepare` threw, and is not called at all without a call or when the call changed meanwhile.
    @discardableResult
    public func open(
        activeSessionID: @escaping @MainActor () -> UUID?,
        prepare: @escaping @MainActor () async throws -> Void,
        then: @escaping @MainActor (Bool) -> Void
    ) -> Task<Void, Never>? {
        opening?.cancel()
        sessionID = activeSessionID()
        guard let bound = sessionID else { return nil }
        let next = Task {
            guard !Task.isCancelled, activeSessionID() == bound else { return }
            var isReady = true
            do { try await prepare() } catch { isReady = false }
            guard !Task.isCancelled, activeSessionID() == bound else { return }
            then(isReady)
        }
        opening = next
        return next
    }

    /// The call is over: nothing opens any more and the draft is dropped.
    public func endSession() {
        opening?.cancel()
        opening = nil
        sessionID = nil
        discard()
    }

    /// Keeps `attachment` to send. The same photo for the same call keeps the draft's id, so a retry stays one
    /// message.
    public func hold(_ attachment: LiveAttachment) {
        guard !isSending, draft?.sessionID != attachment.sessionID || draft?.upload != attachment.upload
        else { return }
        draft = attachment
        storedID = nil
        failure = nil
    }

    /// Uploads the photo unless the server already has it and then sends it as one message, once, and only while its
    /// call is the running one; a press while it is on its way does nothing. `onDone` runs when there is nothing left
    /// to keep: the call accepted it, or is over.
    @discardableResult
    public func send(
        upload: @escaping @MainActor (ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor,
        send: @escaping @MainActor (LiveAttachmentMessage) async throws -> Void,
        activeSessionID: @escaping @MainActor () -> UUID?,
        onDone: @escaping @MainActor () -> Void
    ) -> Task<Void, Never>? {
        guard let draft, !isSending, failure != .declined else { return nil }
        isSending = true
        failure = nil
        attempt += 1
        let current = attempt
        let next = Task { [weak self] in
            guard let self else { return }
            let kept = await self.deliver(
                draft, attempt: current, upload: upload, send: send, activeSessionID: activeSessionID
            )
            guard current == self.attempt else { return }
            if kept == nil || activeSessionID() != draft.sessionID {
                self.discard()
                onDone()
            } else {
                self.isSending = false
                self.isWithCall = false
                self.failure = kept
            }
        }
        task = next
        return next
    }

    /// Nil when the call accepted the message. A result for a dropped draft or an ended call is ignored by the caller.
    private func deliver(
        _ draft: LiveAttachment,
        attempt current: Int,
        upload: @MainActor (ChatAttachmentUpload) async throws -> ChatAttachmentDescriptor,
        send: @MainActor (LiveAttachmentMessage) async throws -> Void,
        activeSessionID: @MainActor () -> UUID?
    ) async -> LiveAttachmentFailure? {
        guard current == attempt, activeSessionID() == draft.sessionID else { return .notConfirmed }
        if storedID == nil {
            guard let copy = try? await upload(draft.upload) else { return .notUploaded }
            guard current == attempt, activeSessionID() == draft.sessionID else { return .notConfirmed }
            // Only a photo the server has read may go to the call.
            guard copy.status == .ready else { return copy.status == .failed ? .unreadable : .notUploaded }
            storedID = copy.id
        }
        guard let attachmentId = storedID else { return .notUploaded }
        isWithCall = true
        do {
            try await send(LiveAttachmentMessage(
                clientMessageId: draft.id, sessionID: draft.sessionID, attachmentId: attachmentId
            ))
            return nil
        } catch is LiveAttachmentFilesGone {
            if current == attempt { storedID = nil }
            return .filesGone
        } catch is LiveAttachmentUnreadable {
            if current == attempt { storedID = nil }
            return .unreadable
        } catch is LiveAttachmentBusy {
            return .busy
        } catch is LiveAttachmentDeclined {
            return .declined
        } catch {
            return .notConfirmed
        }
    }

    /// Drops the draft and cancels a send on its way, whose late result then changes nothing. Nothing on the server is
    /// deleted.
    public func discard() {
        attempt += 1
        task?.cancel()
        task = nil
        draft = nil
        storedID = nil
        isSending = false
        isWithCall = false
        failure = nil
    }
}
