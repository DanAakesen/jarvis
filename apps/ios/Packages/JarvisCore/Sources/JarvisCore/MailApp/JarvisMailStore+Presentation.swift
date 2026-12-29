import Foundation

/// The sender's layout of one opened message. Kept in memory only: never saved, listed or logged.
public struct JarvisMailPresentation: Equatable, Sendable {
    /// `nil`: the message has no layout of its own, so its text is all there is.
    public let html: String?
    public let hasRemotePictures: Bool
}

/// Reading the layout of the message Dan has open.
extension JarvisMailStore {
    static let presentationLimit = 6
    static let presentationBytes = 16 * 1024 * 1024

    /// Asks once for the layout of an expanded message in the open conversation. The plain text shows until it
    /// arrives, and stays if it cannot.
    @discardableResult
    public func requestPresentation(of message: JarvisMailMessage) -> Task<Void, Never>? {
        let id = message.messageId
        guard !message.isDraft, !isOffline, let adapter, isExpanded(message), presentations[id] == nil,
              !presentationReads.contains(id), !presentationFailures.contains(id) else { return nil }
        presentationReads.insert(id)
        let run = generation
        return Task { [weak self] in
            let result: Result<String?, any Error>
            do {
                result = .success(try await adapter.presentation(messageId: id, threadId: message.threadId))
            } catch {
                result = .failure(error)
            }
            // A late answer for an account or session that has ended is dropped.
            guard let self, run == self.generation, self.adapter?.accountId == adapter.accountId else { return }
            self.presentationReads.remove(id)
            switch result {
            case .success(nil) where message.bodyState != .ready:
                // Jarvis may still be reading the message: ask again when it is next opened.
                self.presentationFailures.insert(id)
            case .success(let html):
                self.keep(html, for: id)
            case .failure(let error):
                self.presentationFailures.insert(id)
                if (error as? JarvisMailError)?.code == .accountChanged { self.handle(error) }
            }
        }
    }

    /// Dan's request for this message's hosted pictures. It lasts while this conversation is open.
    public func loadPictures(of messageId: String) {
        guard allowOnline(), presentations[messageId]?.hasRemotePictures == true,
              conversation?.messages.contains(where: { $0.messageId == messageId }) == true else { return }
        picturesAllowed.insert(messageId)
    }

    private func isExpanded(_ message: JarvisMailMessage) -> Bool {
        guard let conversation, conversation.threadId == message.threadId else { return false }
        return conversation.latest?.messageId == message.messageId || conversation.expanded.contains(message.messageId)
    }

    private func keep(_ html: String?, for messageId: String) {
        var layout = html
        if layout?.allSatisfy(\.isWhitespace) == true || (layout?.utf8.count ?? 0) > Self.presentationBytes {
            layout = nil
        }
        presentations[messageId] = JarvisMailPresentation(
            html: layout, hasRemotePictures: layout.map(JarvisMailDocument.hasRemotePictures) ?? false
        )
        presentationOrder.removeAll { $0 == messageId }
        presentationOrder.append(messageId)
        // Older layouts are let go, never one of the conversation on screen.
        let shown = Set(conversation?.messages.map(\.messageId) ?? [])
        while presentationOrder.count > Self.presentationLimit,
              let oldest = presentationOrder.firstIndex(where: { !shown.contains($0) }) {
            presentations[presentationOrder.remove(at: oldest)] = nil
        }
    }

    /// A message read again may have a layout it lacked before.
    func forgetPresentations(of messageIds: [String]) {
        for id in messageIds {
            presentations[id] = nil
            presentationFailures.remove(id)
        }
        presentationOrder.removeAll { messageIds.contains($0) }
    }
}
