import Foundation
import JarvisCore
import SwiftUI

/// Renders a note's Markdown body as readable native text: headings, checklists, bullets, quotes, code and
/// clickable internal links. Properties (frontmatter) never reach this view.
struct JarvisNoteBodyView: View {
    private static let blankLineHeight: CGFloat = 6

    let markdown: String
    let titleForTarget: (String) -> String?
    let onOpenTarget: (String) -> Void
    /// The app's handler, which opens `mailto:` in Jarvis's own compose.
    @Environment(\.openURL) private var openURL

    private func inline(_ text: String) -> AttributedString {
        // Mark highlight boundaries before interpreting Markdown so emphasis and links can span them.
        let markedSource = NSMutableString(string: text)
        let highlights = JarvisNoteInlineSpan.parse(text).filter { $0.style == .highlight }
        let marker = (0xE000...0xF8FF).lazy.compactMap(Unicode.Scalar.init)
            .first { !text.unicodeScalars.contains($0) }
        if let marker {
            for span in highlights.reversed() {
                markedSource.replaceCharacters(in: NSRange(location: NSMaxRange(span.content), length: 2), with: String(marker))
                markedSource.replaceCharacters(in: NSRange(location: span.range.location, length: 2), with: String(marker))
            }
        }
        let linked = JarvisNoteLinks.rewriteInternalLinks(markedSource as String, titleForTarget: titleForTarget)
        var value = (try? AttributedString(markdown: linked, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(markedSource as String)
        for run in value.runs where run.inlinePresentationIntent?.contains(.code) == true {
            value[run.range].backgroundColor = Color(uiColor: .secondarySystemFill)
        }
        guard !highlights.isEmpty, let marker else { return value }
        var result = AttributedString()
        var highlighted = false
        var start = value.startIndex
        let delimiter = Character(marker)
        for index in value.characters.indices where value.characters[index] == delimiter {
            var segment = AttributedString(value[start..<index])
            if highlighted { segment.backgroundColor = JarvisNotesMetrics.highlight }
            result += segment
            highlighted.toggle()
            start = value.characters.index(after: index)
        }
        return result + AttributedString(value[start..<value.endIndex])
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .title.bold()
        case 2: .title2.bold()
        case 3: .title3.bold()
        default: .headline
        }
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 6) {
            ForEach(Array(JarvisMarkdownBlock.parse(markdown).enumerated()), id: \.offset) { _, section in
                if let table = section.table {
                    ScrollView(.horizontal) {
                        Grid(alignment: .leading, horizontalSpacing: 1, verticalSpacing: 1) {
                            ForEach(table.rows.indices, id: \.self) { index in
                                GridRow {
                                    ForEach(table.rows[index].indices, id: \.self) { column in
                                        Text(inline(table.rows[index][column]))
                                            .fontWeight(index == 0 ? .semibold : .regular)
                                            .jarvisPadding(.small)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(Color.primary.opacity(index == 0 ? 0.15 : 0.075))
                                    }
                                }
                            }
                        }
                    }
                } else {
                    ForEach(Array(JarvisNoteDocument(section.text).blocks.enumerated()), id: \.offset) { _, block in
                        row(block)
                    }
                }
            }
        }
        .tint(JarvisPalette.shared.secondaryColor)
        .environment(\.openURL, OpenURLAction { url in
            if let target = JarvisNoteLinks.target(of: url) {
                onOpenTarget(target)
                return .handled
            }
            if url.scheme?.lowercased() == "mailto" {
                openURL(url)
                return .handled
            }
            return .systemAction
        })
    }

    @ViewBuilder
    private func row(_ block: JarvisNoteDocument.Block) -> some View {
        let trimmed = block.text.trimmingCharacters(in: .whitespaces)
        if block.isCode {
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                EmptyView()
            } else {
                Text(block.text.isEmpty ? " " : block.text)
                    .font(JarvisFont.font(.bodySmall, mono: true))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
        } else if block.prefix.isEmpty && trimmed.isEmpty {
            Color.clear.frame(height: Self.blankLineHeight).accessibilityHidden(true)
        } else if block.headingLevel > 0 {
            Text(inline(block.text))
                .font(headingFont(block.headingLevel))
                .jarvisPadding(.top, .small)
                .accessibilityAddTraits(.isHeader)
        } else if block.isChecklist {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                JarvisIcon(block.isChecked ? .checkmarkSquareFill : .square)
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
                    .accessibilityHidden(true)
                Text(inline(block.text))
                    .strikethrough(block.isChecked)
                    .foregroundStyle(block.isChecked ? Color.secondary : Color.primary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(block.isChecked ? "Checked" : "Unchecked")
        } else if block.isBullet {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(block.prefix.trimmingCharacters(in: .whitespaces).first.map { $0.isNumber ? block.prefix.trimmingCharacters(in: .whitespaces) : "•" } ?? "•")
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityHidden(true)
                Text(inline(block.text))
            }
        } else if block.prefix.trimmingCharacters(in: .whitespaces) == ">" {
            Text(inline(block.text))
                .italic()
                .foregroundStyle(JarvisTextTone.secondary.style)
                .jarvisPadding(.leading, .medium)
        } else {
            Text(inline(block.text)).font(JarvisFont.font(.body))
        }
    }
}

/// The reader: title, compact folder provenance and rendered Markdown, with a reachable Close / Edit row.
struct JarvisNoteReaderView: View {
    let client: JarvisNotesClient?
    let copy: JarvisNotesCopy
    let language: JarvisAppLanguage
    let graph: KnowledgeGraph?
    let isPinned: Bool
    let onPin: (Bool) -> Void
    let onDeleted: (String) -> Void
    let onNoteChanged: (VaultNote) -> Void
    let onOpenPath: (String) -> Void
    let onRetryGraph: () -> Void
    let onClose: () -> Void

    @State private var note: VaultNote
    @State private var editing = false
    @State private var connectionsPresented = false
    @State private var deletePresented = false
    @State private var deleting = false
    @State private var message: String?

    init(
        client: JarvisNotesClient?, copy: JarvisNotesCopy, language: JarvisAppLanguage, note: VaultNote,
        graph: KnowledgeGraph?, isPinned: Bool, onPin: @escaping (Bool) -> Void,
        onDeleted: @escaping (String) -> Void, onNoteChanged: @escaping (VaultNote) -> Void,
        onOpenPath: @escaping (String) -> Void, onRetryGraph: @escaping () -> Void, onClose: @escaping () -> Void
    ) {
        self.client = client
        self.copy = copy
        self.language = language
        self.graph = graph
        self.isPinned = isPinned
        self.onPin = onPin
        self.onDeleted = onDeleted
        self.onNoteChanged = onNoteChanged
        self.onOpenPath = onOpenPath
        self.onRetryGraph = onRetryGraph
        self.onClose = onClose
        _note = State(initialValue: note)
    }

    private var parts: JarvisNoteParts { JarvisNoteParts(note.content) }
    private var title: String { JarvisNoteTitle.title(content: note.content, path: note.path) }
    private var location: String {
        let value = JarvisNoteTitle.location(path: note.path)
        return value.isEmpty ? copy.vaultRoot : value
    }

    var body: some View {
        let titles = Dictionary((graph?.nodes ?? []).map { ($0.path, $0.title) }, uniquingKeysWith: { first, _ in first })
        let paths = Set(titles.keys)
        ScrollView {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                Text(title)
                    .font(JarvisFont.font(.numXL, weight: .semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("reader.title")
                Label(location, systemImage: "folder")
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityIdentifier("reader.location")
                if let message {
                    Text(message).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisStatusRole.failure.color).accessibilityIdentifier("reader.message")
                }
                JarvisNoteBodyView(
                    markdown: parts.readableBody,
                    titleForTarget: { target in
                        JarvisNoteLinks.resolve(target, from: note.path, paths: paths).flatMap { titles[$0] }
                    },
                    onOpenTarget: openTarget
                )
                .jarvisPadding(.top, .xSmall)
                JarvisRowGroup {
                    JarvisDetailRow(
                        title: copy[.linkedNotes], identifier: "reader.linked",
                        action: { connectionsPresented = true }
                    )
                }
                .jarvisPadding(.top, .medium)
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .medium)
        }
        .jarvisPageHeader {
            JarvisPageHeader(
                title: "", language: language,
                leading: AnyView(JarvisIconButton(title: copy.back, systemImage: "chevron.left", identifier: "reader.back", isDisabled: deleting, action: onClose))
            ) {
                JarvisMenuButton(title: copy[.more], systemImage: "ellipsis", identifier: "reader.more", isDisabled: deleting) {
                    Button { onPin(!isPinned) } label: {
                        Label(isPinned ? copy.unpin : copy.pin, systemImage: isPinned ? "pin.slash" : "pin")
                    }
                    Button { connectionsPresented = true } label: {
                        Label(copy[.viewConnections], systemImage: "point.3.connected.trianglepath.dotted")
                    }
                    Button(role: .destructive) { deletePresented = true } label: {
                        Label(copy[.deleteNote], systemImage: "trash")
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            JarvisThemeHStack(spacing: .medium) {
                JarvisLabelledButton(title: copy[.close], identifier: "reader.close", isDisabled: deleting, isFullWidth: true, action: onClose)
                JarvisLabelledButton(
                    title: copy.edit, identifier: "reader.edit", isBusy: deleting, isDisabled: client == nil,
                    isFullWidth: true, isEmphasised: true
                ) { editing = true }
            }
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.vertical, .medium)
        }
        .jarvisPageBackground()
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarBackButtonHidden()
        .task {
#if targetEnvironment(simulator)
            // CI captures only: open the editor from the reader.
            if ProcessInfo.processInfo.arguments.contains("--screenshot-notes-open-editor") {
                try? await Task.sleep(for: .seconds(1))
                editing = true
            }
#endif
        }
        .sheet(isPresented: $editing) {
            if let client {
                JarvisNoteEditorSheet(
                    client: client, copy: copy, mode: .edit(note), graph: graph,
                    onSaved: { refreshed in
                        note = refreshed
                        onNoteChanged(refreshed)
                    },
                    onDeleted: { deletedPath in
                        editing = false
                        onDeleted(deletedPath)
                    },
                    onRelatedChanged: onRetryGraph
                )
            }
        }
        .sheet(isPresented: $connectionsPresented) {
            connectionsSheet
        }
        // More sits in the header; the choice opens at the bottom edge, by Close and Edit, within reach (build 188).
        .jarvisBottomChoice { anchor in
            anchor.confirmationDialog(copy[.deleteNoteTitle], isPresented: $deletePresented, titleVisibility: .visible) {
                Button(copy[.deleteNote], role: .destructive) { Task { await delete() } }
                Button(copy.cancel, role: .cancel) {}
            } message: {
                Text(copy[.deleteNoteMessage])
            }
        }
    }

    private var connectionsSheet: some View {
        let connections = graph.map { JarvisNoteLinks.connections(of: note.path, in: $0) }
        return JarvisConnectionsSheet(
            copy: copy, title: copy[.linkedNotes],
            sections: connections.map { [
                JarvisConnectionsSection(title: copy[.linksInThisNote], nodes: $0.outgoing),
                JarvisConnectionsSection(title: copy[.notesLinkingHere], nodes: $0.incoming),
            ] } ?? [],
            emptyText: graph == nil ? copy[.graphUnavailable] : copy[.noConnections],
            showsEmptyForAll: graph != nil && connections?.outgoing.isEmpty == true && connections?.incoming.isEmpty == true,
            onRetry: graph == nil ? onRetryGraph : nil,
            onOpen: { path in
                connectionsPresented = false
                onOpenPath(path)
            },
            onClose: { connectionsPresented = false }
        )
    }

    private func openTarget(_ target: String) {
        guard let graph,
              let path = JarvisNoteLinks.resolve(target, from: note.path, paths: Set(graph.nodes.map(\.path))) else {
            message = copy.noteMissing
            return
        }
        message = nil
        onOpenPath(path)
    }

    @MainActor
    private func delete() async {
        guard let client, !deleting else { return }
        deleting = true
        message = nil
        defer { deleting = false }
        do {
            try await client.deleteNote(path: note.path, sha: note.sha)
            onDeleted(note.path)
        } catch JarvisNotesClientError.noteConflict {
            message = copy[.deleteChanged]
        } catch {
            message = copy[.deleteFailed]
        }
    }
}

struct JarvisConnectionsSection: Identifiable {
    let title: String
    let nodes: [KnowledgeGraphNode]
    var id: String { title }
}

/// The accessible list of linked notes, also used by the graph's List command. Each row shows its real path.
struct JarvisConnectionsSheet: View {
    @Environment(\.jarvisTheme) private var theme

    let copy: JarvisNotesCopy
    let title: String
    let sections: [JarvisConnectionsSection]
    let emptyText: String
    var showsEmptyForAll = false
    var onRetry: (() -> Void)?
    let onOpen: (String) -> Void
    let onClose: () -> Void

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(title).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy[.close], action: onClose)
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: theme.spacing.medium) {
                    if sections.isEmpty || showsEmptyForAll {
                        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                            Text(emptyText).foregroundStyle(JarvisTextTone.secondary.style)
                            if let onRetry {
                                JarvisLabelledButton(title: copy.retry, identifier: "connections.retry", isEmphasised: true, action: onRetry)
                            }
                        }
                    }
                    ForEach(sections.filter { !$0.nodes.isEmpty }) { section in
                        Text(section.title).font(JarvisFont.font(.heading)).accessibilityAddTraits(.isHeader)
                        ForEach(section.nodes) { node in
                            JarvisRowGroup {
                                JarvisDetailRow(
                                    title: node.title, subtitle: node.path, systemImage: "doc.text",
                                    identifier: "connections.row.\(node.path)", action: { onOpen(node.path) }
                                )
                            }
                        }
                    }
                }
            }
            JarvisLabelledButton(title: copy.done, identifier: "connections.done", isFullWidth: true, isEmphasised: true, action: onClose)
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("connections.sheet")
    }
}
