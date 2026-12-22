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
    /// The server refused a composite: the draft it was made from was sent first, so the earlier message went out once and
    /// only the passage or passages added to it are still unsent. Nothing was stored for this request and it is never sent
    /// as it stands. With `provenSplit` this device saw that exact composite and its handoff mark, the refusal names a
    /// sent revision at or below the one the mark was made from (one passage, or several that were added one after
    /// another), and this request was that composite word for word with no files, so the earlier message is the sent part
    /// and the passages stay in the shared draft: nothing is kept. Without it nothing proves what this text holds, so it
    /// is kept whole and apart for the owner. Either way it is never settled as sent, and the draft is read again.
    case supersededComposite(provenSplit: Bool)
}

/// What the owner's device knew about the draft revision it sent, taken when that send began.
public struct ChatSentDraftEvidence: Equatable, Sendable {
    public let revision: Int
    public let savedText: String
    /// The draft revision the backend's handoff mark said this revision was made from, when this device read the mark.
    public let passageBaseRevision: Int?

    public init(revision: Int, savedText: String, passageBaseRevision: Int?) {
        self.revision = revision
        self.savedText = savedText
        self.passageBaseRevision = passageBaseRevision
    }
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
        carriesFrame: Bool = false,
        sentDraft: ChatSentDraftEvidence? = nil,
        history: ChatHistoryPage?
    ) -> ChatDraftAlreadySentOutcome {
        if refusal.isSupersededComposite {
            // The reason alone says this revision was not sent and that `sentRevision` holds its earlier part, so the gap
            // between the two never matters: with two passages the mark this device read (the latest passage's) names a
            // revision above the one sent. This device only has to show that it sent exactly this revision, word for
            // word, as one the backend built from passages, and that the sent revision is not above that mark.
            let trimmed = { (text: String) in text.trimmingCharacters(in: .whitespacesAndNewlines) }
            let proven = submittedAttachmentIDs.isEmpty && !carriesFrame
                && refusal.sentRevision < refusal.draftRevision
                && sentDraft?.revision == refusal.draftRevision
                && sentDraft?.passageBaseRevision.map { $0 >= refusal.sentRevision } == true
                && sentDraft.map { trimmed($0.savedText) == trimmed(submittedText) } == true
            return .supersededComposite(provenSplit: proven)
        }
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

/// What the stored history says about a Steer whose answer never arrived. A steered message has an id but no turn, and
/// neither the message nor the history carries the identity of the Steer that was posted, so once the response is lost
/// the history can only show that something was stored, never whose it is. Matching words and timing prove nothing
/// about the device: Dan's other device, or Dan himself repeating a correction on purpose, writes the same words. So a
/// message with exactly this trimmed text, in this session, newer than the reply that was running and not in the
/// transcript before the Steer was posted, is only a possible delivery. It never settles the Steer as delivered and
/// never discards the text. Absence is still exact: a history that reaches back past the reply and holds no such message
/// means nothing was stored. A message with the same words from before, an earlier intentional repeat or another session
/// never counts. This never sends, queues or retries anything.
public enum ChatSteerEvidencePolicy {
    public enum Outcome: Equatable, Sendable {
        /// A message with these words is stored after the reply began. It may be this Steer, whose answer was lost, or the
        /// same words from another device or a deliberate repeat; nothing in the history tells them apart. The text stays
        /// recoverable with the owner, with a notice that says so, and is never sent again by itself.
        case sameWordsFound
        /// The history reaches back past the running reply and holds no such message, so nothing was stored.
        case notStored
        /// The history could not be read, or does not reach far enough to prove either: the text stays with the owner and
        /// is never sent again by itself.
        case unconfirmed

        /// The notice for text that went back to its owner. Nil when the failure itself is the notice.
        public func copyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey? {
            switch (self, placement) {
            case (.notStored, _): nil
            case (.sameWordsFound, .backInComposer): .steerSameWords
            case (.sameWordsFound, .keptApart): .steerSameWordsApart
            case (.unconfirmed, .backInComposer): .steerUnconfirmed
            case (.unconfirmed, .keptApart): .steerUnconfirmedApart
            }
        }
    }

    public static func stoppingCopyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        placement == .backInComposer ? .steerStopping : .steerStoppingApart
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
        case .confirmedComplete, .acceptedWithoutReply: return .sameWordsFound
        case .absent: return .notStored
        case .unknown: return .unconfirmed
        }
    }
}
