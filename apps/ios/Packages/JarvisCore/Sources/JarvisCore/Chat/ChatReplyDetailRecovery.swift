/// Saved replies the stream delivered without their blocks and native results (`detailOmitted`), which History holds
/// under the same id. Each is read there once the turn is over, unless a History page showed it first.
@MainActor
public final class ChatReplyDetailRecovery {
    private var waiting: [String: String] = [:]
    private var reading: Set<String> = []
    private var account = 0

    public nonisolated init() {}

    public var isWaiting: Bool { !waiting.isEmpty }

    /// The detail to show for a delivered reply, given what is already shown under its id. A copy without detail never
    /// removes detail already read, and a reply with none yet is left to read.
    public func detail(
        of message: ChatMessage, shownBlocks: [ChatBlock] = [], shownResults: [ChatNativeResult] = []
    ) -> (blocks: [ChatBlock], nativeResults: [ChatNativeResult]) {
        if message.detailOmitted {
            if !shownBlocks.isEmpty { return (shownBlocks, shownResults) }
            waiting[message.id] = message.sessionId
        } else {
            waiting[message.id] = nil
        }
        return (message.blocks, message.nativeResults)
    }

    /// History rows carry their detail, so a reply among them needs no read.
    public func showed(messageIDs: [String]) {
        for id in messageIDs { waiting[id] = nil }
    }

    /// Reads each waiting reply that is not being read already. A failed read waits for the next turn or History page;
    /// a reply History no longer holds is let go.
    public func restore(
        read: (_ messageID: String, _ sessionID: String) async throws -> ChatHistoryMessage?,
        show: (ChatHistoryMessage) -> Void
    ) async {
        let account = self.account
        for (messageID, sessionID) in waiting.sorted(by: { $0.key < $1.key }) {
            guard waiting[messageID] != nil, reading.insert(messageID).inserted else { continue }
            let stored: ChatHistoryMessage?
            do {
                stored = try await read(messageID, sessionID)
            } catch {
                if account == self.account { reading.remove(messageID) }
                continue
            }
            guard account == self.account else { return }
            reading.remove(messageID)
            guard waiting.removeValue(forKey: messageID) != nil, let stored else { continue }
            show(stored)
        }
    }

    /// The account left: nothing read for it is shown.
    public func reset() {
        account += 1
        waiting = [:]
        reading = []
    }
}
