import Foundation

/// Why a refused text is handed back to its owner instead of being dropped.
public enum ChatDraftKeepReason: Equatable, Sendable {
    /// The stored message is not this text: the draft was sent and the owner then wrote something else.
    case editedAfterSent
    /// The stored message could not be read, so nothing proves this text is the one that was sent.
    case unconfirmed
    /// A newer revision of the shared draft was sent, so this older text has no message of its own.
    case newerSentElsewhere

    public var copyKey: JarvisChatLocalizationKey {
        switch self {
        case .editedAfterSent: .draftEditedAfterSent
        case .unconfirmed: .draftSentUnconfirmed
        case .newerSentElsewhere: .draftNewerSent
        }
    }
}

public enum ChatDraftAlreadySentOutcome: Equatable, Sendable {
    /// The stored message is exactly this text and attachments: the first request got through and only its response
    /// was lost. Nothing more is sent.
    case alreadySent(messageID: String)
    /// Nothing was stored for this request. The text goes back to the owner, who decides whether to send it again.
    case keepForOwner(ChatDraftKeepReason)
}

/// Decides what a `draft_already_sent` refusal means for the text just submitted. The refusal only proves that the
/// revision was sent, not that it was this text: a distinct edit written after a lost response carries the same
/// revision. So the stored message is compared with the submitted text and attachments, and anything that is not
/// provably the same stays with the owner. This never sends, queues or retries, and it is never read as a busy turn.
public enum ChatDraftAlreadySentPolicy {
    public static func outcome(
        for refusal: DraftAlreadySent,
        submittedText: String,
        submittedAttachmentIDs: [String] = [],
        history: ChatHistoryPage?
    ) -> ChatDraftAlreadySentOutcome {
        guard let messageID = refusal.messageId else { return .keepForOwner(.newerSentElsewhere) }
        guard let stored = history?.messages.first(where: {
            $0.id == messageID && $0.role == .dan && $0.channel == .chat &&
                (refusal.sessionId == nil || $0.sessionId == refusal.sessionId)
        }) else { return .keepForOwner(.unconfirmed) }
        let sameText = stored.text.trimmingCharacters(in: .whitespacesAndNewlines)
            == submittedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let sameAttachments = stored.attachments.count == submittedAttachmentIDs.count
            && Set(stored.attachments.map(\.id)) == Set(submittedAttachmentIDs)
        return sameText && sameAttachments ? .alreadySent(messageID: messageID) : .keepForOwner(.editedAfterSent)
    }
}
