import Foundation

/// Where a request the server did not take ended up, which decides what a notice about it may say. A notice that
/// says "back in the box" is true only for `backInComposer`.
public enum ChatFailedRequestPlacement: Equatable, Sendable {
    /// The text is back in the composer, where the owner can edit it and send it again.
    case backInComposer
    /// The composer holds something newer, which is untouched. The request waits apart, whole, for the owner's Retry.
    case keptApart
}

/// Why a refused text is handed back to its owner instead of being dropped.
public enum ChatDraftKeepReason: Equatable, Sendable {
    /// The stored message is not this text: the draft was sent and the owner then wrote something else.
    case editedAfterSent
    /// The stored message could not be read, so nothing proves this text is the one that was sent.
    case unconfirmed
    /// A newer revision of the shared draft was sent, so this older text has no message of its own.
    case newerSentElsewhere

    public func copyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        switch (self, placement) {
        case (.editedAfterSent, .backInComposer): .draftEditedAfterSent
        case (.editedAfterSent, .keptApart): .draftEditedAfterSentApart
        case (.unconfirmed, .backInComposer): .draftSentUnconfirmed
        case (.unconfirmed, .keptApart): .draftSentUnconfirmedApart
        case (.newerSentElsewhere, .backInComposer): .draftNewerSent
        case (.newerSentElsewhere, .keptApart): .draftNewerSentApart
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

/// What the stored history says about a Steer whose answer never arrived. A steered message has an id but no turn, so
/// the response is the only thing that names it, and once that is lost only the stored message itself can prove the
/// Steer got through. The evidence is exact: Dan's own Chat message in this session, with exactly this trimmed text, that
/// is newer than the reply that was running and was not in the transcript before the Steer was posted. A message with
/// the same words from before, an intentional repeat that was stored earlier or another session never counts. This
/// never sends, queues or retries anything.
public enum ChatSteerEvidencePolicy {
    public enum Outcome: Equatable, Sendable {
        /// The Steer is stored, so only its answer was lost. Nothing is sent again.
        case stored(messageID: String)
        /// The history reaches back past the running reply and holds no such message, so nothing was stored.
        case notStored
        /// The history could not be read, or does not reach far enough to prove either: the text stays with the owner and
        /// is never sent again by itself.
        case unconfirmed
    }

    public static func outcome(
        history: ChatHistoryPage?,
        sessionID: String,
        text: String,
        runningTurnMessageID: String,
        priorMessageIDs: Set<String>
    ) -> Outcome {
        guard let history, !sessionID.isEmpty else { return .unconfirmed }
        // Everything up to the running reply is older than any Steer into it, even when this device never loaded it.
        var prior = priorMessageIDs
        if let floor = UInt64(runningTurnMessageID) {
            prior.formUnion(history.messages.filter { UInt64($0.id).map { $0 <= floor } ?? false }.map(\.id))
        } else {
            prior.insert(runningTurnMessageID)
        }
        switch history.dispatchedSubmissionStatus(
            sessionID: sessionID, submittedText: text, priorMessageIDs: prior
        ) {
        case .confirmedComplete(let id), .acceptedWithoutReply(let id): return .stored(messageID: id)
        case .absent: return .notStored
        case .unknown: return .unconfirmed
        }
    }
}
