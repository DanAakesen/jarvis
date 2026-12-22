import Foundation
import JarvisCore
import SwiftUI

/// Find in note: the text being searched and which match is current.
struct JarvisNoteFind: Equatable {
    var query = ""
    var index = 0
}

struct JarvisNoteFindMatch: Equatable {
    let block: UUID
    let range: NSRange
}

/// The open note as drawn in ScreenPhoneNoteOpen. The note is one page, written in place: there is no edit mode and
/// no Save button. Changes are saved on their own a moment after the last key, and every exit saves first. The
/// header shows only the location and when the note was last saved; Notes, Pin and More float above the navigation.
/// A failed save keeps the text on the phone and says so with Retry. Another change to the same note opens the same
/// comparison the sheet editor uses.
struct JarvisNotePageView: View {
    typealias Field = JarvisNoteEditorField

    enum SaveState: Equatable {
        case idle, saving, saved(Date), failed, needsTitle
        /// The server refused the text itself; it stays on the page and on this phone until the owner changes it.
        case refused
    }

    enum PageSheet: Identifiable {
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
    let graph: KnowledgeGraph?
    let folders: [JarvisNoteFolderTarget]
    let onChanged: () -> Void
    let onDeleted: (_ path: String, _ content: String, _ wasPinned: Bool) -> Void
    let onOpen: (String) -> Void

    @Environment(\.dismiss) var dismiss
    @Environment(\.jarvisDesign) var design
    @Environment(\.jarvisTheme) var theme
    @Environment(\.scenePhase) private var scenePhase
    @StateObject var keyboard = JarvisKeyboardObserver()
    @FocusState var focus: Field?
    @State var parts: JarvisNoteParts
    @State var draftTitle: String
    @State var folder: String
    @State var baseline: VaultNote?
    @State var blocks: [JarvisMarkdownBlock]
    @State var selections: [UUID: NSRange] = [:]
    @State var activeBlock: UUID?
    @State var saveState = SaveState.idle
    @State var saving = false
    @State var autosaveTick = 0
    /// The text the server refused. Exactly this text is not sent again by autosave, Back, a restart or the background
    /// resend: the draft keeps it, so a reopened page holds it too. An edit or the owner's own Try again sends it.
    @State var held: JarvisNoteHeldText?
    /// Set by the owner's Try again on a refusal: the next save sends the refused text once more.
    @State var retryingRefused = false
    @State var conflict: VaultNote?
    /// The server version the owner chose to keep editing against: the same conflict is not raised again for it.
    @State var heldConflictSha: String?
    /// The file of a create that may have landed without the page learning it; the retry adopts it.
    @State var unconfirmedCreate: String?
    /// True once this page itself sent a create for `unconfirmedCreate`. A path restored from a draft is only a chosen
    /// name: an existing file there is not known to be this note's.
    @State var createAttempted = false
    /// The file a restored new-note draft chose; an existing file with other text there goes to the comparison.
    @State var restoredCreate: String?
    @State var toast: JarvisNotesToast?
    @State var tools = JarvisNoteToolStore.load()
    @State var sheet: PageSheet?
    @State var find: JarvisNoteFind?
    @State var leaveWarned = false
    @State var closing = false
    @State var confirmingDelete = false
    @State var busy = false
    @State var deleted = false
    @State var loadedGraph: KnowledgeGraph?

    var activeGraph: KnowledgeGraph? { graph ?? loadedGraph }
    @State var forcesKeyboardBar = false
    /// The key of this page's draft file: the note's file, or `new-` and an id for a note the server does not have yet.
    @State var draftKey: String
    @State var draftIdempotencyKey: String
    /// True only while a draft of the unsaved text really is on this phone.
    @State var draftStored: Bool
    @State var confirmingDiscard = false
    /// False between the page going away and coming back, so a late release cannot un-claim a page that is shown again.
    @State var visible = false
    /// True while the owner's discard is being applied: nothing is sent or stored from the page until it is done.
    @State var discarding = false

    init(
        client: JarvisNotesClient, copy: JarvisNotesCopy, initial: VaultNote?, startFolder: String,
        graph: KnowledgeGraph?, folders: [JarvisNoteFolderTarget], draft: JarvisDraftRecord? = nil,
        onChanged: @escaping () -> Void,
        onDeleted: @escaping (String, String, Bool) -> Void, onOpen: @escaping (String) -> Void
    ) {
        self.client = client
        self.copy = copy
        self.graph = graph
        self.folders = folders
        self.onChanged = onChanged
        self.onDeleted = onDeleted
        self.onOpen = onOpen
        let saved = draft?.body(JarvisNoteDraftBody.self)
        _draftKey = State(initialValue: draft?.key ?? initial?.path ?? "new-" + UUID().uuidString)
        _draftIdempotencyKey = State(initialValue: draft?.idempotencyKey ?? UUID().uuidString)
        _draftStored = State(initialValue: draft != nil && saved != nil)
        if let note = initial, let draft, let saved, !draft.isNew {
            // The owner's text comes back. When the note has moved on since the draft was based on it, the page keeps the
            // old version as its base, so a save is refused and the comparison opens instead of overwriting.
            let sameBase = note.sha == draft.baseVersion
            let base = sameBase ? note : VaultNote(path: note.path, content: saved.baseContent ?? "", sha: draft.baseVersion ?? "", url: note.url)
            let parts = JarvisNoteParts(saved.content)
            let blocks = JarvisMarkdownBlock.parse(parts.body)
            let title = parts.displayedTitle(path: note.path)
            _parts = State(initialValue: parts)
            _blocks = State(initialValue: blocks)
            _draftTitle = State(initialValue: title)
            _folder = State(initialValue: note.path.split(separator: "/").dropLast().joined(separator: "/"))
            _baseline = State(initialValue: note.content == saved.content ? note : base)
            _conflict = State(initialValue: sameBase || note.content == saved.content ? nil : note)
            // A draft that still holds the text the server refused comes back held and says Refused, in the page's own
            // form of that text, so the editor's tidying of it is not taken for an edit. One that waits for the owner
            // for another reason, such as a note that is gone, has no refused text and is not called Refused.
            let hold = saved.isHeld(isNew: false)
                ? Self.pageText(parts: parts, blocks: blocks, title: title, path: note.path) : nil
            _held = State(initialValue: hold)
            _saveState = State(initialValue: hold == nil ? .idle : .refused)
        } else if initial == nil, let saved, draft?.isNew == true {
            let parts = JarvisNoteParts(newTitle: saved.title, body: saved.content)
            let blocks = JarvisMarkdownBlock.parse(saved.content)
            _parts = State(initialValue: parts)
            _blocks = State(initialValue: blocks)
            _draftTitle = State(initialValue: saved.title)
            _folder = State(initialValue: saved.folder)
            _baseline = State(initialValue: nil)
            _unconfirmedCreate = State(initialValue: saved.path)
            _restoredCreate = State(initialValue: saved.path)
            let hold = saved.isHeld(isNew: true)
                ? Self.pageText(parts: parts, blocks: blocks, title: saved.title, path: nil) : nil
            _held = State(initialValue: hold)
            _saveState = State(initialValue: hold == nil ? .idle : .refused)
        } else if let note = initial {
            let parts = JarvisNoteParts(note.content)
            _parts = State(initialValue: parts)
            _blocks = State(initialValue: JarvisMarkdownBlock.parse(parts.body))
            _draftTitle = State(initialValue: parts.displayedTitle(path: note.path))
            _folder = State(initialValue: note.path.split(separator: "/").dropLast().joined(separator: "/"))
            _baseline = State(initialValue: note)
        } else {
            _parts = State(initialValue: JarvisNoteParts(newTitle: "", body: ""))
            _blocks = State(initialValue: JarvisMarkdownBlock.parse(""))
            _draftTitle = State(initialValue: "")
            _folder = State(initialValue: startFolder)
            _baseline = State(initialValue: nil)
        }
    }

    // MARK: Draft

    var bodyText: String { JarvisMarkdownBlock.document(blocks) }

    /// The page's text as its draft stores it, the form a refusal is held in.
    var heldText: JarvisNoteHeldText {
        Self.pageText(parts: parts, blocks: blocks, title: draftTitle, path: baseline?.path)
    }

    /// A new note (`path` nil): its title and the text under it. An existing note: its whole file text, as `draftContent`
    /// builds it.
    static func pageText(parts: JarvisNoteParts, blocks: [JarvisMarkdownBlock], title: String,
                         path: String?) -> JarvisNoteHeldText {
        let body = JarvisMarkdownBlock.document(blocks)
        guard let path else { return JarvisNoteHeldText(isNew: true, title: title, content: body) }
        var parts = parts
        parts.body = body
        return JarvisNoteHeldText(isNew: false, title: title, content: parts.content(editedTitle: title, path: path))
    }

    /// The page still holds exactly the text the server refused.
    var isHeld: Bool { held != nil && held == heldText }

    var draftContent: String {
        var parts = self.parts
        parts.body = bodyText
        if let baseline { return parts.content(editedTitle: draftTitle, path: baseline.path) }
        return JarvisNoteParts(newTitle: draftTitle, body: parts.body).content
    }

    /// Only the owner's own change counts: a note that merely differs from the file because the editor writes a table
    /// next to text with a blank line between them is not dirty, so opening and viewing a note never writes.
    var isDirty: Bool {
        guard let baseline else {
            return !draftTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !bodyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return JarvisNoteSavePolicy.isOwnerEdit(draft: draftContent, baseline: baseline.content)
    }

    /// The file and text the next write would use. A new note needs a name: the typed title, or, when the owner is
    /// leaving, one taken from its first line, so text is never dropped for lack of a title.
    func pendingWrite(leaving: Bool) -> (path: String, content: String)? {
        if let baseline { return (baseline.path, draftContent) }
        guard let naming = JarvisNoteSavePolicy.keepingCreated(
            JarvisNoteSavePolicy.naming(
                folder: folder, typedTitle: draftTitle, body: bodyText, leaving: leaving, stamp: JarvisNoteSavePolicy.stamp()
            ),
            unconfirmedPath: unconfirmedCreate, body: bodyText
        ) else { return nil }
        return (naming.path, JarvisNoteParts(newTitle: naming.title, body: bodyText).content)
    }

    func blockedReason(leaving: Bool) -> String? {
        guard let write = pendingWrite(leaving: leaving) else { return copy[.saveNeedsTitle] }
        return JarvisNotesLogic.validNoteText(write.content) ? nil : copy.unavailable
    }

    var noteTitle: String { draftTitle.isEmpty ? copy.untitled : draftTitle }

    var isPinned: Bool {
        guard let path = baseline?.path else { return false }
        return JarvisSharedNotes.shared.current.pinnedNotePaths.contains(path)
    }

    var titleBinding: Binding<String> {
        Binding(
            get: { draftTitle },
            set: { value in
                if value.contains(where: \.isNewline) { focusBody() }
                draftTitle = value.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).joined(separator: " ")
                leaveWarned = false
            }
        )
    }

    func focusBody() {
        if let id = activeBlock ?? blocks.first(where: \.isText)?.id { focus = .body(id) }
    }

    // MARK: Body

    var body: some View {
        JarvisPageChromeScaffold(
            hidesNavigationBar: true,
            header: { headerInfo },
            content: { page },
            decorate: { content in
                content.jarvisEdgeSwipeBack(isEnabled: true) { Task { await close() } }
            },
            footer: { footer }
        )
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden()
        .onChange(of: focus) { _, next in
            if case let .body(id) = next { activeBlock = id }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active {
                // Stored before anything else: iOS may end the app before a send completes.
                storeDraft()
                Task { await save(leaving: true) }
            }
        }
        .onChange(of: draftContent) { _, _ in leaveWarned = false }
        .task(id: AutosaveKey(hash: draftContent.hashValue, tick: autosaveTick)) {
            guard isDirty, conflict == nil else { return }
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            storeDraft()
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            // The save is its own task so a further key press does not cancel a write that is under way.
            Task { await save() }
        }
        .task {
            if !isDirty { dropDraft() }
            if activeGraph == nil { loadedGraph = try? await client.graph() }
            if let path = baseline?.path { await JarvisSharedNotes.shared.change(.visit(path), client: client) }
            if baseline == nil, !draftStored {
                try? await Task.sleep(for: .milliseconds(300))
                focus = .title
            }
            #if targetEnvironment(simulator)
            await applyScreenshotState()
            #endif
        }
        .onDisappear {
            // Any way out (tab switch, deep link, swipe back) keeps the text: it is stored before the save is tried.
            storeDraft()
            visible = false
            Task {
                _ = await settle(leaving: true)
                onChanged()
                // A page that came back meanwhile holds its draft again; only a page still away lets go of it.
                if !visible { JarvisDraftStore.shared.release(.note, key: draftKey) }
            }
        }
        .onAppear {
            visible = true
            JarvisDraftStore.shared.claim(.note, key: draftKey)
        }
        .sheet(item: $sheet) { presented in sheetContent(presented).jarvisTypeBoundary() }
        .sheet(item: $conflict) { latest in
            JarvisNoteConflictSheet(
                copy: copy, draft: draftContent, latest: latest,
                onKeepEditing: { heldConflictSha = latest.sha; conflict = nil },
                onUseLatest: { applyLatest(latest) },
                onSaveOverLatest: {
                    baseline = latest
                    heldConflictSha = nil
                    conflict = nil
                    autosaveTick += 1
                }
            )
        }
    }

    struct AutosaveKey: Equatable {
        let hash: Int
        let tick: Int
    }

    private var page: some View {
        JarvisNoteDocumentScroll(
            client: client, copy: copy, notePath: baseline?.path,
            title: titleBinding, blocks: $blocks, selections: $selections,
            focus: $focus, find: find, currentMatchBlock: currentMatch?.block,
            allowsCheckboxTap: conflict == nil,
            marksForBlock: { marks(for: $0) },
            onSubmitTitle: { focusBody() },
            onRemovePicture: { removePicture($0) },
            toast: $toast
        )
    }

    // MARK: Header and footer

    private var headerInfo: some View {
        let state = headerFreshness
        return JarvisNotePageHeader(location: locationText, freshnessState: state.state, freshnessText: state.text)
    }

    private var locationText: String {
        guard let path = baseline?.path else {
            return folder.isEmpty ? copy.newNote : folder.replacingOccurrences(of: "/", with: " / ") + " / " + copy.newNote
        }
        return path.replacingOccurrences(of: "/", with: " / ")
    }

    private var headerFreshness: (state: JarvisFreshnessState, text: String) {
        switch saveState {
        case .saving: return (.partial, copy.saving)
        case let .saved(date): return (.live, copy.savedAt(date.formatted(.dateTime.hour().minute())))
        case .failed: return (.failed, draftStored ? copy.waitingToBeSent : "Not saved")
        case .refused: return (.failed, copy.refusedState)
        case .needsTitle: return (.stale, "Add a title")
        case .idle:
            if draftStored { return (.stale, copy.waitingToBeSent) }
            if baseline == nil { return (.stale, "Not saved yet") }
            return (.live, copy.saved)
        }
    }

    private var footer: JarvisNotePageFooter {
        let total = find == nil ? 0 : findMatches.count
        let position = min(find?.index ?? 0, max(total - 1, 0)) + 1
        let query = Binding(get: { find?.query ?? "" }, set: { find = JarvisNoteFind(query: $0, index: 0) })
        return JarvisNotePageFooter(
            copy: copy, noteTitle: noteTitle, backTitle: copy.notes,
            isFinding: find != nil, findQuery: query, findPosition: position, findTotal: total,
            focus: $focus,
            showsKeyboardBar: keyboard.isVisible || forcesKeyboardBar,
            tools: tools, litTools: litTools,
            isPinned: isPinned, hasBaseline: baseline != nil, closing: closing,
            isHeld: isHeld, draftStored: draftStored,
            linkedCount: JarvisNoteEditingSupport.linkedCount(path: baseline?.path, in: activeGraph),
            confirmingDiscard: $confirmingDiscard, confirmingDelete: $confirmingDelete,
            onStepFind: { stepFind($0) }, onCloseFind: { endFind() },
            onClose: { Task { await close() } },
            onTool: { apply($0) }, onCustomiseTools: { sheet = .tools },
            onHideKeyboard: { focus = nil },
            onTogglePin: { togglePin() },
            onFind: { startFind() }, onLinkedNotes: { sheet = .links },
            onRename: { focus = .title },
            onMove: { sheet = .move }, onDuplicate: { Task { await duplicate() } },
            onProperties: { sheet = .properties },
            onRetryRefused: { retryRefused() },
            onDiscard: { discardChanges() },
            onDelete: { Task { await deleteNote() } }
        )
    }

    func showToast(_ text: String, actionTitle: String? = nil, action: (() -> Void)? = nil) {
        toast = JarvisNotesToast(text: text, actionTitle: actionTitle, action: action)
    }

    // MARK: Leaving

    /// Every way out saves first, after any write already under way has finished. If the text cannot be sent it is kept as
    /// a draft on this phone and the page closes; only when that write fails too does the text stay on the page with the
    /// reason, and a second tap leaves anyway.
    func close() async {
        guard !closing else { return }
        closing = true
        defer { closing = false }
        focus = nil
        if await settle(leaving: true, explicit: true) {
            dismiss()
        } else if storeDraft() {
            dismiss()
        } else if leaveWarned {
            dismiss()
        } else {
            leaveWarned = true
            showToast(blockedReason(leaving: true) ?? copy.saveFailed(noteTitle))
        }
    }

    /// Waits for a running save, then saves what is still unsaved, until nothing is left or a save fails. Only the
    /// owner's own Back is `explicit`: backgrounding or disappearing never re-raises a conflict already put aside.
    @MainActor
    func settle(leaving: Bool, explicit: Bool = false) async -> Bool {
        for _ in 0..<4 {
            while saving {
                guard !Task.isCancelled else { return false }
                try? await Task.sleep(for: .milliseconds(60))
            }
            if deleted || !isDirty { return true }
            guard blockedReason(leaving: leaving) == nil else { return false }
            await save(leaving: leaving, explicit: explicit)
            switch saveState {
            case .failed, .needsTitle, .refused: return false
            default: break
            }
        }
        return deleted || !isDirty
    }

    func togglePin() {
        guard let path = baseline?.path else { return }
        let pin = !isPinned
        Task { await JarvisSharedNotes.shared.change(.init(pin ? .pinNote : .unpinNote, path: path), client: client) }
    }

    @ViewBuilder
    private func sheetContent(_ presented: PageSheet) -> some View {
        switch presented {
        case .tools:
            JarvisNoteToolListSheet(copy: copy, layout: $tools) { sheet = nil }
        case .move:
            JarvisNoteMoveSheet(
                copy: copy, folders: folders, current: folder,
                onMove: { target in sheet = nil; Task { await move(to: target) } },
                onClose: { sheet = nil }
            )
        case .properties:
            JarvisNotePropertiesSheet(copy: copy, info: propertiesInfo, onTag: { sheet = .tag($0) }, onClose: { sheet = nil })
        case .links:
            let linked = JarvisNoteEditingSupport.connectionsSections(path: baseline?.path, in: activeGraph, copy: copy)
            JarvisConnectionsSheet(
                copy: copy, title: copy[.linkedNotes],
                sections: linked.sections,
                emptyText: activeGraph == nil ? copy[.graphUnavailable] : copy[.noConnections],
                showsEmptyForAll: linked.showsEmptyForAll,
                onOpen: { path in
                    sheet = nil
                    onOpen(path)
                },
                onClose: { sheet = nil }
            )
        case let .tag(name):
            JarvisNoteTagsSheet(client: client, copy: copy, initialTag: name, onOpen: { path in
                sheet = nil
                onOpen(path)
            }, onClose: { sheet = nil })
        case .attach:
            JarvisNoteAttachSheet(
                client: client, copy: copy, notePath: baseline?.path, content: bodyText,
                onInsert: { insertPicture($0) }, onClose: { sheet = nil }
            )
        case let .linkPicker(embed):
            JarvisNoteLinkPickerSheet(
                copy: copy, graph: activeGraph, embed: embed, excluding: baseline?.path,
                onPick: { path in
                    sheet = nil
                    insertAtCursor((embed ? "![[" : "[[") + (path as NSString).deletingPathExtension + "]]")
                },
                onClose: { sheet = nil }
            )
        }
    }
}

/// The open-note bottom footer passed to `JarvisPageChromeScaffold`. Keeping the switcher and each footer branch as
/// small concrete views keeps both the erased scaffold boundary and every catalogued body type safely below the
/// phone's view-type size limits (#2454).
struct JarvisNotePageFooter: View {
    let copy: JarvisNotesCopy
    let noteTitle: String
    var backTitle: String
    let isFinding: Bool
    @Binding var findQuery: String
    let findPosition: Int
    let findTotal: Int
    var focus: FocusState<JarvisNoteEditorField?>.Binding
    let showsKeyboardBar: Bool
    let tools: JarvisNoteToolLayout
    let litTools: Set<JarvisNoteTool>
    let isPinned: Bool
    let hasBaseline: Bool
    let closing: Bool
    let isHeld: Bool
    let draftStored: Bool
    var linkedCount: Int?
    var showsSaveAction = false
    var isSaving = false
    var isSaveDisabled = false
    @Binding var confirmingDiscard: Bool
    @Binding var confirmingDelete: Bool
    let onStepFind: (Int) -> Void
    let onCloseFind: () -> Void
    let onClose: () -> Void
    let onTool: (JarvisNoteTool) -> Void
    let onCustomiseTools: () -> Void
    let onHideKeyboard: () -> Void
    let onTogglePin: () -> Void
    let onFind: () -> Void
    var onLinkedNotes: (() -> Void)?
    let onRename: () -> Void
    let onMove: () -> Void
    var onDuplicate: (() -> Void)?
    let onProperties: () -> Void
    let onRetryRefused: () -> Void
    let onDiscard: () -> Void
    let onDelete: () -> Void
    var onSave: (() -> Void)?

    var body: some View {
        Group {
            if isFinding {
                JarvisNoteFindBar(
                    copy: copy, query: $findQuery, position: findPosition, total: findTotal,
                    focus: focus, onStep: onStepFind, onClose: onCloseFind
                )
            } else if showsKeyboardBar {
                JarvisNoteKeyboardBar(
                    layout: tools, lit: litTools,
                    showsSaveAction: showsSaveAction, saveTitle: copy.save,
                    isSaving: isSaving, isSaveDisabled: isSaveDisabled,
                    onTool: onTool, onCustomise: onCustomiseTools,
                    onHide: onHideKeyboard, onSave: onSave
                )
            } else {
                JarvisNoteActionBar(
                    copy: copy, noteTitle: noteTitle, backTitle: backTitle, tools: tools, litTools: litTools,
                    isPinned: isPinned, hasBaseline: hasBaseline, closing: closing,
                    isHeld: isHeld, draftStored: draftStored, linkedCount: linkedCount,
                    showsSaveAction: showsSaveAction, isSaving: isSaving, isSaveDisabled: isSaveDisabled,
                    confirmingDiscard: $confirmingDiscard, confirmingDelete: $confirmingDelete,
                    onClose: onClose, onTool: onTool, onCustomiseTools: onCustomiseTools,
                    onTogglePin: onTogglePin, onFind: onFind, onLinkedNotes: onLinkedNotes,
                    onRename: onRename, onMove: onMove, onDuplicate: onDuplicate,
                    onProperties: onProperties, onRetryRefused: onRetryRefused,
                    onDiscard: onDiscard, onDelete: onDelete, onSave: onSave
                )
            }
        }
        // Solid surface (matching `JarvisNotesArea+Chrome`), so body text scrolling beneath the open-note action,
        // keyboard and find bars cannot be read through the tools in light or dark themes.
        .environment(\.jarvisFloatingBarOpaque, true)
    }
}

/// The keyboard-down open-note footer: floating Back on the left beside the single solid floating bar holding the
/// scrolling formatting strip, Pin and More, plus an optional explicit Save button when an explicit-save route has
/// unsaved edits.
struct JarvisNoteActionBar: View {
    let copy: JarvisNotesCopy
    let noteTitle: String
    let backTitle: String
    let tools: JarvisNoteToolLayout
    let litTools: Set<JarvisNoteTool>
    let isPinned: Bool
    let hasBaseline: Bool
    let closing: Bool
    let isHeld: Bool
    let draftStored: Bool
    var linkedCount: Int?
    var showsSaveAction = false
    var isSaving = false
    var isSaveDisabled = false
    @Binding var confirmingDiscard: Bool
    @Binding var confirmingDelete: Bool
    let onClose: () -> Void
    let onTool: (JarvisNoteTool) -> Void
    let onCustomiseTools: () -> Void
    let onTogglePin: () -> Void
    let onFind: () -> Void
    var onLinkedNotes: (() -> Void)?
    let onRename: () -> Void
    let onMove: () -> Void
    var onDuplicate: (() -> Void)?
    let onProperties: () -> Void
    let onRetryRefused: () -> Void
    let onDiscard: () -> Void
    let onDelete: () -> Void
    var onSave: (() -> Void)?
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .center, spacing: theme.spacing.small) {
            JarvisIconButton(
                title: backTitle, systemImage: "chevron.left", identifier: "note.back",
                isDisabled: closing, isFloating: true, action: onClose
            )
            HStack(spacing: 0) {
                JarvisNoteToolStrip(
                    layout: tools, lit: litTools, onTool: onTool, onCustomise: onCustomiseTools
                )
                JarvisFloatingBarSeparator()
                HStack(spacing: 0) {
                    JarvisFloatingBarButton(
                        title: isPinned ? copy.unpin : copy.pin,
                        systemImage: isPinned ? "pin.fill" : "pin",
                        isExpanded: isPinned,
                        isDisabled: !hasBaseline,
                        identifier: "note.pin",
                        action: onTogglePin
                    )
                    JarvisNoteMoreMenu(
                        copy: copy, noteTitle: noteTitle, hasBaseline: hasBaseline,
                        isHeld: isHeld, draftStored: draftStored, linkedCount: linkedCount,
                        showsSaveAction: showsSaveAction, isSaving: isSaving, isSaveDisabled: isSaveDisabled,
                        confirmingDiscard: $confirmingDiscard, confirmingDelete: $confirmingDelete,
                        onFind: onFind, onLinkedNotes: onLinkedNotes, onRename: onRename,
                        onMove: onMove, onDuplicate: onDuplicate, onProperties: onProperties,
                        onRetryRefused: onRetryRefused, onDiscard: onDiscard, onDelete: onDelete,
                        onSave: onSave
                    )
                }
                .padding(.trailing, NoteSpace.s1)
            }
            .environment(\.jarvisInsideFloatingSurface, true)
            .frame(maxWidth: .infinity, minHeight: JarvisShellMetrics.floatingBarHeight)
            .clipShape(Capsule())
            .background { JarvisFloatingBarChrome() }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("note.toolbar")
            if showsSaveAction, let onSave {
                JarvisIconButton(
                    title: copy.save, systemImage: JarvisNoteGlyph.selected, identifier: "sheet.confirm",
                    isBusy: isSaving, isDisabled: isSaveDisabled, isPrimary: true, isFloating: true,
                    action: onSave
                )
            }
        }
        .padding(.horizontal, NoteSpace.s3)
        .padding(.bottom, theme.spacing.small)
    }
}

/// The open-note More menu and its anchored discard/delete confirmation dialogs inside the bottom bar.
struct JarvisNoteMoreMenu: View {
    let copy: JarvisNotesCopy
    let noteTitle: String
    let hasBaseline: Bool
    let isHeld: Bool
    let draftStored: Bool
    var linkedCount: Int?
    var showsSaveAction = false
    var isSaving = false
    var isSaveDisabled = false
    @Binding var confirmingDiscard: Bool
    @Binding var confirmingDelete: Bool
    let onFind: () -> Void
    var onLinkedNotes: (() -> Void)?
    let onRename: () -> Void
    let onMove: () -> Void
    var onDuplicate: (() -> Void)?
    let onProperties: () -> Void
    let onRetryRefused: () -> Void
    let onDiscard: () -> Void
    let onDelete: () -> Void
    var onSave: (() -> Void)?
    @Environment(\.jarvisDesign) private var design

    private var linkedNotesLabel: String {
        if let linkedCount { return "\(copy[.linkedNotes]) (\(linkedCount))" }
        return copy[.linkedNotes]
    }

    var body: some View {
        let palette = design.palette
        Menu {
            if showsSaveAction, let onSave {
                Button(action: onSave) { Label(copy.save, systemImage: JarvisNoteGlyph.selected) }
                    .disabled(isSaving || isSaveDisabled)
                    .accessibilityIdentifier("note.more.save")
            }
            Button(action: onFind) { Label(copy.findInNote, systemImage: "magnifyingglass") }
            if let onLinkedNotes {
                Button(action: onLinkedNotes) { Label(linkedNotesLabel, systemImage: "link") }
                    .disabled(!hasBaseline)
                    .accessibilityIdentifier("note.more.links")
            }
            Button(action: onRename) { Label(copy.rename, systemImage: "pencil") }
            Button(action: onMove) { Label(copy.moveToFolder, systemImage: "folder") }
                .disabled(!hasBaseline)
            if let onDuplicate {
                Button(action: onDuplicate) { Label(copy.duplicate, systemImage: "plus.square.on.square") }
                    .disabled(!hasBaseline)
            }
            Button(action: onProperties) { Label(copy.properties, systemImage: "info.circle") }
            if isHeld {
                // Stays here after the toast is gone: the refused text is sent again only when the owner asks.
                Button(action: onRetryRefused) { Label(copy.saveAgain, systemImage: "arrow.clockwise") }
                    .accessibilityIdentifier("note.retryRefused")
            }
            if draftStored {
                Button(role: .destructive) { confirmingDiscard = true } label: {
                    Label(copy.discardChanges, systemImage: "arrow.uturn.backward")
                }
            }
            Divider()
            Button(role: .destructive) { confirmingDelete = true } label: {
                Label(copy.deleteAction, systemImage: "trash")
            }
            .disabled(!hasBaseline)
        } label: {
            Image(systemName: JarvisNoteGlyph.more)
                .font(JarvisFont.font(size: 15, weight: .regular))
                .foregroundStyle(palette.inkMuted)
                .padding(.horizontal, NoteSpace.s3)
                .frame(minWidth: NoteSize.touch, minHeight: NoteSize.control)
                .frame(minHeight: JarvisShellMetrics.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copy[.more])
        .accessibilityIdentifier("note.more")
        // On the menu in the bar at the bottom, so its choices open by it. On the whole page they could open at the
        // top of the screen (build 188).
        .confirmationDialog(copy.discardChangesTitle, isPresented: $confirmingDiscard, titleVisibility: .visible) {
            Button(copy.discardChanges, role: .destructive, action: onDiscard)
            Button(copy.cancel, role: .cancel) {}
        } message: {
            Text(copy.discardChangesMessage)
        }
        .confirmationDialog(copy[.deleteNoteTitle], isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button(copy[.deleteNote], role: .destructive, action: onDelete)
            Button(copy.cancel, role: .cancel) {}
        } message: {
            Text("\(noteTitle)\n\(copy[.deleteNoteMessage])")
        }
    }
}
