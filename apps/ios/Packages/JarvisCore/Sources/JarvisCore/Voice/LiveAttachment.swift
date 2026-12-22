import Foundation
import Observation

/// Why a photo or a pick of files was not taken for a Live call. The limits and types are Chat's.
public enum LiveAttachmentRefusal: Error, Equatable, Sendable {
    case tooMany, tooLarge, imageTooLarge, unsupported, unreadable

    public var messageKey: JarvisVoiceLocalizationKey {
        switch self {
        case .tooMany: .attachTooMany
        case .tooLarge: .attachTooLarge
        case .imageTooLarge: .attachImageTooLarge
        case .unsupported: .attachUnsupported
        case .unreadable: .attachUnreadable
        }
    }
}

/// One photo or one pick of files that Dan is sending into the running Live call.
public struct LiveAttachment: Identifiable, Sendable, Equatable {
    public enum Source: Sendable, Equatable {
        case camera, files
    }

    /// The same for every retry of this attachment, so a receiver can tell a retry from a new one.
    public let id: UUID
    /// The call it was picked for. It goes into no other.
    public let sessionID: UUID
    public let source: Source
    /// One to five files, each one `JarvisChatClient.uploadAttachment` accepts.
    public let files: [ChatAttachmentUpload]

    /// A photo from Jarvis' camera, named and typed as Chat sends it.
    public static func photo(_ data: Data, sessionID: UUID) throws -> LiveAttachment {
        let upload = ChatAttachmentUpload(fileName: "Photo.jpg", contentType: "image/jpeg", data: data)
        guard data.count <= ChatAttachmentLimits.maximumImageBytes else { throw LiveAttachmentRefusal.imageTooLarge }
        guard JarvisChatClient.acceptsUpload(upload) else { throw LiveAttachmentRefusal.unreadable }
        return LiveAttachment(id: UUID(), sessionID: sessionID, source: .camera, files: [upload])
    }

    /// The files Dan picked. All are taken or none is.
    public static func reading(_ urls: [URL], sessionID: UUID) throws -> LiveAttachment {
        guard !urls.isEmpty else { throw LiveAttachmentRefusal.unreadable }
        guard urls.count <= ChatAttachmentLimits.maximumCount else { throw LiveAttachmentRefusal.tooMany }
        return LiveAttachment(id: UUID(), sessionID: sessionID, source: .files, files: try urls.map(upload(from:)))
    }

    private static func upload(from url: URL) throws -> ChatAttachmentUpload {
#if canImport(Darwin)
        let hasAccess = url.startAccessingSecurityScopedResource()
        defer { if hasAccess { url.stopAccessingSecurityScopedResource() } }
#endif
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else {
            throw LiveAttachmentRefusal.unreadable
        }
        // Sizes and type are checked before the file is loaded.
        guard size <= ChatAttachmentLimits.maximumFileBytes else { throw LiveAttachmentRefusal.tooLarge }
        guard let contentType = JarvisChatClient.uploadContentType(forFileName: url.lastPathComponent) else {
            throw LiveAttachmentRefusal.unsupported
        }
        if contentType.hasPrefix("image/"), size > ChatAttachmentLimits.maximumImageBytes {
            throw LiveAttachmentRefusal.imageTooLarge
        }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
            throw LiveAttachmentRefusal.unreadable
        }
        let upload = ChatAttachmentUpload(fileName: url.lastPathComponent, contentType: contentType, data: data)
        guard JarvisChatClient.acceptsUpload(upload) else { throw LiveAttachmentRefusal.unsupported }
        return upload
    }
}

/// The one attachment going into one call. The picker opens only for the call that asked, once that call has let go
/// of its camera and screen; the draft stays until the call accepts it, Dan drops it or the call is over.
@MainActor @Observable
public final class LiveAttachmentDelivery {
    /// The call the latest request was made in.
    @ObservationIgnored public private(set) var sessionID: UUID?
    public private(set) var draft: LiveAttachment?
    public private(set) var isSending = false
    public private(set) var hasFailed = false
    @ObservationIgnored private var attempt = 0
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var opening: Task<Void, Never>?

    public init() {}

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

    /// Keeps `attachment` to send. The same files for the same call keep the draft's id, so a retry stays one
    /// attachment.
    public func hold(_ attachment: LiveAttachment) {
        guard !isSending, draft?.sessionID != attachment.sessionID || draft?.source != attachment.source
            || draft?.files != attachment.files else { return }
        draft = attachment
        hasFailed = false
    }

    /// Sends the draft once, and only while its call is the running one; a call while it is on its way does nothing.
    /// `onDone` runs when there is nothing left to keep: the call accepted it, or is over.
    @discardableResult
    public func send(
        using send: @escaping @MainActor (LiveAttachment) async throws -> Void,
        activeSessionID: @escaping @MainActor () -> UUID?,
        onDone: @escaping @MainActor () -> Void
    ) -> Task<Void, Never>? {
        guard let draft, !isSending else { return nil }
        isSending = true
        hasFailed = false
        attempt += 1
        let current = attempt
        let next = Task { [weak self] in
            var isAccepted = false
            if !Task.isCancelled, activeSessionID() == draft.sessionID {
                do {
                    try await send(draft)
                    isAccepted = true
                } catch {}
            }
            guard let self, current == self.attempt else { return }
            if isAccepted || activeSessionID() != draft.sessionID {
                self.discard()
                onDone()
            } else {
                self.isSending = false
                self.hasFailed = true
            }
        }
        task = next
        return next
    }

    /// Drops the draft and cancels a send on its way, whose late result then changes nothing.
    public func discard() {
        attempt += 1
        task?.cancel()
        task = nil
        draft = nil
        isSending = false
        hasFailed = false
    }
}
