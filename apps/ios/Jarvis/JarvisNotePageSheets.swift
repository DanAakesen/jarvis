import Foundation
import JarvisCore
import SwiftUI

/// A sheet's title row: the heading and the close button.
private struct JarvisNoteSheetHeader: View {
    let title: String
    let closeTitle: String
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack {
            Text(title).jarvisType(.heading).foregroundStyle(design.palette.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            JarvisSheetCloseButton(title: closeTitle, action: onClose)
        }
    }
}

/// Move to folder (ScreenPhoneNoteOpen): every folder, subfolders indented, with how many notes each holds, the
/// current one ticked, and New folder. Choosing one moves the note at once; choosing the current one does nothing.
struct JarvisNoteMoveSheet: View {
    let copy: JarvisNotesCopy
    let folders: [JarvisNoteFolderTarget]
    let current: String
    let onMove: (String) -> Void
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design
    @State private var creating = false
    @State private var newName = ""

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 12) {
            JarvisNoteSheetHeader(title: copy.moveToFolder, closeTitle: copy.cancel, onClose: onClose)
            ScrollView {
                JarvisPanel(isFlush: true) {
                    ForEach(folders) { folder in
                        row(folder, isCurrent: folder.path == current)
                        JarvisDivider()
                    }
                    JarvisRowButton(identifier: "note.move.new", action: { creating = true }) {
                        HStack(spacing: 10) {
                            Image(systemName: JarvisNoteGlyph.newFolder)
                                .font(JarvisFont.font(size: 15, weight: .regular)).foregroundStyle(palette.accentInk)
                                .accessibilityHidden(true)
                            Text(copy.newFolderRow)
                                .font(JarvisFont.font(size: 14, weight: .semibold)).foregroundStyle(palette.accentInk)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
                    }
                }
            }
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("note.move.sheet")
        .alert(copy.newFolderRow, isPresented: $creating) {
            TextField(copy.newFolderRow, text: $newName)
            Button(copy.cancel, role: .cancel) { newName = "" }
            Button(copy.done) {
                let name = newName.trimmingCharacters(in: .whitespacesAndNewlines)
                newName = ""
                if !name.isEmpty, JarvisNotesLogic.validFolder(name) { onMove(name) }
            }
        }
    }

    private func row(_ folder: JarvisNoteFolderTarget, isCurrent: Bool) -> some View {
        let palette = design.palette
        return JarvisRowButton(identifier: "note.move." + folder.path, action: { onMove(folder.path) }) {
            HStack(spacing: 10) {
                Image(systemName: JarvisNoteGlyph.folder)
                    .font(JarvisFont.font(size: 15, weight: .regular)).foregroundStyle(palette.inkMuted)
                    .accessibilityHidden(true)
                Text(folder.name).font(JarvisFont.font(size: 14, weight: .semibold)).foregroundStyle(palette.ink)
                Spacer(minLength: 8)
                Text("\(folder.count)").font(JarvisFont.font(size: 12.5)).foregroundStyle(palette.inkFaint)
                if isCurrent {
                    Image(systemName: JarvisNoteGlyph.selected)
                        .font(JarvisFont.font(size: 13, weight: .semibold)).foregroundStyle(palette.accentInk)
                        .accessibilityHidden(true)
                }
            }
            .padding(.leading, NoteSpace.s4 * CGFloat(folder.depth))
            .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        }
        .accessibilityValue(isCurrent ? "Current folder" : "")
    }
}

struct JarvisNotePropertiesInfo {
    let folder: String
    let file: String?
    /// Nil when the vault does not know when the note was made: the row is left out, never guessed.
    let created: String?
    let edited: String?
    let size: String
    let tags: [String]
    let linksTo: [String]
    let linkedFrom: [String]
    let graphKnown: Bool
}

/// Properties: what the note is made of. Nothing is edited here. A tag opens the notes that carry it. When the vault
/// does not know when the note was made, there is no Created row rather than a guess.
struct JarvisNotePropertiesSheet: View {
    let copy: JarvisNotesCopy
    let info: JarvisNotePropertiesInfo
    var onTag: (String) -> Void = { _ in }
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            JarvisNoteSheetHeader(title: copy.properties, closeTitle: copy.done, onClose: onClose)
            ScrollView {
                JarvisPanel(isFlush: true) {
                    line("Folder", info.folder)
                    JarvisDivider()
                    line("File", info.file ?? copy.untitled)
                    JarvisDivider()
                    if let created = info.created {
                        line("Created", created)
                        JarvisDivider()
                    }
                    line("Edited", info.edited)
                    JarvisDivider()
                    line("Size", info.size)
                    JarvisDivider()
                    tagsLine
                    JarvisDivider()
                    line("Links to", links(info.linksTo))
                    JarvisDivider()
                    line("Linked from", links(info.linkedFrom))
                }
            }
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("note.properties.sheet")
    }

    @ViewBuilder
    private var tagsLine: some View {
        if info.tags.isEmpty {
            line("Tags", "None")
        } else {
            HStack(alignment: .center, spacing: NoteSpace.s3) {
                Text("Tags").font(JarvisFont.font(size: 13)).foregroundStyle(design.palette.inkMuted)
                Spacer(minLength: NoteSpace.s2)
                ScrollView(.horizontal) {
                    HStack(spacing: NoteSpace.s2) {
                        ForEach(info.tags, id: \.self) { tag in
                            JarvisChip(title: "#" + tag, isLarge: false, identifier: "note.properties.tag." + tag) {
                                onTag(tag)
                            }
                        }
                    }
                }
                .scrollIndicators(.hidden)
                .defaultScrollAnchor(.trailing)
            }
            .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s2)
        }
    }

    private func links(_ titles: [String]) -> String? {
        guard info.graphKnown else { return nil }
        return titles.isEmpty ? "None" : titles.joined(separator: ", ")
    }

    private func line(_ name: String, _ value: String?) -> some View {
        let palette = design.palette
        return HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(name).font(JarvisFont.font(size: 13)).foregroundStyle(palette.inkMuted)
            Spacer(minLength: 8)
            Text(value ?? copy.notUnavailable)
                .font(JarvisFont.font(size: 13.5)).foregroundStyle(value == nil ? palette.inkFaint : palette.ink)
                .multilineTextAlignment(.trailing)
        }
        .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        .accessibilityElement(children: .combine)
    }
}

/// Attach: the four ways the design offers, shown as they are until the vault can store a file from the app. Nothing
/// is attached and nothing is faked.
struct JarvisNoteAttachSheet: View {
    let copy: JarvisNotesCopy
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 12) {
            JarvisNoteSheetHeader(title: "Attach", closeTitle: copy.done, onClose: onClose)
            JarvisStatusBanner(
                systemImage: "paperclip", title: copy.attachUnavailableTitle, message: copy.attachUnavailableMessage
            )
            JarvisPanel(isFlush: true) {
                ForEach(Array(options.enumerated()), id: \.offset) { index, option in
                    HStack(spacing: 10) {
                        Image(systemName: option.image)
                            .font(JarvisFont.font(size: 15, weight: .regular)).foregroundStyle(palette.inkFaint)
                            .accessibilityHidden(true)
                        Text(option.title).font(JarvisFont.font(size: 14)).foregroundStyle(palette.inkFaint)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
                    .accessibilityElement(children: .combine)
                    .accessibilityHint(copy.notUnavailable)
                    if index < options.count - 1 { JarvisDivider() }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium], dragIndicator: .visible)
        .accessibilityIdentifier("note.attach.sheet")
    }

    private var options: [(title: String, image: String)] {
        [("Photo library", "photo.on.rectangle"), ("Take a photo", "camera"),
         ("Scan a document", "doc.viewfinder"), ("Choose a file", "folder")]
    }
}

/// Link to a note and Embed a note: the notes of the knowledge graph, filtered as you type. The pick writes
/// `[[note]]` or `![[note]]` at the caret.
struct JarvisNoteLinkPickerSheet: View {
    let copy: JarvisNotesCopy
    let graph: KnowledgeGraph?
    let embed: Bool
    let excluding: String?
    let onPick: (String) -> Void
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design
    @State private var query = ""

    private var nodes: [KnowledgeGraphNode] {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return (graph?.nodes ?? [])
            .filter { $0.path != excluding }
            .filter { text.isEmpty || $0.title.localizedCaseInsensitiveContains(text) || $0.path.localizedCaseInsensitiveContains(text) }
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }

    var body: some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: 12) {
            JarvisNoteSheetHeader(
                title: embed ? JarvisNoteTool.embedNote.title : JarvisNoteTool.linkNote.title,
                closeTitle: copy.cancel, onClose: onClose
            )
            HStack(spacing: 8) {
                Image(systemName: JarvisNoteGlyph.search).font(JarvisFont.font(size: 15, weight: .regular))
                    .foregroundStyle(palette.inkMuted).accessibilityHidden(true)
                TextField(copy.search, text: $query, prompt: Text(copy.search).foregroundColor(palette.inkFaint))
                    .font(JarvisFont.font(size: 15)).foregroundStyle(palette.ink).tint(palette.accent)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("note.link.search")
            }
            .padding(.horizontal, NoteSpace.s4).frame(height: NoteSize.touch)
            .background {
                Capsule().fill(palette.fillField).overlay { Capsule().strokeBorder(palette.line, lineWidth: 1) }
            }
            if graph == nil {
                JarvisStatusBanner(systemImage: "wifi.exclamationmark", title: copy[.graphUnavailable], message: nil, isBad: true)
            } else if nodes.isEmpty {
                Text(copy.linkPickerEmpty).font(JarvisFont.font(size: 13.5)).foregroundStyle(palette.inkMuted)
            } else {
                ScrollView {
                    JarvisPanel(isFlush: true) {
                        ForEach(Array(nodes.enumerated()), id: \.element.id) { index, node in
                            JarvisRowButton(identifier: "note.link." + node.path, action: { onPick(node.path) }) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(node.title).font(JarvisFont.font(size: 14, weight: .semibold))
                                        .foregroundStyle(palette.ink).lineLimit(1)
                                    Text(node.folder.isEmpty ? copy.vaultRoot : node.folder)
                                        .font(JarvisFont.font(size: 11.5)).foregroundStyle(palette.inkFaint).lineLimit(1)
                                }
                                .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            if index < nodes.count - 1 { JarvisDivider() }
                        }
                    }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("note.link.sheet")
    }
}

/// Tags: the vault's tags with how many notes carry each, most used first. Choosing one lists the notes with that tag
/// (or one nested below it); a note opens. Read-only: tags are written in the note itself.
struct JarvisNoteTagsSheet: View {
    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    var initialTag: String?
    let onOpen: (String) -> Void
    let onClose: () -> Void
    @Environment(\.jarvisDesign) private var design
    @State private var tags: VaultNoteTagList?
    @State private var selected: String?
    @State private var notes: [VaultNoteSummary]?
    @State private var failure: String?
    @State private var attempt = 0

    init(client: JarvisNotesClient, copy: JarvisNotesCopy, initialTag: String? = nil,
         onOpen: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.client = client
        self.copy = copy
        self.initialTag = initialTag
        self.onOpen = onOpen
        self.onClose = onClose
        _selected = State(initialValue: initialTag)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: NoteSpace.s3) {
            JarvisNoteSheetHeader(title: selected.map { "#" + $0 } ?? "Tags", closeTitle: copy.done, onClose: onClose)
            if selected != nil, initialTag == nil {
                JarvisLabelledButton(title: "All tags", systemImage: "chevron.left", identifier: "notes.tags.back",
                                     isCompact: true, role: .ghost) {
                    selected = nil
                    notes = nil
                    failure = nil
                }
            }
            ScrollView { content }
        }
        .padding(NoteSpace.s4)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("notes.tags.sheet")
        .task(id: "\(selected ?? "")|\(attempt)") { await load() }
    }

    @ViewBuilder
    private var content: some View {
        if let failure {
            VStack(alignment: .leading, spacing: NoteSpace.s3) {
                Text(failure).jarvisType(.body).foregroundStyle(design.palette.critical)
                JarvisLabelledButton(title: "Try again", systemImage: "arrow.clockwise", identifier: "notes.tags.retry") {
                    attempt += 1
                }
            }
        } else if let selected {
            if let notes {
                if notes.isEmpty {
                    Text("No notes carry #\(selected).").jarvisType(.body).foregroundStyle(design.palette.inkMuted)
                } else {
                    JarvisPanel(isFlush: true) {
                        ForEach(Array(notes.enumerated()), id: \.element.id) { index, note in
                            noteRow(note)
                            if index < notes.count - 1 { JarvisDivider() }
                        }
                    }
                }
            } else {
                JarvisProgressIndicator(controlSize: .small)
            }
        } else if let tags {
            if tags.tags.isEmpty {
                Text("No tags in the vault yet.").jarvisType(.body).foregroundStyle(design.palette.inkMuted)
            } else {
                JarvisPanel(isFlush: true) {
                    ForEach(Array(tags.tags.enumerated()), id: \.element.id) { index, tag in
                        tagRow(tag)
                        if index < tags.tags.count - 1 { JarvisDivider() }
                    }
                }
                if tags.truncated {
                    Text("Only the most used tags are shown.").jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
                }
            }
        } else {
            JarvisProgressIndicator(controlSize: .small)
        }
    }

    private func tagRow(_ tag: VaultNoteTag) -> some View {
        JarvisRowButton(identifier: "notes.tags." + tag.name, action: { selected = tag.name }) {
            HStack(spacing: NoteSpace.s3) {
                Text("#" + tag.name).jarvisType(.body).foregroundStyle(design.palette.ink)
                Spacer(minLength: NoteSpace.s2)
                Text(tag.count == 1 ? "1 note" : "\(tag.count) notes")
                    .jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
            }
            .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        }
    }

    private func noteRow(_ note: VaultNoteSummary) -> some View {
        JarvisRowButton(identifier: "notes.tags.note." + note.path, action: { onOpen(note.path) }) {
            HStack(spacing: NoteSpace.s3) {
                Text(note.title).jarvisType(.body).foregroundStyle(design.palette.ink).lineLimit(1)
                Spacer(minLength: NoteSpace.s2)
                Text(note.folder).jarvisType(.caption).foregroundStyle(design.palette.inkFaint)
            }
            .padding(.horizontal, NoteSpace.s3).padding(.vertical, NoteSpace.s3)
        }
    }

    private func load() async {
        failure = nil
        do {
            if let selected {
                notes = nil
                let page = try await client.notes(recentFirst: true, tag: selected)
                guard !Task.isCancelled, self.selected == selected else { return }
                notes = page.notes
            } else if tags == nil {
                let list = try await client.tags()
                guard !Task.isCancelled else { return }
                tags = list
            }
        } catch is CancellationError {
        } catch JarvisClientError.serviceUnavailable {
            failure = "Tags are not ready yet. Try again in a moment."
        } catch {
            failure = copy.message(for: error)
        }
    }
}
