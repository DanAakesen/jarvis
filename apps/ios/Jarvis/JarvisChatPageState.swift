import JarvisCore

/// Chat's state kept for the signed-in session: the conversation, its draft and the reader's place survive leaving the
/// page, so a return draws them at once instead of loading again.
@MainActor
final class JarvisChatPageState {
    /// Where the reader was when Chat was left; nil while following the latest message.
    var readingPlace: ChatReadingPlace?
    /// Whether the transcript was taller than its room, so the header returns in the same shape.
    var transcriptOverflows = false
    /// Where Chat reports the writes it sees.
    var receipts: JarvisWriteReceipts?
    private var retained: (epoch: Int, model: JarvisChatModel)?

    /// The session's conversation, made on first use. A new epoch or an invalidated session never reuses the old one.
    func model(epoch: Int, make: () -> JarvisChatModel) -> JarvisChatModel {
        if let model = existingModel(epoch: epoch) { return model }
        reset()
        let model = make()
        model.receipts = receipts
        retained = (epoch, model)
        return model
    }

    func existingModel(epoch: Int) -> JarvisChatModel? {
        guard let retained, retained.epoch == epoch, !retained.model.isSessionInvalidated else { return nil }
        return retained.model
    }

    func reset() {
        retained = nil
        readingPlace = nil
        transcriptOverflows = false
    }
}
