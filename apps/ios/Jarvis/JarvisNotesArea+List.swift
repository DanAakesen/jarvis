import Foundation
import JarvisCore
import SwiftUI

/// A short message with an optional action, shown above the floating bar for a few seconds (Deleted + Undo).
struct JarvisNotesToast: Identifiable {
    let id = UUID()
    let text: String
    var actionTitle: String?
    var action: (() -> Void)?
}

/// The Notes list as drawn in ScreenPhoneNotes: folder chips, groups with counts, rows in a panel with a swipe for Pin
/// and Delete, and a round button for a new note. The list comes from the knowledge graph's notes (the one read that
/// lists every note with its folder and last change) and falls back to the folders read so far.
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

    private var folderNames: [(name: String, count: Int)] {
        let counted = JarvisNotesGrouping.folderCounts(listNotes)
        let seen = Set(counted.map(\.name))
        let empty = Set((tree?.directories ?? []).compactMap { $0.split(separator: "/").first.map(String.init) })
            .subtracting(seen).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
        return counted + empty.map { (name: $0, count: 0) }
    }

    private var isOffline: Bool { loadError == copy.offline }

    var notesListPage: some View {
        let notes = listNotes
        let groups = JarvisNotesGrouping.groups(notes: notes, pinned: pinnedPaths, folder: selectedFolder, sort: noteSort)
        let isLoading = graph == nil && directoryNotes.isEmpty && loadError == nil
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: theme.spacing.medium) {
                folderChips
                if !noteDrafts.isEmpty { draftsSection }
                if loadError != nil, !notes.isEmpty { listProblem }
                if isLoading {
                    loadingRows
                } else if groups.isEmpty {
                    emptyOrFailed
                }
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
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, NoteSpace.s8 + NoteSpace.s7)
        }
        .refreshable { await loadSelectedTab(force: true) }
        .task(id: "\(selectedFolder)|\(graph == nil && failedReads.contains(.graph))") { await loadFallbackDirectories() }
        .accessibilityIdentifier("notes.scroll")
        .overlay(alignment: .bottomTrailing) {
            if !keyboard.isVisible { newNoteButton }
        }
    }

    // MARK: Chips

    private var folderChips: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                JarvisChip(title: copy.allNotes, isOn: selectedFolder.isEmpty, identifier: "notes.chip.all") {
                    selectedFolder = ""
                }
                ForEach(folderNames, id: \.name) { folder in
                    JarvisChip(title: folder.name, systemImage: "folder", isOn: selectedFolder == folder.name,
                               identifier: "notes.chip." + folder.name) {
                        selectedFolder = folder.name
                    }
                }
            }
            .padding(.horizontal, NoteSpace.half)
        }
        .scrollIndicators(.hidden)
    }

    // MARK: Drafts

    /// One line saying how many changes are waiting, and the drafts that have no row in the list: notes that exist only
    /// as a draft so far, and edits of a note the list does not show (deleted elsewhere). A note that is in the list
    /// carries its own mark.
    @ViewBuilder
    private var draftsSection: some View {
        JarvisStatusBanner(systemImage: "clock.arrow.circlepath", title: copy.changesWaiting(noteDrafts.count))
        let listed = Set(listNotes.map(\.path))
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

    private var newNoteButton: some View {
        let palette = design.palette
        return Button { startNewNote() } label: {
            Image(systemName: JarvisNoteGlyph.add)
                .font(JarvisFont.font(size: 20, weight: .semibold))
                .foregroundStyle(palette.onAccent)
                .frame(width: NoteSpace.s8, height: NoteSpace.s8)
                .background(palette.accent, in: Circle())
                .shadow(color: palette.shadowFloat, radius: 12, y: 6)
                .frame(width: JarvisShellMetrics.touch + 4, height: JarvisShellMetrics.touch + 4)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(client == nil || signInUnavailable)
        .padding(.trailing, NoteSpace.s4)
        .padding(.bottom, NoteSpace.s2)
        .accessibilityLabel(copy.newNote)
        .accessibilityIdentifier("notes.plus")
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
            .padding(.bottom, NoteSpace.s2)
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
