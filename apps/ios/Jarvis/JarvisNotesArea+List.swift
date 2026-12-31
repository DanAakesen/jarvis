import Foundation
import JarvisCore
import SwiftUI

/// A pinned note drawn as a tile at the top of the Notes list.
struct JarvisPinnedTileItem: Identifiable {
    let path: String
    let title: String
    var id: String { path }
}

/// A short message with an optional action, shown above the floating bar for a few seconds (Deleted + Undo).
struct JarvisNotesToast: Identifiable {
    let id = UUID()
    let text: String
    var actionTitle: String?
    var action: (() -> Void)?
}

/// The Notes list: pinned notes as the same tiles as Home, then the folders of this level, then the notes directly in it
/// (at the top, the notes at the vault root) in groups with counts, rows in a panel with a swipe for Pin and Delete, and
/// a round button for a new note. A folder opens in place; the bar at the bottom goes back up (build 191, replacing the
/// folder chips). The list comes from the knowledge graph's notes (the one read that lists every note with its folder
/// and last change) and falls back to the folders read so far. Browsing never moves or writes a file.
extension JarvisNotesArea {
    var listNotes: [VaultNoteSummary] {
        var rows: [VaultNoteSummary]
        if let graph {
            rows = graph.nodes.map {
                VaultNoteSummary(path: $0.path, title: $0.title, folder: $0.folder, directory: $0.directory, updatedAt: $0.updatedAt)
            }
        } else {
            rows = directoryNotes.values.flatMap { $0 }
        }
        let known = Set(rows.map(\.path))
        rows += pinnedSummaries.values.filter { !known.contains($0.path) }
        return rows
    }

    /// The folders and notes of the open level. Manual sort keeps the owner's folder order; otherwise by name.
    private func browseLevel(_ notes: [VaultNoteSummary]) -> (folders: [JarvisNoteFolderTarget], notes: [VaultNoteSummary]) {
        var level = JarvisNotesGrouping.level(selectedFolder, notes: notes, directories: tree?.directories ?? [])
        if noteSort == .manual {
            let order = Dictionary(childFolders.enumerated().map { ($0.element.path, $0.offset) }, uniquingKeysWith: { first, _ in first })
            level.folders.sort { (order[$0.path] ?? Int.max) < (order[$1.path] ?? Int.max) }
        }
        return level
    }

    /// The pinned notes in the owner's pin order, drawn as tiles at the top of the list.
    private func pinnedTiles(_ notes: [VaultNoteSummary]) -> [JarvisPinnedTileItem] {
        guard !pinnedPaths.isEmpty else { return [] }
        let known = Dictionary(notes.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
        return pinnedPaths.map { path in
            let title = (known[path] ?? pinnedSummaries[path])?.title ?? ""
            return JarvisPinnedTileItem(path: path, title: title.isEmpty ? JarvisNoteTitle.fileTitle(path: path) : title)
        }
    }

    private var isOffline: Bool { loadError == copy.offline }

    var notesListPage: some View {
        let notes = listNotes
        let level = browseLevel(notes)
        let atRoot = selectedFolder.isEmpty
        let tiles = atRoot ? pinnedTiles(notes) : []
        let tiled = Set(tiles.map(\.path))
        // At the top the pinned notes are tiles, so their rows are not repeated below them.
        let groups = JarvisNotesGrouping.groups(
            notes: level.notes.filter { !tiled.contains($0.path) }, pinned: atRoot ? [] : pinnedPaths, folder: "",
            sort: noteSort
        )
        let isLoading = graph == nil && directoryNotes.isEmpty && loadError == nil
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: theme.spacing.medium) {
                // Each section is its own type (#2454): as one type the list exceeded the main-thread stack guard.
                if !atRoot { folderTrail.jarvisTypeBoundary() }
                if !noteDrafts.isEmpty { draftsSection(notes).jarvisTypeBoundary() }
                if loadError != nil, !notes.isEmpty { listProblem.jarvisTypeBoundary() }
                if isLoading {
                    loadingRows.jarvisTypeBoundary()
                } else {
                    if !tiles.isEmpty { pinnedSection(tiles).jarvisTypeBoundary() }
                    if !level.folders.isEmpty { foldersSection(level.folders).jarvisTypeBoundary() }
                    if groups.isEmpty, level.folders.isEmpty, tiles.isEmpty { emptyOrFailed.jarvisTypeBoundary() }
                }
                // The groups are erased once as a list, never per group or row: each group and row keeps its own diffing.
                if !groups.isEmpty { noteGroupsSection(groups).jarvisTypeBoundary() }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(
                .bottom,
                showsNotesFloatingActions
                    ? theme.size.touchTarget + theme.spacing.small + CGFloat(NoteSpace.s6)
                    : CGFloat(NoteSpace.s6)
            )
        }
        .jarvisRememberScroll(memory.scroll, key: selectedFolder, ready: graph != nil || directoryNotes[selectedFolder] != nil)
        .refreshable { await loadSelectedTab(force: true) }
        .task(id: "\(selectedFolder)|\(graph == nil && failedReads.contains(.graph))") { await loadFallbackDirectories() }
        .accessibilityIdentifier("notes.scroll")
    }

    private func noteGroupsSection(_ groups: [JarvisNoteGroup]) -> some View {
        LazyVStack(alignment: .leading, spacing: theme.spacing.medium) {
            ForEach(groups) { group in
                VStack(alignment: .leading, spacing: 6) {
                    JarvisGroupHeading(title: copy.groupTitle(group.kind), count: group.notes.count)
                    JarvisPanel(isFlush: true) {
                        ForEach(Array(group.notes.enumerated()), id: \.element.id) { index, note in
                            listRow(note, isPinned: group.kind == .pinned, isLast: index == group.notes.count - 1)
                        }
                    }
                }
                .jarvisStale(loadError != nil && !isOffline)
            }
        }
    }

    // MARK: Pinned and folders

    /// Where the open folder sits, as passive text; going back up is in the bar at the bottom.
    private var folderTrail: some View {
        HStack(spacing: 6) {
            JarvisIcon(.folder).font(JarvisFont.font(size: 12, weight: .medium))
            Text(selectedFolder.split(separator: "/").joined(separator: " / "))
                .font(JarvisFont.font(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.head)
        }
        .foregroundStyle(design.palette.inkMuted)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("notes.folder.trail")
    }

    /// The same tiles as Pinned notes on Home: hold for Unpin and Delete (Delete offers Undo here).
    private func pinnedSection(_ tiles: [JarvisPinnedTileItem]) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisGroupHeading(title: copy.groupTitle(.pinned), count: tiles.count)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing.small),
                                     count: libraryTypeSize.isAccessibilitySize ? 1 : 2), spacing: theme.spacing.small) {
                ForEach(tiles) { tile in
                    let location = JarvisNoteTitle.location(path: tile.path)
                    let locationLabel = location.isEmpty ? copy.vaultRoot : location
                    let busy = openingNotePaths.contains(tile.path)
                    Button { Task { await openNote(path: tile.path) } } label: {
                        JarvisPinnedNoteTile(title: tile.title, location: locationLabel,
                                             opening: busy)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("\(tile.title), \(locationLabel)")
                    .accessibilityIdentifier("notes.pin." + tile.path)
                    .jarvisDashboardSurface()
                    .jarvisPinnedNoteMenu(copy: copy, onUnpin: {
                        Task { await setPinned(tile.path, pinned: false) }
                    }, onDelete: {
                        Task { await deleteNoteWithUndo(path: tile.path) }
                    })
                    .disabled(busy)
                }
            }
        }
    }

    /// The folders of this level, each opening in place, with the notes in it and below it.
    private func foldersSection(_ folders: [JarvisNoteFolderTarget]) -> some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: 6) {
            JarvisGroupHeading(title: copy.foldersTitle, count: folders.count)
            JarvisPanel(isFlush: true) {
                ForEach(Array(folders.enumerated()), id: \.element.id) { index, folder in
                    VStack(spacing: 0) {
                        JarvisRowButton(identifier: "notes.folder." + folder.path, action: { selectedFolder = folder.path }) {
                            HStack(spacing: NoteSpace.s3) {
                                JarvisIcon(.folder).font(JarvisFont.font(size: 14, weight: .medium))
                                    .foregroundStyle(palette.inkMuted)
                                Text(folder.name)
                                    .font(JarvisFont.font(size: 14, weight: .semibold))
                                    .foregroundStyle(palette.ink).lineLimit(1)
                                Spacer(minLength: 0)
                                Text(folder.count.formatted())
                                    .font(JarvisFont.font(size: 12)).monospacedDigit().foregroundStyle(palette.inkFaint)
                                JarvisIcon(.chevronForward).font(JarvisFont.font(size: 11, weight: .semibold))
                                    .foregroundStyle(palette.inkFaint).accessibilityHidden(true)
                            }
                            .padding(.vertical, NoteSpace.s3).padding(.horizontal, NoteSpace.s3)
                        }
                        .accessibilityLabel(folder.name)
                        .accessibilityValue(copy.folderNoteCount(folder.count))
                        if index < folders.count - 1 { JarvisDivider() }
                    }
                }
            }
        }
        .jarvisStale(loadError != nil && !isOffline)
    }

    // MARK: Drafts

    /// One line saying how many changes are waiting, and the drafts that have no row in the list: notes that exist only
    /// as a draft so far, and edits of a note the list does not show (deleted elsewhere). A note that is in the list
    /// carries its own mark.
    private func draftsSection(_ notes: [VaultNoteSummary]) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            JarvisStatusBanner(systemImage: "clock.arrow.circlepath", title: copy.changesWaiting(noteDrafts.count))
            let listed = Set(notes.map(\.path))
            let listLoaded = graph != nil || !directoryNotes.isEmpty
            let fresh = noteDrafts.filter { $0.isNew || (!listed.contains($0.key) && (listLoaded || $0.needsOwner)) }
            if !fresh.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    JarvisGroupHeading(title: copy.newNoteDraftsTitle, count: fresh.count)
                    JarvisPanel(isFlush: true) {
                        ForEach(Array(fresh.enumerated()), id: \.element.id) { index, record in
                            draftRow(record, isLast: index == fresh.count - 1)
                        }
                    }
                }
            }
        }
    }

    private func draftRow(_ record: JarvisDraftRecord, isLast: Bool) -> some View {
        let palette = design.palette
        let saved = record.body(JarvisNoteDraftBody.self)
        let typed = saved?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let firstLine = saved?.content.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        let title: String
        if record.isNew {
            title = typed.isEmpty ? (firstLine.isEmpty ? copy.untitled : firstLine) : typed
        } else {
            title = JarvisNoteTitle.title(content: saved?.content ?? "", path: record.key)
        }
        let discard = JarvisSwipeAction(
            id: "notes.draft.\(record.key).discard", title: copy.discardDraft, systemImage: "arrow.uturn.backward",
            isDestructive: true
        ) { discardingDraft = record }
        return VStack(spacing: 0) {
            JarvisRowButton(identifier: "notes.draft.\(record.key)", action: { openDraft(record) }) {
                HStack(spacing: 6) {
                    Text(title)
                        .font(JarvisFont.font(size: 14, weight: .semibold))
                        .foregroundStyle(palette.ink).lineLimit(1)
                    JarvisInlineTag(title: record.needsOwner ? copy.draftNeedsYou : copy.waitingToBeSent, isAccent: true)
                    Spacer(minLength: 0)
                }
                .padding(.vertical, NoteSpace.s3).padding(.horizontal, NoteSpace.s3)
            }
            .accessibilityLabel(title)
            .jarvisSwipeRow(trailing: [discard], isEnabled: true)
            if !isLast { JarvisDivider() }
        }
    }

    // MARK: Rows

    private func listRow(_ note: VaultNoteSummary, isPinned: Bool, isLast: Bool) -> some View {
        let palette = design.palette
        let meta = [JarvisNotesGrouping.location(note), JarvisNotesGrouping.stamp(note.updatedAt)]
            .compactMap { $0 }.joined(separator: " \u{00B7} ")
        let busy = openingNotePaths.contains(note.path)
        let hasDraft = noteDrafts.contains { !$0.isNew && $0.key == note.path }
        let needsOwner = noteDrafts.contains { !$0.isNew && $0.key == note.path && $0.needsOwner }
        var actions = [
            JarvisSwipeAction(id: "notes.note.\(note.path).pin", title: isPinned ? copy.unpin : copy.pin,
                              systemImage: isPinned ? "pin.slash" : "pin") {
                Task { await setPinned(note.path, pinned: !isPinned) }
            },
            JarvisSwipeAction(id: "notes.note.\(note.path).delete", title: copy.deleteAction, systemImage: "trash",
                              isDestructive: true) {
                Task { await deleteNoteWithUndo(path: note.path) }
            },
        ]
        if hasDraft {
            actions.insert(JarvisSwipeAction(id: "notes.note.\(note.path).discardDraft", title: copy.discardDraft,
                                             systemImage: "arrow.uturn.backward", isDestructive: true) {
                discardingDraft = noteDrafts.first { !$0.isNew && $0.key == note.path }
            }, at: 0)
        }
        return VStack(spacing: 0) {
            JarvisRowButton(identifier: "notes.note.\(note.path)", action: { Task { await openNote(path: note.path) } }) {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(note.title.isEmpty ? copy.untitled : note.title)
                            .font(JarvisFont.font(size: 14, weight: .semibold))
                            .foregroundStyle(palette.ink).lineLimit(1)
                        if isPinned {
                            Image(systemName: JarvisNoteGlyph.pin).font(JarvisFont.font(size: 10, weight: .medium))
                                .foregroundStyle(palette.accentInk).accessibilityHidden(true)
                        }
                        if hasDraft {
                            JarvisInlineTag(title: needsOwner ? copy.draftNeedsYou : copy.waitingToBeSent, isAccent: true)
                        }
                    }
                    Text(meta).font(JarvisFont.font(size: 11.5)).foregroundStyle(palette.inkFaint).lineLimit(1)
                }
                .padding(.top, NoteSpace.s2).padding(.bottom, NoteSpace.s3).padding(.horizontal, NoteSpace.s3)
            }
            .accessibilityLabel(note.title)
            .accessibilityValue(meta)
            .disabled(busy)
            .jarvisSwipeRow(trailing: actions, isEnabled: !busy)
            if !isLast { JarvisDivider() }
        }
    }

    // MARK: States

    private var loadingRows: some View {
        JarvisPanel(isFlush: true) {
            ForEach(0..<4, id: \.self) { _ in
                VStack(alignment: .leading, spacing: 6) {
                    JarvisSkeletonLine(width: 180, height: 13)
                    JarvisSkeletonLine(width: 110, height: 10)
                }
                .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
            }
        }
        .accessibilityLabel(copy.loading)
    }

    @ViewBuilder
    private var emptyOrFailed: some View {
        if let loadError {
            JarvisPanel(isFlush: true) {
                JarvisFailureNotice(
                    title: loadError, message: isOffline ? copy.offlineMessage : nil,
                    actionTitle: loadRetryUnavailable ? nil : copy.retry, action: { refreshCurrent() }
                )
            }
        } else {
            JarvisPanel(isFlush: true) {
                JarvisEmptyState(
                    title: selectedFolder.isEmpty ? copy.emptyListTitle : copy.emptyFolderTitle(selectedFolder),
                    message: copy.emptyListMessage, actionTitle: copy.newNoteAction, actionImage: "plus",
                    action: { startNewNote() }
                )
            }
            .accessibilityIdentifier("notes.empty")
        }
    }

    /// The list stays on screen, dimmed when a refresh failed, with only the failed part saying so.
    @ViewBuilder
    private var listProblem: some View {
        if isOffline {
            JarvisStatusBanner(systemImage: "wifi.slash", title: copy.offlineTitle, message: copy.offlineMessage)
        } else if let loadError {
            JarvisPanel(isFlush: true) {
                JarvisFailureNotice(
                    title: copy.refreshFailedTitle,
                    message: (loadError.hasSuffix(".") ? loadError : loadError + ".") + " " + copy.refreshFailedMessage,
                    actionTitle: loadRetryUnavailable ? nil : copy.retry, action: { refreshCurrent() }
                )
            }
        }
    }

    // MARK: New note, toast and delete with undo

    /// The shared floating plus: the same size and surface as the plus on Factory, Calendar and Tasks.
    var newNoteButton: some View {
        JarvisIconButton(
            title: copy.newNote, systemImage: JarvisNoteGlyph.add, identifier: "notes.plus",
            isDisabled: client == nil || signInUnavailable, isPrimary: true, isFloating: true
        ) { startNewNote() }
    }

    func startNewNote() {
        guard client != nil else { return }
        newNoteDraft = nil
        newNoteFolder = selectedFolder
        newNotePresented = true
    }

    /// The list normally comes from the graph. When that read failed, the notes of every folder under the chosen chip
    /// are read one by one so subfolder notes still show up.
    func loadFallbackDirectories() async {
        guard graph == nil, failedReads.contains(.graph) else { return }
        let wanted = (tree?.directories ?? []).filter {
            selectedFolder.isEmpty || $0 == selectedFolder || $0.hasPrefix(selectedFolder + "/")
        }
        for directory in wanted where directoryNotes[directory] == nil {
            guard !Task.isCancelled else { return }
            await loadDirectory(directory, offset: 0)
        }
    }

    /// The open note, for an existing note or a new one. Delete leaves the page, then offers Undo here on the list.
    func notePage(client: JarvisNotesClient, initial: VaultNote?, startFolder: String?, draft: JarvisDraftRecord? = nil) -> some View {
        JarvisNotePageView(
            client: client, copy: copy, initial: initial, startFolder: startFolder ?? "", graph: graph,
            folders: JarvisNotesGrouping.moveTargets(notes: listNotes, directories: tree?.directories ?? []),
            draft: draft,
            onChanged: { refreshVersion += 1 },
            onDeleted: { path, content, wasPinned in
                Task {
                    await noteDeleted(path)
                    showToast(copy.deletedToast, actionTitle: copy.undo) {
                        Task { await restoreNote(path: path, content: content, wasPinned: wasPinned) }
                    }
                }
            },
            onOpen: { path in Task { await openNote(path: path) } }
        )
    }

    @ViewBuilder
    var toastOverlay: some View {
        if let toast {
            JarvisToast(text: toast.text, actionTitle: toast.actionTitle, action: toast.action.map { action in
                { self.toast = nil; action() }
            })
            .padding(.horizontal, theme.spacing.large)
            .padding(
                .bottom,
                // A shown call dock already stands above the floating buttons.
                showsNotesFloatingActions && shell?.callDockTop == nil
                    ? theme.size.touchTarget + theme.spacing.small + CGFloat(NoteSpace.s2)
                    : CGFloat(NoteSpace.s2)
            )
            .transition(.opacity)
            .task(id: toast.id) {
                try? await Task.sleep(for: .seconds(6))
                if !Task.isCancelled, self.toast?.id == toast.id { self.toast = nil }
            }
        }
    }

    func showToast(_ text: String, actionTitle: String? = nil, action: (() -> Void)? = nil) {
        toast = JarvisNotesToast(text: text, actionTitle: actionTitle, action: action)
    }

    /// Delete reads the note's current version, removes it, and offers Undo, which writes the same text back.
    func deleteNoteWithUndo(path: String) async {
        guard let client, openingNotePaths.insert(path).inserted else { return }
        defer { _ = openingNotePaths.remove(path) }
        do {
            let note = try await client.readNote(path: path)
            let wasPinned = pinnedPaths.contains(note.path)
            try await client.deleteNote(path: note.path, sha: note.sha)
            await noteDeleted(note.path)
            showToast(copy.deletedToast, actionTitle: copy.undo) {
                Task { await restoreNote(path: note.path, content: note.content, wasPinned: wasPinned) }
            }
        } catch {
            guard !Task.isCancelled else { return }
            notice = message(for: error)
            noticePresented = true
            refreshVersion += 1
        }
    }

    /// Undo writes the same text back and puts the pin back where the note had one.
    func restoreNote(path: String, content: String, wasPinned: Bool) async {
        guard let client else { return }
        do {
            _ = try await client.createNote(path: path, content: content)
            await JarvisAppCache.invalidateAll(.notes)
            if wasPinned { await setPinned(path, pinned: true) }
            refreshVersion += 1
        } catch {
            notice = message(for: error)
            noticePresented = true
        }
    }
}
