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
    public let source: Source
    /// One to five files, each one `JarvisChatClient.uploadAttachment` accepts.
    public let files: [ChatAttachmentUpload]

    /// A photo from Jarvis' camera, named and typed as Chat sends it.
    public static func photo(_ data: Data) throws -> LiveAttachment {
        let upload = ChatAttachmentUpload(fileName: "Photo.jpg", contentType: "image/jpeg", data: data)
        guard data.count <= ChatAttachmentLimits.maximumImageBytes else { throw LiveAttachmentRefusal.imageTooLarge }
        guard JarvisChatClient.acceptsUpload(upload) else { throw LiveAttachmentRefusal.unreadable }
        return LiveAttachment(id: UUID(), source: .camera, files: [upload])
    }

    /// The files Dan picked. All are taken or none is.
    public static func reading(_ urls: [URL]) throws -> LiveAttachment {
        guard !urls.isEmpty else { throw LiveAttachmentRefusal.unreadable }
        guard urls.count <= ChatAttachmentLimits.maximumCount else { throw LiveAttachmentRefusal.tooMany }
        return LiveAttachment(id: UUID(), source: .files, files: try urls.map(upload(from:)))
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

/// The one attachment waiting to go into the call. It stays until the call accepts it or Dan drops it.
@MainActor @Observable
public final class LiveAttachmentDelivery {
    public private(set) var draft: LiveAttachment?
    public private(set) var isSending = false
    public private(set) var hasFailed = false
    @ObservationIgnored private var attempt = 0
    @ObservationIgnored private var task: Task<Void, Never>?

    public init() {}

    /// Keeps `attachment` to send. The same files as the draft keep its id, so a retry stays one attachment.
    public func hold(_ attachment: LiveAttachment) {
        guard !isSending, draft?.source != attachment.source || draft?.files != attachment.files else { return }
        draft = attachment
        hasFailed = false
    }

    /// Sends the draft once; a call while it is on its way does nothing. `onAccepted` runs only when `send`
    /// returns for a draft that was not dropped meanwhile.
    @discardableResult
    public func send(
        using send: @escaping @MainActor (LiveAttachment) async throws -> Void,
        onAccepted: @escaping @MainActor () -> Void
    ) -> Task<Void, Never>? {
        guard let draft, !isSending else { return nil }
        isSending = true
        hasFailed = false
        attempt += 1
        let current = attempt
        let next = Task { [weak self] in
            do {
                try Task.checkCancellation()
                try await send(draft)
                guard let self, current == self.attempt else { return }
                self.discard()
                onAccepted()
            } catch {
                guard let self, current == self.attempt else { return }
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
