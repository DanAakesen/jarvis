import Foundation
import JarvisCore
import SwiftUI

/// The draft of the open note: the unsaved text kept on this phone until the server has confirmed it. It is written
/// before every send, whenever the page goes away or the app leaves the foreground, and shortly after typing stops, so a
/// failed save, a tab switch, a deep link or iOS ending the app does not lose it.
extension JarvisNotePageView {
    /// Writes the draft while there are unsaved changes, and removes it once the page holds nothing the server lacks.
    /// Returns false only when text that needs keeping could not be written, so the caller keeps the page open.
    /// `createPath` is the file a create is about to use, so a retry and the background resend aim at the same file.
    @discardableResult
    func storeDraft(createPath: String? = nil) -> Bool {
        guard !deleted, !discarding else { return true }
        guard isDirty else {
            dropDraft()
            return true
        }
        guard blockedReason(leaving: true) == nil else {
            draftStored = false
            return false
        }
        let isNew = baseline == nil
        // A refused text is stored as held while it is unchanged, so a restart, a reopened page and the background
        // resend all leave it alone; an edit drops the hold and the draft is sent as usual.
        let body = JarvisNoteDraftBody(
            path: baseline?.path ?? createPath ?? unconfirmedCreate, folder: folder, title: draftTitle,
            content: isNew ? bodyText : draftContent, baseContent: baseline?.content
        ).holding(held, isNew: isNew)
        do {
            let record = try JarvisDraftRecord(
                kind: .note, key: draftKey, baseVersion: baseline?.sha, idempotencyKey: draftIdempotencyKey,
                isNew: isNew, body: body, needsOwner: body.isHeld(isNew: isNew)
            )
            try JarvisDraftStore.shared.write(record)
            draftStored = true
            return true
        } catch {
            draftStored = false
            return false
        }
    }

    /// The page holds nothing the server lacks, or the owner discarded it.
    func dropDraft() {
        JarvisDraftStore.shared.remove(.note, key: draftKey)
        draftStored = false
    }

    /// After a create or a move the note has a file of its own: the draft moves from its temporary or old key to the
    /// note's path, the new file written before the old one is removed.
    func followDraftKey() {
        guard let path = baseline?.path, path != draftKey else { return }
        let old = draftKey
        draftKey = path
        JarvisDraftStore.shared.claim(.note, key: path)
        storeDraft()
        JarvisDraftStore.shared.remove(.note, key: old)
        JarvisDraftStore.shared.release(.note, key: old)
    }

    /// The owner confirmed: the unsaved text goes, and the page shows the note as the server has it. Until it does, no
    /// save or draft write may send or store the discarded text, and a save already under way is waited for.
    func discardChanges() {
        discarding = true
        dropDraft()
        guard let current = baseline else {
            parts = JarvisNoteParts(newTitle: "", body: "")
            blocks = JarvisMarkdownBlock.parse("")
            draftTitle = ""
            unconfirmedCreate = nil
            conflict = nil
            saveState = .idle
            discarding = false
            return
        }
        Task { @MainActor in
            while saving { try? await Task.sleep(for: .milliseconds(100)) }
            let latest = (try? await client.readNote(path: current.path)) ?? conflict ?? current
            applyLatest(latest)
            discarding = false
        }
    }
}
