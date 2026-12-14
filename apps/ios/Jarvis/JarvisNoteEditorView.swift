import Foundation
import JarvisCore
import SwiftUI

private enum JarvisNoteEditorFailure: Equatable {
    case failed, unconfirmed, exists, missing, notSignedIn(String)
    /// The server refused the text itself. Nothing was written; the owner changes it or tries again.
    case refused
}

/// Entry point for modal note editing (Home pinned notes, linked notes) and folder-staged note creation.
/// Existing notes share the Notes page's header, document scroll and single-row bottom chrome while preserving
/// explicit Save and dirty Keep editing / Discard protection.
struct JarvisNoteEditorSheet: View {
    enum Mode: Equatable {
        case create(folder: String, staged: [String])
        case edit(VaultNote)
    }

    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let mode: Mode
    let graph: KnowledgeGraph?
    let onSaved: (VaultNote) -> Void
    let onDeleted: ((String) -> Void)?
    let onRelatedChanged: (() -> Void)?

    init(
        client: JarvisNotesClient, copy: JarvisNotesCopy, mode: Mode,
        graph: KnowledgeGraph? = nil,
        onSaved: @escaping (VaultNote) -> Void,
        onDeleted: ((String) -> Void)? = nil,
        onRelatedChanged: (() -> Void)? = nil
    ) {
        self.client = client
        self.copy = copy
        self.mode = mode
        self.graph = graph
        self.onSaved = onSaved
        self.onDeleted = onDeleted
        self.onRelatedChanged = onRelatedChanged
    }

    var body: some View {
        switch mode {
        case let .create(folder, staged):
            JarvisNoteCreateSheet(
                client: client, copy: copy, initialFolder: folder, initialStaged: staged,
                graph: graph, onSaved: onSaved
            )
        case let .edit(note):
            JarvisNoteEditSheet(
                client: client, copy: copy, initial: note, graph: graph,
                onSaved: onSaved, onDeleted: onDeleted, onRelatedChanged: onRelatedChanged
            )
        }
    }
}

/// Inline recovery banner rendered directly above the open-note bottom bar inside its safe-area inset so note text
/// scrolls clear of the notice and never collides with controls.
struct JarvisNoteEditBanner: View {
    let copy: JarvisNotesCopy
    let message: String
    let showsRetry: Bool
    let onContinue: () -> Void
    let onRetry: () -> Void

    var body: some View {
        JarvisInlineBanner(message: message, identifier: "editor.failure") {
            JarvisLabelledButton(title: copy[.continueEditing], isCompact: true, action: onContinue)
            if showsRetry {
                JarvisLabelledButton(
                    title: copy.retry, identifier: "editor.retry", isEmphasised: true, isCompact: true,
                    action: onRetry
                )
            }
        }
        .padding(.horizontal, NoteSpace.s3)
    }
}

/// Unified modal editor for an existing saved note (opened from Home pinned notes or a linked note).
/// Matches `JarvisNotePageView`'s header, title/body scroller, keyboard bar and single-row Back + formatting + Pin/More
/// footer while preserving explicit Save, staged folder moves and dirty Keep editing / Discard confirmation.
struct JarvisNoteEditSheet: View {
    enum EditSheet: Identifiable {
        case tools, move, properties, links, attach
        case linkPicker(embed: Bool)
        case tag(String)

        var id: String {
            switch self {
            case .tools: "tools"
            case .move: "move"
            case .properties: "properties"
            case .links: "links"
            case .attach: "attach"
            case let .linkPicker(embed): embed ? "embed" : "link"
            case let .tag(name): "tag-" + name
            }
        }
    }

    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let onSaved: (VaultNote) -> Void
    let onDeleted: ((String) -> Void)?
    let onRelatedChanged: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @StateObject private var keyboard = JarvisKeyboardObserver()
    @FocusState private var focus: JarvisNoteEditorField?
    @State private var parts: JarvisNoteParts
    @State private var draftTitle: String
    @State private var folder: String
    @State private var baseline: VaultNote
    @State private var blocks: [JarvisMarkdownBlock]
    @State private var activeBlock: UUID?
    @State private var selections: [UUID: NSRange] = [:]
    @State private var graph: KnowledgeGraph?
    @State private var folders: [JarvisNoteFolderTarget]
    @State private var tools = JarvisNoteToolStore.load()
    @State private var sheet: EditSheet?
    @State private var find: JarvisNoteFind?
    @State private var linkedNote: VaultNote?
    @State private var toast: JarvisNotesToast?
    @State private var saving = false
    @State private var deleting = false
    @State private var busy = false
    @State private var failure: JarvisNoteEditorFailure?
    @State private var conflict: VaultNote?
    @State private var discardPresented = false
    @State private var confirmingMoreDiscard = false
    @State private var confirmingDelete = false

    init(
        client: JarvisNotesClient, copy: JarvisNotesCopy, initial: VaultNote,
        graph: KnowledgeGraph? = nil,
        onSaved: @escaping (VaultNote) -> Void,
        onDeleted: ((String) -> Void)? = nil,
        onRelatedChanged: (() -> Void)? = nil
    ) {
        self.client = client
        self.copy = copy
        self.onSaved = onSaved
        self.onDeleted = onDeleted
        self.onRelatedChanged = onRelatedChanged
        let parts = JarvisNoteParts(initial.content)
        let startFolder = initial.path.split(separator: "/").dropLast().joined(separator: "/")
        _parts = State(initialValue: parts)
        _blocks = State(initialValue: JarvisMarkdownBlock.parse(parts.body))
        _draftTitle = State(initialValue: parts.displayedTitle(path: initial.path))
        _folder = State(initialValue: startFolder)
        _baseline = State(initialValue: initial)
        _graph = State(initialValue: graph)
        let seedDirs = startFolder.isEmpty ? [] : [startFolder]
        _folders = State(initialValue: JarvisNotesGrouping.moveTargets(notes: [], directories: seedDirs))
    }

    private var bodyText: String { JarvisMarkdownBlock.document(blocks) }

    private var trimmedTitle: String { draftTitle.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var noteTitle: String { trimmedTitle.isEmpty ? copy.untitled : trimmedTitle }

    private var isPinned: Bool {
        JarvisSharedNotes.shared.current.pinnedNotePaths.contains(baseline.path)
    }

    private var draftContent: String {
        var next = parts
        next.body = bodyText
        return next.content(editedTitle: draftTitle, path: baseline.path)
    }

    private var notePath: String {
        let filename = baseline.path.split(separator: "/").last.map(String.init) ?? baseline.path
        return folder.isEmpty ? filename : folder + "/" + filename
    }

    private var isDirty: Bool {
        JarvisNoteSavePolicy.isOwnerEdit(draft: draftContent, baseline: baseline.content) || notePath != baseline.path
    }

    private var blockReason: JarvisNoteSavePolicy.EditBlockReason? {
        JarvisNoteSavePolicy.editBlockReason(draftTitle: draftTitle, draftContent: draftContent)
    }

    private var blockedReason: String? {
        switch blockReason {
        case .missingTitle: copy[.saveNeedsTitle]
        case .invalidContent: copy[.saveInvalidText]
        case nil: nil
        }
    }

    private var locationText: String {
        notePath.replacingOccurrences(of: "/", with: " / ")
    }

    private var headerFreshness: (state: JarvisFreshnessState, text: String) {
        switch JarvisNoteSavePolicy.editStatus(
            saving: saving,
            failureRefused: failure == .refused,
            hasFailure: failure != nil,
            blockReason: blockReason,
            isDirty: isDirty
        ) {
        case .saving: return (.partial, copy.saving)
        case .refused: return (.failed, copy.refusedState)
        case .failed: return (.failed, copy[.notSaved])
        case .needsTitle: return (.stale, copy[.addTitle])
        case .invalidContent: return (.failed, copy[.notSaved])
        case .unsaved: return (.stale, copy.unsaved)
        case .saved: return (.live, copy.saved)
        }
    }

    private var titleBinding: Binding<String> {
        Binding(
            get: { draftTitle },
            set: { value in
                if value.contains(where: \.isNewline) { focusBody() }
                draftTitle = value.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: " ")
                failure = nil
            }
        )
    }

    private func focusBody() {
        if let id = activeBlock ?? blocks.first(where: \.isText)?.id { focus = .body(id) }
    }

    var body: some View {
        JarvisPageChromeScaffold(
            hidesNavigationBar: true,
            header: { headerInfo },
            content: { document },
            footer: { footer }
        )
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden()
        .onChange(of: focus) { _, next in
            if case let .body(id) = next { activeBlock = id }
        }
        .onChange(of: draftContent) { _, _ in
            if failure != nil { failure = nil }
        }
        .disabled(saving || deleting)
        .interactiveDismissDisabled(isDirty || saving || deleting)
        .jarvisBottomChoice { anchor in
            anchor.confirmationDialog(copy.discardTitle, isPresented: $discardPresented, titleVisibility: .visible) {
                Button(copy.discard, role: .destructive) { dismiss() }
                Button(copy[.keepEditing]) {}
            }
        }
        .sheet(item: $sheet) { presented in sheetContent(presented).jarvisTypeBoundary() }
        .sheet(item: $linkedNote) { next in
            NavigationStack {
                JarvisNoteEditorSheet(
                    client: client, copy: copy, mode: .edit(next), graph: graph,
                    onSaved: { refreshed in
                        if next.path == baseline.path, !isDirty {
                            applyLatest(refreshed)
                        }
                        Task { await refreshRelatedState() }
                    },
                    onDeleted: { deletedPath in
                        if deletedPath == baseline.path {
                            onDeleted?(deletedPath)
                            dismiss()
                        } else {
                            Task { await refreshRelatedState() }
                        }
                    },
                    onRelatedChanged: {
                        Task { await refreshRelatedState() }
                    }
                )
            }
        }
        .sheet(item: $conflict) { latest in
            JarvisNoteConflictSheet(
                copy: copy, draft: draftContent, latest: latest,
                onKeepEditing: { conflict = nil },
                onUseLatest: { applyLatest(latest) },
                onSaveOverLatest: {
                    baseline = latest
                    conflict = nil
                    Task { await save() }
                }
            )
        }
        .task {
            await JarvisSharedNotes.shared.change(.visit(baseline.path), client: client)
        }
        .task {
            if graph == nil { graph = try? await client.graph() }
            await loadMoveTargets()
#if targetEnvironment(simulator)
            // CI captures only: type a change and save, to show the conflict or failed-save recovery states.
            if ProcessInfo.processInfo.arguments.contains("--screenshot-notes-edit-save") {
                try? await Task.sleep(for: .seconds(1))
                insertAtCursor("\nEdited in the fixture.\n")
                try? await Task.sleep(for: .seconds(1))
                await save()
            }
#endif
        }
    }

    private var headerInfo: some View {
        let state = headerFreshness
        return JarvisNotePageHeader(location: locationText, freshnessState: state.state, freshnessText: state.text)
    }

    private var document: some View {
        JarvisNoteDocumentScroll(
            client: client, copy: copy, notePath: baseline.path,
            title: titleBinding, blocks: $blocks, selections: $selections,
            focus: $focus, find: find, currentMatchBlock: currentMatch?.block,
            allowsCheckboxTap: conflict == nil,
            marksForBlock: { marks(for: $0) },
            onSubmitTitle: { focusBody() },
            onRemovePicture: { removePicture($0) },
            toast: $toast
        )
    }

    private var footer: some View {
        let matches = findMatches
        let total = find == nil ? 0 : matches.count
        let position = min(find?.index ?? 0, max(total - 1, 0)) + 1
        let query = Binding(get: { find?.query ?? "" }, set: { find = JarvisNoteFind(query: $0, index: 0) })
        return VStack(spacing: theme.spacing.small) {
            if JarvisNoteSavePolicy.showsFooterBlockReason(blockReason: blockReason, isDirty: isDirty),
               let blockedReason {
                Text(blockedReason)
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(design.palette.inkMuted)
                    .padding(.horizontal, theme.spacing.large)
            }
            if let failure { failureBanner(failure) }
            JarvisNotePageFooter(
                copy: copy, noteTitle: noteTitle, backTitle: copy.back,
                isFinding: find != nil, findQuery: query, findPosition: position, findTotal: total,
                focus: $focus,
                showsKeyboardBar: keyboard.isVisible,
                tools: tools, litTools: litTools,
                isPinned: isPinned, hasBaseline: true, closing: saving || deleting,
                isHeld: failure == .refused, draftStored: false,
                linkedCount: JarvisNoteEditingSupport.linkedCount(path: baseline.path, in: graph),
                showsSaveAction: isDirty || saving, isSaving: saving, isSaveDisabled: blockedReason != nil,
                confirmingDiscard: $confirmingMoreDiscard, confirmingDelete: $confirmingDelete,
                onStepFind: { stepFind($0) }, onCloseFind: { endFind() },
                onClose: { cancel() },
                onTool: { apply($0) }, onCustomiseTools: { sheet = .tools },
                onHideKeyboard: { focus = nil },
                onTogglePin: { togglePin() },
                onFind: { startFind() }, onLinkedNotes: { sheet = .links },
                onRename: { focus = .title },
                onMove: { sheet = .move },
                onDuplicate: { Task { await duplicate() } },
                onProperties: { sheet = .properties },
                onRetryRefused: { Task { await save() } },
                onDiscard: {},
                onDelete: { Task { await deleteNote() } },
                onSave: { Task { await save() } }
            )
        }
    }

    private func failureBanner(_ current: JarvisNoteEditorFailure) -> some View {
        let message: String
        let showsRetry: Bool
        switch current {
        case .failed: (message, showsRetry) = (copy[.saveFailed], true)
        case .unconfirmed: (message, showsRetry) = (copy[.saveUnconfirmed], true)
        case .exists: (message, showsRetry) = (copy[.noteExists], false)
        case .refused: (message, showsRetry) = (copy.saveRefused, false)
        case .missing: (message, showsRetry) = (copy.noteMissing, false)
        case let .notSignedIn(text): (message, showsRetry) = (text, false)
        }
        return JarvisNoteEditBanner(
            copy: copy, message: message, showsRetry: showsRetry && blockedReason == nil,
            onContinue: { failure = nil },
            onRetry: { Task { await retry() } }
        )
    }

    @ViewBuilder
    private func sheetContent(_ presented: EditSheet) -> some View {
        switch presented {
        case .tools:
            JarvisNoteToolListSheet(copy: copy, layout: $tools) { sheet = nil }
        case .move:
            JarvisNoteMoveSheet(
                copy: copy, folders: folders, current: folder,
                onMove: { target in
                    sheet = nil
                    folder = target
                    failure = nil
                },
                onClose: { sheet = nil }
            )
        case .properties:
            JarvisNotePropertiesSheet(copy: copy, info: propertiesInfo, onTag: { sheet = .tag($0) }, onClose: { sheet = nil })
        case .links:
            let linked = JarvisNoteEditingSupport.connectionsSections(path: baseline.path, in: graph, copy: copy)
            JarvisConnectionsSheet(
                copy: copy, title: copy[.linkedNotes],
                sections: linked.sections,
                emptyText: graph == nil ? copy[.graphUnavailable] : copy[.noConnections],
                showsEmptyForAll: linked.showsEmptyForAll,
                onOpen: { path in
                    sheet = nil
                    Task { await openLinkedPath(path) }
                },
                onClose: { sheet = nil }
            )
        case let .tag(name):
            JarvisNoteTagsSheet(client: client, copy: copy, initialTag: name, onOpen: { path in
                sheet = nil
                Task { await openLinkedPath(path) }
            }, onClose: { sheet = nil })
        case .attach:
            JarvisNoteAttachSheet(
                client: client, copy: copy, notePath: baseline.path, content: bodyText,
                onInsert: { insertPicture($0) }, onClose: { sheet = nil }
            )
        case let .linkPicker(embed):
            JarvisNoteLinkPickerSheet(
                copy: copy, graph: graph, embed: embed, excluding: baseline.path,
                onPick: { path in
                    sheet = nil
                    insertAtCursor((embed ? "![[" : "[[") + (path as NSString).deletingPathExtension + "]]")
                },
                onClose: { sheet = nil }
            )
        }
    }

    // MARK: Actions & tools

    private func showToast(_ text: String) {
        toast = JarvisNotesToast(text: text, actionTitle: nil, action: nil)
    }

    private func cancel() {
        guard !saving, !deleting else { return }
        focus = nil
        if isDirty { discardPresented = true } else { dismiss() }
    }

    private func togglePin() {
        let pin = !isPinned
        Task {
            await JarvisSharedNotes.shared.change(.init(pin ? .pinNote : .unpinNote, path: baseline.path), client: client)
            onRelatedChanged?()
        }
    }

    @MainActor
    private func openLinkedPath(_ path: String) async {
        do {
            linkedNote = try await client.readNote(path: path)
        } catch {
            showToast(copy.message(for: error))
        }
    }

    @MainActor
    private func refreshRelatedState() async {
        if let freshGraph = try? await client.graph() { graph = freshGraph }
        await loadMoveTargets()
        onRelatedChanged?()
    }

    @MainActor
    private func loadMoveTargets() async {
        var directories = (try? await client.folderTree().directories) ?? []
        if !folder.isEmpty, !directories.contains(folder) { directories.append(folder) }
        let summaries = (graph?.nodes ?? []).map { node in
            let directory = node.path.split(separator: "/").dropLast().joined(separator: "/")
            let top = directory.split(separator: "/").first.map(String.init) ?? ""
            return VaultNoteSummary(path: node.path, title: node.title, folder: top, directory: directory, updatedAt: node.updatedAt)
        }
        folders = JarvisNotesGrouping.moveTargets(notes: summaries, directories: directories)
    }

    private var activeIndex: Int {
        JarvisNoteEditingSupport.activeIndex(in: blocks, activeBlock: activeBlock)
    }

    private func editRange(_ index: Int) -> Range<String.Index> {
        JarvisNoteEditingSupport.editRange(in: blocks, index: index, selections: selections)
    }

    private func replace(_ range: Range<String.Index>, with value: String, caret: Int? = nil) {
        let blockID = JarvisNoteEditingSupport.replace(
            range, with: value, caret: caret, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    private func wrap(_ start: String, _ end: String? = nil) {
        let blockID = JarvisNoteEditingSupport.wrap(
            start, end, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    private func prefixLine(_ prefix: String) {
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

    private func insertAtCursor(_ value: String) { replace(editRange(activeIndex), with: value) }

    private func insertPicture(_ embed: String) {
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

    private func removePicture(_ id: UUID) {
        guard conflict == nil else { return }
        blocks = JarvisMarkdownBlock.removingPicture(id, from: blocks)
        selections = [:]
        if let activeBlock, !blocks.contains(where: { $0.id == activeBlock }) { self.activeBlock = nil }
    }

    private func insertTable() {
        JarvisNoteEditingSupport.insertTable(blocks: &blocks, activeBlock: &activeBlock, selections: &selections)
        focus = nil
    }

    private func apply(_ tool: JarvisNoteTool) {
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

    private var litTools: Set<JarvisNoteTool> {
        JarvisNoteEditingSupport.litTools(focus: focus, blocks: blocks, activeBlock: activeBlock, selections: selections)
    }

    // MARK: Find & properties

    private func startFind() {
        find = JarvisNoteFind()
        focus = .find
    }

    private func endFind() {
        find = nil
        focus = nil
    }

    private var findMatches: [JarvisNoteFindMatch] {
        JarvisNoteEditingSupport.findMatches(query: find?.query, in: blocks)
    }

    private var currentMatch: JarvisNoteFindMatch? {
        JarvisNoteEditingSupport.currentMatch(find: find, matches: findMatches)
    }

    private func marks(for block: UUID) -> JarvisNoteFindMarks {
        JarvisNoteEditingSupport.marks(for: block, find: find, matches: findMatches)
    }

    private func stepFind(_ step: Int) {
        let total = findMatches.count
        guard total > 0, var next = find else { return }
        next.index = ((min(next.index, total - 1) + step) % total + total) % total
        find = next
    }

    private var propertiesInfo: JarvisNotePropertiesInfo {
        JarvisNoteEditingSupport.propertiesInfo(
            baseline: baseline, folder: folder, parts: parts, bodyText: bodyText, graph: graph, copy: copy
        )
    }

    // MARK: Explicit Save, Duplicate, Delete & Conflict recovery

    private func applyLatest(_ latest: VaultNote) {
        parts = JarvisNoteParts(latest.content)
        blocks = JarvisMarkdownBlock.parse(parts.body)
        selections = [:]
        activeBlock = nil
        draftTitle = parts.displayedTitle(path: latest.path)
        folder = latest.path.split(separator: "/").dropLast().joined(separator: "/")
        baseline = latest
        conflict = nil
        failure = nil
    }

    @MainActor
    private func save() async {
        guard !saving, !deleting, blockedReason == nil else { return }
        let path = notePath
        saving = true
        defer { saving = false }
        failure = nil
        focus = nil
        let submitted = draftContent
        do {
            _ = try await client.saveNote(
                path: baseline.path, content: submitted, sha: baseline.sha,
                destination: path == baseline.path ? nil : path
            )
            await finish(path: path)
        } catch {
            await handle(error, path: path, submitted: submitted)
        }
    }

    @MainActor
    private func finish(path: String, confirmed: VaultNote? = nil) async {
        await JarvisAppCache.invalidateAll(.notes)
        await JarvisAppCache.invalidateAll(.tasks)
        if baseline.path != path {
            await JarvisSharedNotes.shared.change(.init(.renameNote, from: baseline.path, to: path), client: client)
        }
        let refreshed: VaultNote
        do {
            if let confirmed { refreshed = confirmed } else { refreshed = try await client.readNote(path: path) }
        } catch {
            failure = .unconfirmed
            return
        }
        onSaved(refreshed)
        dismiss()
    }

    @MainActor
    private func handle(_ error: Error, path: String, submitted: String) async {
        if (error as? JarvisNotesClientError) == .destinationExists { failure = .exists; return }
        switch JarvisNoteSaveFailure.classify(error) {
        case .conflict:
            await presentConflict(
                path: baseline.path, submitted: submitted,
                reported: Self.reportedLatest(error, path: baseline.path, url: baseline.url)
            )
        case .outcomeUnknown: failure = .unconfirmed
        case .refused: failure = .refused
        case .notFound: failure = .missing
        case .signInRequired:
            failure = .notSignedIn((error as? JarvisClientError) == .notOwner ? copy.notOwner : copy.signIn)
        case .other: failure = .failed
        }
    }

    @MainActor
    private func presentConflict(path: String, submitted: String, reported: VaultNote?) async {
        do {
            let latest: VaultNote
            if let reported { latest = reported } else { latest = try await client.readNote(path: path) }
            if latest.content == submitted, notePath == latest.path {
                await finish(path: path, confirmed: latest)
            } else {
                conflict = latest
            }
        } catch {
            failure = .unconfirmed
        }
    }

    private static func reportedLatest(_ error: Error, path: String, url: String) -> VaultNote? {
        guard case let JarvisNotesClientError.noteConflict(sha?, content?) = error else { return nil }
        return VaultNote(path: path, content: content, sha: sha, url: url)
    }

    /// Retry first checks what the vault holds, so a write that actually succeeded is never repeated or reported as a failure.
    @MainActor
    private func retry() async {
        guard !saving, !deleting, blockedReason == nil else { return }
        let path = notePath
        saving = true
        defer { saving = false }
        failure = nil
        let submitted = draftContent
        do {
            if baseline.path != path {
                let original: VaultNote
                do { original = try await client.readNote(path: baseline.path) }
                catch JarvisNotesClientError.noteNotFound {
                    let moved = try await client.readNote(path: path)
                    if moved.content == submitted { await finish(path: path, confirmed: moved) }
                    else { failure = .unconfirmed }
                    return
                }
                guard original.sha == baseline.sha else { conflict = original; return }
                _ = try await client.saveNote(path: original.path, content: submitted, sha: original.sha, destination: path)
                await finish(path: path)
                return
            }
            let latest = try await client.readNote(path: path)
            switch JarvisNoteSaveRecovery.decide(draft: submitted, baselineSha: baseline.sha, latest: latest) {
            case .alreadySaved: await finish(path: path, confirmed: latest)
            case .writeAgain:
                _ = try await client.saveNote(path: path, content: submitted, sha: latest.sha)
                await finish(path: path)
            case .conflict:
                conflict = latest
            }
        } catch {
            await handle(error, path: path, submitted: submitted)
        }
    }

    @MainActor
    private func duplicate() async {
        guard !busy, !saving, !deleting else { return }
        busy = true
        defer { busy = false }
        let directory = folder
        for number in 2...9 {
            let title = noteTitle + " \(number)"
            guard let path = JarvisNotesLogic.notePath(folder: directory, title: title) else { break }
            var copyParts = parts
            copyParts.body = bodyText
            let content = copyParts.content(editedTitle: title, path: baseline.path)
            guard JarvisNotesLogic.validNoteText(content) else {
                showToast(copy[.saveInvalidText])
                return
            }
            do {
                _ = try await client.createNote(path: path, content: content)
                await JarvisAppCache.invalidateAll(.notes)
                await refreshRelatedState()
                do {
                    linkedNote = try await client.readNote(path: path)
                } catch {
                    showToast(copy.message(for: error))
                }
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

    @MainActor
    private func deleteNote() async {
        guard !deleting, !saving else { return }
        deleting = true
        defer { deleting = false }
        do {
            let latest = try await client.readNote(path: baseline.path)
            try await client.deleteNote(path: latest.path, sha: latest.sha)
            await JarvisAppCache.removeDeletedNote(path: latest.path, client: client)
            onDeleted?(latest.path)
            dismiss()
        } catch {
            showToast(copy.message(for: error))
        }
    }
}

/// Modal creation sheet for a new note in a chosen or staged folder. Kept separate so existing-note unification
/// never alters creation-flow behaviour.
struct JarvisNoteCreateSheet: View {
    private enum Field: Hashable { case title, body(UUID) }

    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let onSaved: (VaultNote) -> Void

    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focus: Field?
    @State private var draftTitle = ""
    @State private var folder: String
    @State private var stagedFolders: [String]
    @State private var blocks = JarvisMarkdownBlock.parse("")
    @State private var activeBlock: UUID?
    @State private var selections: [UUID: NSRange] = [:]
    @State private var graph: KnowledgeGraph?
    @State private var showWikiPicker = false
    @State private var linkSearch = ""
    @State private var saving = false
    @State private var failure: JarvisNoteEditorFailure?
    @State private var discardPresented = false
    @State private var folderPickerPresented = false

    init(
        client: JarvisNotesClient, copy: JarvisNotesCopy,
        initialFolder: String, initialStaged: [String],
        graph: KnowledgeGraph? = nil,
        onSaved: @escaping (VaultNote) -> Void
    ) {
        self.client = client
        self.copy = copy
        _folder = State(initialValue: initialFolder)
        _stagedFolders = State(initialValue: initialStaged)
        _graph = State(initialValue: graph)
        self.onSaved = onSaved
    }

    private var bodyText: String { JarvisMarkdownBlock.document(blocks) }

    private func focusBody() {
        if let id = activeBlock ?? blocks.first(where: \.isText)?.id { focus = .body(id) }
    }

    private var titleBinding: Binding<String> {
        Binding(
            get: { draftTitle },
            set: { value in
                if value.contains(where: \.isNewline) { focusBody() }
                draftTitle = value.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: " ")
                failure = nil
            }
        )
    }

    private var draftContent: String {
        JarvisNoteParts(newTitle: draftTitle, body: bodyText).content
    }

    private var isDirty: Bool {
        !draftTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var notePath: String? {
        JarvisNotesLogic.notePath(folder: folder, title: draftTitle)
    }

    private var blockedReason: String? {
        if notePath == nil { return copy[.saveNeedsTitle] }
        return JarvisNotesLogic.validNoteText(draftContent) ? nil : copy[.saveInvalidText]
    }

    private var location: String {
        folder.isEmpty ? copy.vaultRoot : folder.replacingOccurrences(of: "/", with: " / ")
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy.newNote).font(JarvisFont.font(.numXL, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.cancel, isDisabled: saving, action: cancel)
                JarvisIconButton(title: copy.done, systemImage: "checkmark", identifier: "sheet.confirm", isBusy: saving,
                                 isDisabled: blockedReason != nil, tint: JarvisPalette.shared.primaryColor) {
                    if isDirty { Task { await save() } } else { dismiss() }
                }
            }
            HStack(alignment: .center) {
                TextField(copy.titleField, text: titleBinding)
                    .font(JarvisFont.font(.numLG, weight: .semibold)).focused($focus, equals: .title).submitLabel(.next)
                    .onSubmit { focusBody() }.accessibilityIdentifier("editor.title")
                Spacer(minLength: NoteSpace.s1)
                JarvisLabelledButton(title: location, systemImage: "folder", isCompact: true) { folderPickerPresented = true }
            }
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach($blocks) { $block in
                        if let picture = block.picture {
                            JarvisNotePictureView(client: client, notePath: nil, target: picture) {
                                blocks = JarvisMarkdownBlock.removingPicture(block.id, from: blocks)
                                selections = [:]
                            }
                            .jarvisPadding(.vertical, .xSmall)
                        } else if block.table != nil {
                            JarvisNoteTableGrid(block: $block)
                        } else {
                            JarvisNoteBodyEditor(text: $block.text, selection: $selections[block.id],
                                focused: Binding(get: { focus == .body(block.id) }, set: { editing in
                                    if editing { focus = .body(block.id) }
                                    else if focus == .body(block.id) { focus = nil }
                                }), label: copy.contentField)
                            .focused($focus, equals: .body(block.id))
                            .frame(minHeight: blocks.count == 1 ? 150 : NoteSize.touch, alignment: .top)
                        }
                    }
                }
                .padding(.bottom, NoteSpace.s6)
            }
            .scrollDismissesKeyboard(.interactively)
            .frame(maxHeight: .infinity)
            if let blockedReason, !draftTitle.isEmpty { Text(blockedReason).font(JarvisFont.font(.bodySmall)) }
            if let failure { banner(failure) }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.top, .medium)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: theme.spacing.small) {
                HStack(spacing: theme.spacing.small) {
                    JarvisIconButton(
                        title: copy.back, systemImage: "chevron.left", identifier: "editor.back",
                        isDisabled: saving, isFloating: true, action: cancel
                    )
                    Spacer(minLength: 0)
                }
                HStack(spacing: 0) { tools }
                    .environment(\.jarvisInsideFloatingSurface, true)
                    .padding(.horizontal, theme.spacing.xSmall)
                    .frame(maxWidth: .infinity, minHeight: JarvisShellMetrics.floatingBarHeight)
                    .background { JarvisFloatingBarChrome() }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("editor.toolbar")
            }
            .jarvisPadding(.horizontal, .large)
            .padding(.bottom, theme.spacing.small)
        }
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden()
        .onChange(of: focus) { _, next in
            if case let .body(id) = next { activeBlock = id }
        }
        .disabled(saving)
        .sheet(isPresented: $showWikiPicker) { linkPicker }
        .jarvisPageBackground()
        .interactiveDismissDisabled(isDirty || saving)
        .jarvisBottomChoice { anchor in
            anchor.confirmationDialog(copy.discardTitle, isPresented: $discardPresented, titleVisibility: .visible) {
                Button(copy.discard, role: .destructive) { dismiss() }
                Button(copy[.keepEditing]) {}
            }
        }
        .sheet(isPresented: $folderPickerPresented) {
            JarvisFolderChooserSheet(
                client: client, copy: copy, initial: folder, stagedFolders: $stagedFolders,
                onChoose: { folder = $0; folderPickerPresented = false }
            )
        }
        .task {
            try? await Task.sleep(for: .milliseconds(300))
            focus = .title
            if graph == nil { graph = try? await client.graph() }
        }
    }

    @ViewBuilder
    private var tools: some View {
        JarvisAccessoryToolButton(title: copy.heading, systemImage: "textformat.size", identifier: "editor.heading", glyph: "H₂") { prefixLine("## ") }
        JarvisAccessoryToolButton(title: "Bold", systemImage: "bold", identifier: "editor.bold") { wrap("**") }
        JarvisAccessoryToolButton(title: "Italic", systemImage: "italic", identifier: "editor.italic") { wrap("*") }
        JarvisAccessoryToolButton(title: copy.checklist, systemImage: "checkmark.square", identifier: "editor.checklist") { prefixLine("- [ ] ") }
        JarvisAccessoryToolButton(title: copy.addLink, systemImage: "link", identifier: "editor.link", glyph: "[[ ]]") { showWikiPicker = true }
        JarvisAccessoryToolMenu(title: copy[.formatting], systemImage: "ellipsis", identifier: "editor.format") {
            Button(copy[.bulletList], systemImage: "list.bullet") { prefixLine("- ") }
            Button("Numbered list", systemImage: "list.number") { prefixLine("1. ") }
            Button(copy[.quote], systemImage: "text.quote") { prefixLine("> ") }
            Button("Highlight", systemImage: "highlighter") { wrap("==") }
            Button("Inline code", systemImage: "chevron.left.forwardslash.chevron.right") { wrap("`") }
            Button("Web link", systemImage: "link") { wrap("[", "](https://)") }
            Button("Insert table", systemImage: "tablecells", action: insertTable)
        }.menuOrder(.fixed)
    }

    private var linkPicker: some View {
        NavigationStack {
            JarvisList(customRowBackgrounds: true, scrollBackground: .automatic) {
                if graph == nil { Text(copy[.graphUnavailable]) }
                ForEach((graph?.nodes ?? []).filter { linkSearch.isEmpty || $0.path.localizedCaseInsensitiveContains(linkSearch) || $0.title.localizedCaseInsensitiveContains(linkSearch) }) { node in
                    Button(node.title) {
                        let path = (node.path as NSString).deletingPathExtension
                        insertAtCursor("[[" + path + "]]")
                        showWikiPicker = false
                    }
                }
            }.searchable(text: $linkSearch).navigationTitle(copy.addLink)
            .toolbar { ToolbarItem(placement: .cancellationAction) { JarvisSheetCloseButton(title: copy.cancel) { showWikiPicker = false } } }
        }
    }

    private func banner(_ current: JarvisNoteEditorFailure) -> some View {
        let message: String
        let showsRetry: Bool
        switch current {
        case .failed: (message, showsRetry) = (copy[.saveFailed], true)
        case .unconfirmed: (message, showsRetry) = (copy[.saveUnconfirmed], true)
        case .exists: (message, showsRetry) = (copy[.noteExists], false)
        case .refused: (message, showsRetry) = (copy.saveRefused, false)
        case .missing: (message, showsRetry) = (copy.noteMissing, false)
        case let .notSignedIn(text): (message, showsRetry) = (text, false)
        }
        return JarvisInlineBanner(message: message, identifier: "editor.failure") {
            JarvisLabelledButton(title: copy[.continueEditing], isCompact: true) { failure = nil }
            if showsRetry, blockedReason == nil {
                JarvisLabelledButton(title: copy.retry, identifier: "editor.retry", isEmphasised: true, isCompact: true) {
                    Task { await retry() }
                }
            }
        }
    }

    private func cancel() {
        guard !saving else { return }
        focus = nil
        if isDirty { discardPresented = true } else { dismiss() }
    }

    private var activeIndex: Int {
        JarvisNoteEditingSupport.activeIndex(in: blocks, activeBlock: activeBlock)
    }

    private func editRange(_ index: Int) -> Range<String.Index> {
        JarvisNoteEditingSupport.editRange(in: blocks, index: index, selections: selections)
    }

    private func replace(_ range: Range<String.Index>, with value: String, caret: Int? = nil) {
        let blockID = JarvisNoteEditingSupport.replace(
            range, with: value, caret: caret, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    private func wrap(_ start: String, _ end: String? = nil) {
        let blockID = JarvisNoteEditingSupport.wrap(
            start, end, blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
        focus = .body(blockID)
    }

    private func prefixLine(_ prefix: String) {
        let index = activeIndex
        let start = JarvisNoteEditingSupport.lineStart(in: blocks, index: index, selections: selections)
        replace(start..<start, with: prefix)
    }

    private func insertAtCursor(_ value: String) { replace(editRange(activeIndex), with: value) }

    private func insertTable() {
        JarvisNoteEditingSupport.insertTable(blocks: &blocks, activeBlock: &activeBlock, selections: &selections)
        focus = nil
    }

    @MainActor
    private func save() async {
        guard !saving, blockedReason == nil, let path = notePath else { return }
        saving = true
        defer { saving = false }
        failure = nil
        focus = nil
        let submitted = draftContent
        do {
            _ = try await client.createNote(path: path, content: submitted)
            await finish(path: path)
        } catch {
            handle(error)
        }
    }

    @MainActor
    private func finish(path: String, confirmed: VaultNote? = nil) async {
        await JarvisAppCache.invalidateAll(.notes)
        await JarvisAppCache.invalidateAll(.tasks)
        let refreshed: VaultNote
        do {
            if let confirmed { refreshed = confirmed } else { refreshed = try await client.readNote(path: path) }
        } catch {
            failure = .unconfirmed
            return
        }
        onSaved(refreshed)
        dismiss()
    }

    private func handle(_ error: Error) {
        if (error as? JarvisNotesClientError) == .destinationExists { failure = .exists; return }
        switch JarvisNoteSaveFailure.classify(error) {
        case .conflict: failure = .exists
        case .outcomeUnknown: failure = .unconfirmed
        case .refused: failure = .refused
        case .notFound: failure = .missing
        case .signInRequired:
            failure = .notSignedIn((error as? JarvisClientError) == .notOwner ? copy.notOwner : copy.signIn)
        case .other: failure = .failed
        }
    }

    @MainActor
    private func retry() async {
        guard !saving, blockedReason == nil, let path = notePath else { return }
        saving = true
        defer { saving = false }
        failure = nil
        let submitted = draftContent
        do {
            do {
                let existing = try await client.readNote(path: path)
                if existing.content == submitted { await finish(path: path, confirmed: existing) } else { failure = .exists }
            } catch JarvisNotesClientError.noteNotFound {
                _ = try await client.createNote(path: path, content: submitted)
                await finish(path: path)
            }
        } catch {
            handle(error)
        }
    }
}

/// "This note changed": the draft stays, the latest version is shown beside it, and nothing is saved until the owner picks.
struct JarvisNoteConflictSheet: View {
    @ScaledMetric(relativeTo: JarvisFont.textStyle(.micro)) private var diffMarkerWidth: CGFloat = CGFloat(NoteSpace.s4)
    let copy: JarvisNotesCopy
    let draft: String
    let latest: VaultNote
    let onKeepEditing: () -> Void
    let onUseLatest: () -> Void
    let onSaveOverLatest: () -> Void

    @State private var reviewing = false
    @State private var confirmOverwrite = false
    @State private var confirmUseLatest = false

    private func excerpt(_ text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: true).prefix(4).joined(separator: "\n")
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(reviewing ? copy[.reviewChanges] : copy[.noteChangedTitle])
                    .font(JarvisFont.font(.title, weight: .semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy[.keepEditing], action: onKeepEditing)
            }
            if reviewing { review } else { summary }
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: reviewing ? [.large] : [.medium, .large], dragIndicator: .visible)
        .interactiveDismissDisabled()
        .accessibilityIdentifier("editor.conflict")
    }

    private var summary: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            Text(copy[.noteChangedBody]).font(JarvisFont.font(.body)).foregroundStyle(JarvisTextTone.secondary.style)
            card(copy[.yourDraft], excerpt(draft))
            card(copy.latestVersion, excerpt(latest.content))
            Spacer(minLength: 0)
            JarvisThemeHStack(spacing: .medium) {
                JarvisLabelledButton(title: copy[.keepEditing], identifier: "editor.conflict.keep", isFullWidth: true, action: onKeepEditing)
                JarvisLabelledButton(title: copy[.reviewChanges], identifier: "editor.conflict.review", isFullWidth: true, isEmphasised: true) {
                    reviewing = true
                }
            }
        }
    }

    private func card(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(JarvisFont.font(.subheading))
            Text(text.isEmpty ? "—" : text)
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .lineLimit(5)
        }
        .jarvisPadding(.medium)
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
        .accessibilityElement(children: .combine)
    }

    private func diffRow(_ row: JarvisLineDiffRow) -> some View {
        let icon: JarvisIconName = row.kind == .added ? .plus : row.kind == .removed ? .minus : .circleFill
        let iconColor: Color = row.kind == .same ? Color.secondary.opacity(0.4) : Color.primary
        let textColor: Color = row.kind == .same ? Color.secondary : Color.primary
        let rowBackground: Color = row.kind == .same ? Color.clear : Color.primary.opacity(0.08)
        let prefix = row.kind == .added ? copy[.onlyInDraft] : row.kind == .removed ? copy[.onlyInLatest] : ""
        let accessibilityText = prefix.isEmpty ? row.text : prefix + " " + row.text
        return HStack(alignment: .firstTextBaseline, spacing: NoteSpace.s2) {
            JarvisIcon(icon)
                .font(JarvisFont.font(.micro))
                .frame(width: diffMarkerWidth)
                .foregroundStyle(iconColor)
                .accessibilityHidden(true)
            Text(row.text.isEmpty ? " " : row.text)
                .font(JarvisFont.font(.bodySmall, mono: true))
                .foregroundStyle(textColor)
                .strikethrough(row.kind == .removed)
                .fixedSize(horizontal: false, vertical: true)
        }
        .jarvisPadding(.vertical, .xxSmall)
        .background(rowBackground)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityText)
    }

    @ViewBuilder
    private var review: some View {
        if draft == latest.content {
            Text(copy[.noDifferences]).foregroundStyle(JarvisTextTone.secondary.style)
        } else if let rows = JarvisLineDiff.rows(latest: latest.content, draft: draft) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(rows) { row in
                        diffRow(row)
                    }
                }
            }
            .accessibilityIdentifier("editor.conflict.diff")
        } else {
            ScrollView {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    card(copy[.yourDraft], draft)
                    card(copy.latestVersion, latest.content)
                }
            }
        }
        Text("− \(copy[.onlyInLatest])    + \(copy[.onlyInDraft])")
            .font(JarvisFont.font(.caption))
            .foregroundStyle(JarvisTextTone.secondary.style)
        JarvisThemeHStack(spacing: .medium) {
            // Each choice sits on its button, so it opens by the button that was pressed (build 188).
            JarvisLabelledButton(title: copy[.useLatest], identifier: "editor.conflict.useLatest", isFullWidth: true) {
                confirmUseLatest = true
            }
            .confirmationDialog(copy[.useLatest], isPresented: $confirmUseLatest, titleVisibility: .visible) {
                Button(copy[.useLatest], role: .destructive, action: onUseLatest)
                Button(copy.cancel, role: .cancel) {}
            } message: {
                Text(copy[.discardTitle])
            }
            JarvisLabelledButton(title: copy[.useMyDraft], identifier: "editor.conflict.useDraft", isFullWidth: true, isEmphasised: true) {
                confirmOverwrite = true
            }
            .confirmationDialog(copy[.overwriteTitle], isPresented: $confirmOverwrite, titleVisibility: .visible) {
                Button(copy[.useMyDraft], role: .destructive, action: onSaveOverLatest)
                Button(copy.cancel, role: .cancel) {}
            } message: {
                Text(copy[.overwriteBody])
            }
        }
        JarvisLabelledButton(title: copy.back, identifier: "editor.conflict.back", isFullWidth: true) { reviewing = false }
    }
}
