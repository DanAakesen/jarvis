/// Saved replies the stream delivered without their blocks and native results (`detailOmitted`), which History holds
/// under the same id. Each is read there once the turn is over, unless a History page showed it first.
@MainActor
public final class ChatReplyDetailRecovery {
    private struct Reply: Hashable {
        let sessionID: String
        let messageID: String
    }

    private var waiting: Set<Reply> = []
    private var complete: Set<Reply> = []
    private var reading: Set<Reply> = []
    private var account = 0

    public nonisolated init() {}

    public var isWaiting: Bool { !waiting.isEmpty }

    /// Whether a copy the stream delivered becomes its reply's row. `isShown` says a row for this reply is on screen.
    /// One that already has the reply's detail is kept: it is at least as new as any replay, and is not read again.
    public func admits(_ message: ChatMessage, isShown: Bool) -> Bool {
        let reply = Reply(sessionID: message.sessionId, messageID: message.id)
        if isShown, complete.contains(reply) { return false }
        if message.detailOmitted {
            complete.remove(reply)
            waiting.insert(reply)
        } else {
            complete.insert(reply)
            waiting.remove(reply)
        }
        return true
    }

    /// A History row carries its reply's detail.
    public func showed(sessionID: String, messageID: String) {
        let reply = Reply(sessionID: sessionID, messageID: messageID)
        complete.insert(reply)
        waiting.remove(reply)
    }

    /// Reads each waiting reply that is not being read already. A failed read waits for the next turn or History page;
    /// a reply History no longer holds is let go.
    public func restore(
        read: (_ messageID: String, _ sessionID: String) async throws -> ChatHistoryMessage?,
        show: (ChatHistoryMessage) -> Void
    ) async {
        let account = self.account
        for reply in waiting.sorted(by: { $0.messageID < $1.messageID }) {
            guard waiting.contains(reply), reading.insert(reply).inserted else { continue }
            let stored: ChatHistoryMessage?
            do {
                stored = try await read(reply.messageID, reply.sessionID)
            } catch {
                guard account == self.account else { return }
                reading.remove(reply)
                continue
            }
            guard account == self.account else { return }
            reading.remove(reply)
            guard waiting.remove(reply) != nil, let stored else { continue }
            complete.insert(reply)
            show(stored)
        }
    }

    /// The account left: nothing read for it is shown.
    public func reset() {
        account += 1
        waiting = []
        complete = []
        reading = []
    }
}
