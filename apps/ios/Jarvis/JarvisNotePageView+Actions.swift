import Foundation
import JarvisCore
import SwiftUI
import UIKit

/// Saving, leaving, the tools of the keyboard bar, Find in note, Move, Duplicate and Delete for `JarvisNotePageView`.
extension JarvisNotePageView {
    // MARK: Saving

    /// Writes the draft: creates the note once it has a name, then saves it against the version it was read at.
    /// A failed write keeps the text on the page and says so; a conflict opens the comparison. While typing, a new note
    /// without a title waits; when the owner is leaving it is saved under a title from its first line.
    @MainActor
    func save(leaving: Bool = false, explicit: Bool = false) async {
        guard !saving, !deleted, !discarding, isDirty else { return }
        guard let target = pendingWrite(leaving: leaving) else {
            saveState = .needsTitle
            return
        }
        guard JarvisNotesLogic.validNoteText(target.content) else {
            saveState = .failed
            return
        }
        // The server refused exactly this text: it is not sent again until it changes or the owner asks (#2530).
        let textAtSubmit = heldText
        if let held, held.holdsBack(textAtSubmit, ownerRetry: retryingRefused) {
            saveState = .refused
            return
        }
        retryingRefused = false
        // Write-ahead: the text is on disk before the request leaves, so a crash or a lost answer cannot lose it.
        storeDraft(createPath: baseline == nil ? target.path : nil)
        saving = true
        saveState = .saving
        let titleAtSubmit = draftTitle
        let bodyAtSubmit = bodyText
        await write(path: target.path, submitted: target.content, title: titleAtSubmit, body: bodyAtSubmit, explicit: explicit)
        if saveState == .refused { held = textAtSubmit }
        followDraftKey()
        if !storeDraft() { showToast(copy.draftNotKept) }
        saving = false
        if isDirty, case .saved = saveState { autosaveTick += 1 }
    }

    @MainActor
    private func write(path: String, submitted: String, title: String, body: String, explicit: Bool) async {
        let retriedCreate = baseline == nil && unconfirmedCreate == path && createAttempted
        do {
            if let baseline {
                _ = try await client.saveNote(path: baseline.path, content: submitted, sha: baseline.sha)
            } else {
                unconfirmedCreate = path
                createAttempted = true
                _ = try await client.createNote(path: path, content: submitted)
            }
            await rebase(path: path, title: title, body: body)
        } catch {
            await handle(error, path: path, submitted: submitted, explicit: explicit, retriedCreate: retriedCreate)
        }
    }

    /// The write landed. Reading the note again gives the version the next save is checked against.
    @MainActor
    private func rebase(path: String, title: String, body: String) async {
        await JarvisAppCache.invalidateAll(.notes)
        await JarvisAppCache.invalidateAll(.tasks)
        do {
            let fresh = try await client.readNote(path: path)
            if draftTitle == title, bodyText == body {
                parts = JarvisNoteParts(fresh.content)
                if draftTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    draftTitle = parts.displayedTitle(path: path)
                }
            }
            baseline = fresh
            unconfirmedCreate = nil
            heldConflictSha = nil
            held = nil
            saveState = .saved(Date())
        } catch {
            saveState = .failed
            showToast(copy.saveFailed(noteTitle), actionTitle: copy.retry) { autosaveTick += 1 }
        }
    }

    /// `retriedCreate`: an earlier create of this very file may have landed, so an existing file there is this note.
    @MainActor
    private func handle(_ error: Error, path: String, submitted: String, explicit: Bool, retriedCreate: Bool) async {
        let exists = (error as? JarvisNotesClientError) == .destinationExists
        switch JarvisNoteSaveFailure.classify(error) {
        case .conflict where baseline != nil && !exists:
            await presentConflict(error, path: path, submitted: submitted, explicit: explicit)
        case .conflict:
            await adoptExisting(path: path, submitted: submitted, ours: retriedCreate)
        case .other where exists:
            await adoptExisting(path: path, submitted: submitted, ours: retriedCreate)
        case .signInRequired:
            if !retriedCreate { unconfirmedCreate = nil }
            fail((error as? JarvisClientError) == .notOwner ? copy.notOwner : copy.signIn)
        case .notFound:
            if !retriedCreate { unconfirmedCreate = nil }
            fail(copy.noteMissing)
        case .refused:
            // Nothing was written, so a create may pick its name again; the text stays on the page and the phone.
            if !retriedCreate { unconfirmedCreate = nil }
            saveState = .refused
            showToast(copy.saveRefused, actionTitle: copy.saveAgain) { retryRefused() }
        case .outcomeUnknown, .other:
            fail(copy.saveFailed(noteTitle), retry: true)
        }
    }

    /// The owner's Try again, from the toast or the More menu: the refused text is sent once more, now. Refused again,
    /// it is held again.
    func retryRefused() {
        retryingRefused = true
        Task { await save() }
    }

    private func fail(_ message: String, retry: Bool = false) {
        saveState = .failed
        showToast(message, actionTitle: retry ? copy.retry : nil, action: retry ? { autosaveTick += 1 } : nil)
    }

    /// A create that finds the same text already there did land, and so did one this page tried before (its response
    /// was lost); the page then continues on that note and the next save is checked against its version. Anything
    /// else is a different note with this name.
    @MainActor
    private func adoptExisting(path: String, submitted: String, ours: Bool) async {
        guard let existing = try? await client.readNote(path: path) else {
            if !ours { unconfirmedCreate = nil }
            fail(copy[.noteExists])
            return
        }
        if ours || existing.content == submitted {
            await JarvisAppCache.invalidateAll(.notes)
            baseline = existing
            unconfirmedCreate = nil
            saveState = .saved(Date())
        } else if restoredCreate == path, heldConflictSha != existing.sha {
            // A restored draft chose this file before the app was closed: a different note there is the owner's call.
            saveState = .failed
            conflict = existing
        } else {
            unconfirmedCreate = nil
            fail(copy[.noteExists])
        }
    }

    /// A conflict keeps the draft. If the latest version already holds exactly this draft, the save did land. A conflict
    /// the owner already chose to keep editing against is not raised again while the server version is the same; the
    /// text stays unsaved ("Not saved") until the owner saves or leaves.
    @MainActor
    private func presentConflict(_ error: Error, path: String, submitted: String, explicit: Bool) async {
        do {
            let latest: VaultNote
            if case let JarvisNotesClientError.noteConflict(sha?, content?) = error, let url = baseline?.url {
                latest = VaultNote(path: path, content: content, sha: sha, url: url)
            } else {
                latest = try await client.readNote(path: path)
            }
            if latest.content == submitted {
                baseline = latest
                saveState = .saved(Date())
            } else if !explicit, heldConflictSha == latest.sha {
                saveState = .failed
            } else {
                saveState = .failed
                conflict = latest
            }
        } catch {
            fail(copy.saveFailed(noteTitle), retry: true)
        }
    }

    func applyLatest(_ latest: VaultNote) {
        parts = JarvisNoteParts(latest.content)
        blocks = JarvisMarkdownBlock.parse(parts.body)
        selections = [:]
        activeBlock = nil
        draftTitle = parts.displayedTitle(path: latest.path)
        folder = latest.path.split(separator: "/").dropLast().joined(separator: "/")
        baseline = latest
        heldConflictSha = nil
        conflict = nil
        saveState = .saved(Date())
        dropDraft()
    }

    // MARK: Move, duplicate, delete

    /// Saves what is typed, then moves the note into a folder (a full path, subfolders included). Undo moves it back.
    @MainActor
    func move(to target: String) async {
        guard baseline != nil, !busy else { return }
        busy = true
        defer { busy = false }
        if isDirty { await save() }
        guard let current = baseline, !isDirty else { showToast(copy.saveFailed(noteTitle)); return }
        let filename = current.path.split(separator: "/").last.map(String.init) ?? current.path
        let destination = target.isEmpty ? filename : target + "/" + filename
        guard destination != current.path else { return }
        let previous = folder
        do {
            _ = try await client.saveNote(path: current.path, content: current.content, sha: current.sha, destination: destination)
            await JarvisAppCache.invalidateAll(.notes)
            await JarvisSharedNotes.shared.change(.init(.renameNote, from: current.path, to: destination), client: client)
            folder = target
            // The move landed, so the page follows the note even if reading it again fails: the file keeps its content
            // and version, and a later save then writes the new path instead of failing as "note missing".
            baseline = VaultNote(path: destination, content: current.content, sha: current.sha, url: current.url)
            if let fresh = try? await client.readNote(path: destination) { baseline = fresh }
            followDraftKey()
            showToast(copy.movedTo(target.isEmpty ? copy.vaultRoot : target), actionTitle: copy.undo) {
                Task { await move(to: previous) }
            }
        } catch {
            showToast(copy.message(for: error))
        }
    }

    /// Creates "Name 2" next to the note and opens it.
    @MainActor
    func duplicate() async {
        guard baseline != nil, !busy else { return }
        busy = true
        defer { busy = false }
        if isDirty { await save() }
        guard let current = baseline, !isDirty else { showToast(copy.saveFailed(noteTitle)); return }
        let directory = current.path.split(separator: "/").dropLast().joined(separator: "/")
        for number in 2...9 {
            let title = noteTitle + " \(number)"
            guard let path = JarvisNotesLogic.notePath(folder: directory, title: title) else { break }
            var copyParts = parts
            copyParts.body = bodyText
            do {
                _ = try await client.createNote(path: path, content: copyParts.content(editedTitle: title, path: current.path))
                await JarvisAppCache.invalidateAll(.notes)
                onChanged()
                onOpen(path)
                return
            } catch {
                let exists = (error as? JarvisNotesClientError) == .destinationExists
                if exists || JarvisNoteSaveFailure.classify(error) == .conflict { continue }
                showToast(copy.message(for: error))
                return
            }
        }
        showToast(copy[.noteExists])
    }

    /// The owner confirmed. The draft is saved first, so Undo brings back the text as it is on the page; when that
    /// fails the note stays.
    @MainActor
    func deleteNote() async {
        guard let current = baseline, !busy else { return }
        busy = true
        defer { busy = false }
        guard await settle(leaving: false) else {
            showToast(copy.saveFailed(noteTitle))
            return
        }
        do {
            let latest = try await client.readNote(path: current.path)
            try await client.deleteNote(path: latest.path, sha: latest.sha)
            deleted = true
            onDeleted(latest.path, latest.content, isPinned)
            dismiss()
        } catch {
            showToast(copy.message(for: error))
        }
    }

    // MARK: Keyboard tools

    var activeIndex: Int {
        JarvisNoteEditingSupport.activeIndex(in: blocks, activeBlock: activeBlock)
    }

    func editRange(_ index: Int) -> Range<String.Index> {
        JarvisNoteEditingSupport.editRange(in: blocks, index: index, selections: selections)
    }

    func replace(_ range: Range<String.Index>, with value: String, caret: Int? = nil) {
        let blockID = JarvisNoteEditingSupport.replace(
            range, with: value, caret: caret, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    func wrap(_ start: String, _ end: String? = nil) {
        let blockID = JarvisNoteEditingSupport.wrap(
            start, end, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    /// Puts the prefix at the start of the caret's line, or takes it away again when the line already has it.
    func prefixLine(_ prefix: String) {
        let blockID = JarvisNoteEditingSupport.prefixLine(
            prefix, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    private func outdentLine() {
        if let blockID = JarvisNoteEditingSupport.outdentLine(
            blocks: &blocks, activeBlock: activeBlock, selections: &selections
        ) {
            focus = .body(blockID)
        }
    }

    func insertAtCursor(_ value: String) { replace(editRange(activeIndex), with: value) }

    /// An attached file's embed. A picture goes on a line of its own and shows as a picture at once (#2530); a PDF
    /// stays a line of text.
    func insertPicture(_ embed: String) {
        // While a newer version is waiting to be merged the note is not changed, as for removing a picture.
        guard conflict == nil else { return }
        let index = activeIndex
        guard blocks.indices.contains(index) else { return insertAtCursor(embed) }
        let result = JarvisMarkdownBlock.insertingPicture(embed, into: blocks, at: index, replacing: editRange(index))
        guard let picture = result.picture else { return insertAtCursor(embed) }
        blocks = result.blocks
        selections = [:]
        activeBlock = blocks.indices.contains(picture + 1) ? blocks[picture + 1].id : nil
        focus = nil
    }

    func removePicture(_ id: UUID) {
        // While a newer version is waiting to be merged the note is not changed.
        guard conflict == nil else { return }
        blocks = JarvisMarkdownBlock.removingPicture(id, from: blocks)
        selections = [:]
        if let activeBlock, !blocks.contains(where: { $0.id == activeBlock }) { self.activeBlock = nil }
    }

    private func insertTable() {
        JarvisNoteEditingSupport.insertTable(blocks: &blocks, activeBlock: &activeBlock, selections: &selections)
        focus = nil
    }

    func apply(_ tool: JarvisNoteTool) {
        switch tool {
        case .undo: JarvisNoteUndo.manager()?.undo()
        case .redo: JarvisNoteUndo.manager()?.redo()
        case .linkNote: sheet = .linkPicker(embed: false)
        case .embedNote: sheet = .linkPicker(embed: true)
        case .tag: showToast(copy.tagSuggestionsUnavailable)
        case .attach: sheet = .attach
        case .heading: prefixLine("## ")
        case .bold: wrap("**")
        case .italic: wrap("*")
        case .strikethrough: wrap("~~")
        case .highlight: wrap("==")
        case .code: wrap("`")
        case .quote: prefixLine("> ")
        case .comment: wrap("%%")
        case .link: wrap("[", "](https://)")
        case .bulletList: prefixLine("- ")
        case .numberedList: prefixLine("1. ")
        case .task: prefixLine("- [ ] ")
        case .indent: prefixLine("  ")
        case .outdent: outdentLine()
        case .table: insertTable()
        }
    }

    /// The tools that match the line the caret is on, lit in the bar.
    var litTools: Set<JarvisNoteTool> {
        JarvisNoteEditingSupport.litTools(focus: focus, blocks: blocks, activeBlock: activeBlock, selections: selections)
    }

    // MARK: Find in note

    func startFind() {
        find = JarvisNoteFind()
        focus = .find
    }

    func endFind() {
        find = nil
        focus = nil
    }

    var findMatches: [JarvisNoteFindMatch] {
        JarvisNoteEditingSupport.findMatches(query: find?.query, in: blocks)
    }

    var currentMatch: JarvisNoteFindMatch? {
        JarvisNoteEditingSupport.currentMatch(find: find, matches: findMatches)
    }

    func marks(for block: UUID) -> JarvisNoteFindMarks {
        JarvisNoteEditingSupport.marks(for: block, find: find, matches: findMatches)
    }

    func stepFind(_ step: Int) {
        let total = findMatches.count
        guard total > 0, var next = find else { return }
        next.index = ((min(next.index, total - 1) + step) % total + total) % total
        find = next
    }

    // MARK: Properties

    var propertiesInfo: JarvisNotePropertiesInfo {
        JarvisNoteEditingSupport.propertiesInfo(
            baseline: baseline, folder: folder, parts: parts, bodyText: bodyText, graph: activeGraph, copy: copy
        )
    }

    /// "2 Dec 2026, 14:05": when the note was made, in full.
    static func createdText(_ date: Date) -> String {
        JarvisNoteEditingSupport.createdText(date)
    }
}

/// Find-in-note floating bar shown in the open-note footer while searching.
struct JarvisNoteFindBar: View {
    let copy: JarvisNotesCopy
    @Binding var query: String
    let position: Int
    let total: Int
    var focus: FocusState<JarvisNoteEditorField?>.Binding
    let onStep: (Int) -> Void
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        HStack(spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: JarvisNoteGlyph.search)
                    .font(JarvisFont.font(size: 15, weight: .regular)).foregroundStyle(palette.inkMuted)
                    .accessibilityHidden(true)
                TextField(copy.findInNote, text: $query, prompt: Text(copy.findInNote).foregroundColor(palette.inkFaint))
                    .font(JarvisFont.font(size: 15)).foregroundStyle(palette.ink).tint(palette.accent)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused(focus, equals: .find)
                    .onSubmit { onStep(1); focus.wrappedValue = .find }
                    .accessibilityIdentifier("note.find.field")
                if !query.isEmpty {
                    Text(copy.matchCount(position, of: total))
                        .font(JarvisFont.font(size: 12.5)).foregroundStyle(palette.inkMuted).lineLimit(1)
                        .accessibilityIdentifier("note.find.count")
                }
                JarvisNoteFindStepButton(systemImage: "chevron.up", title: "Previous match", total: total) { onStep(-1) }
                JarvisNoteFindStepButton(systemImage: "chevron.down", title: "Next match", total: total) { onStep(1) }
            }
            .padding(.leading, NoteSpace.s4)
            .frame(height: NoteSize.touch)
            .background {
                Capsule().fill(palette.fillField)
                    .overlay { Capsule().strokeBorder(palette.accent, lineWidth: 1.5) }
            }
            Button(action: onClose) {
                Image(systemName: JarvisNoteGlyph.close)
                    .font(JarvisFont.font(size: 14, weight: .semibold)).foregroundStyle(palette.accentInk)
                    .frame(minWidth: JarvisShellMetrics.touch, minHeight: JarvisShellMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.cancel)
            .accessibilityIdentifier("note.find.close")
        }
        .padding(.leading, NoteSpace.s1).padding(.trailing, NoteSpace.s2)
        .frame(height: JarvisShellMetrics.floatingBarHeight + NoteSpace.s2)
        .background { JarvisFloatingBarChrome() }
        .padding(.horizontal, NoteSpace.s3)
        .padding(.bottom, NoteSpace.s2)
    }
}

/// Previous/next match button inside `JarvisNoteFindBar`.
struct JarvisNoteFindStepButton: View {
    let systemImage: String
    let title: String
    let total: Int
    let action: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(JarvisFont.font(size: 13, weight: .semibold))
                .foregroundStyle(total > 1 ? design.palette.inkMuted : design.palette.inkFaint)
                .frame(minWidth: NoteSize.control, minHeight: JarvisShellMetrics.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(total < 2)
        .accessibilityLabel(title)
    }
}

/// Finds the text view that has the keyboard, so Undo and Redo reach its own undo stack.
@MainActor
enum JarvisNoteUndo {
    static func manager() -> UndoManager? {
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                if let view = typing(in: window) { return view.undoManager }
            }
        }
        return nil
    }

    private static func typing(in view: UIView) -> JarvisNoteTextView? {
        if let text = view as? JarvisNoteTextView, text.isFirstResponder { return text }
        for subview in view.subviews {
            if let found = typing(in: subview) { return found }
        }
        return nil
    }
}
