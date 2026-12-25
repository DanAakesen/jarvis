import Foundation
import JarvisCore
import SwiftUI

/// Focus targets shared by the open-note page (Notes) and the modal open-note editor (Home / linked notes).
enum JarvisNoteEditorField: Hashable {
    case title
    case body(UUID)
    case find
}

/// Compact open-note header: vault location on the left and live save/freshness state on the right, over a solid
/// page band so scrolled lines never bleed through the filename. Under a chosen backdrop the band is that backdrop.
struct JarvisNotePageHeader: View {
    let location: String
    let freshnessState: JarvisFreshnessState
    let freshnessText: String
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisBackdrop) private var backdrop

    var body: some View {
        let palette = design.palette
        JarvisHeaderInfo {
            HStack(spacing: NoteSpace.s2) {
                Text(location)
                    .font(JarvisFont.font(size: 12.5))
                    .foregroundStyle(palette.inkFaint)
                    .lineLimit(1)
                    .truncationMode(.head)
                    .accessibilityIdentifier("note.location")
                Spacer(minLength: NoteSpace.s2)
                JarvisFreshness(state: freshnessState, text: freshnessText)
                    .accessibilityIdentifier("note.freshness")
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
            // Solid, so the note's first lines never show through the file name while scrolling (build 191).
            .background {
                if backdrop.isPersonal {
                    GeometryReader { proxy in
                        JarvisBackdropLayer(windowOrigin: proxy.frame(in: .global).origin)
                    }
                    .ignoresSafeArea(edges: .top)
                } else {
                    palette.page.ignoresSafeArea(edges: .top) // design-guard: allow opaqueSurfaceFill — only when no backdrop is set
                }
            }
        }
    }
}

/// Shared scrollable note document: vertical multiline title, inline pictures, markdown tables, body text editors,
/// find-match scrolling, bottom end clearance above the floating bar, and bottom toast overlay.
struct JarvisNoteDocumentScroll: View {
    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let notePath: String?
    @Binding var title: String
    @Binding var blocks: [JarvisMarkdownBlock]
    @Binding var selections: [UUID: NSRange]
    var focus: FocusState<JarvisNoteEditorField?>.Binding
    let find: JarvisNoteFind?
    let currentMatchBlock: UUID?
    let allowsCheckboxTap: Bool
    let marksForBlock: (UUID) -> JarvisNoteFindMarks
    let onSubmitTitle: () -> Void
    let onRemovePicture: (UUID) -> Void
    @Binding var toast: JarvisNotesToast?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let palette = design.palette
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: NoteSpace.s1) {
                    TextField(
                        copy.titleField, text: $title,
                        prompt: Text(copy.titleField).foregroundColor(palette.inkFaint), axis: .vertical
                    )
                    .jarvisType(.title)
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .lineLimit(1...4)
                    .focused(focus, equals: .title)
                    .submitLabel(.next)
                    .onSubmit(onSubmitTitle)
                    .padding(.horizontal, theme.spacing.large)
                    .accessibilityIdentifier("editor.title")
                    ForEach($blocks) { $block in
                        if let picture = block.picture {
                            // A photo shows as a photo where it was attached, while reading and while editing (#2530).
                            JarvisNotePictureView(
                                client: client, notePath: notePath, target: picture,
                                onRemove: { onRemovePicture(block.id) }
                            )
                            .padding(.horizontal, theme.spacing.large)
                            .padding(.vertical, theme.spacing.xSmall)
                            .id(block.id)
                        } else if block.table != nil {
                            JarvisNoteTableGrid(block: $block)
                                .padding(.horizontal, theme.spacing.large)
                        } else {
                            JarvisNoteBodyEditor(
                                text: $block.text, selection: $selections[block.id],
                                focused: Binding(get: { focus.wrappedValue == .body(block.id) }, set: { editing in
                                    if editing { focus.wrappedValue = .body(block.id) }
                                    else if focus.wrappedValue == .body(block.id) { focus.wrappedValue = nil }
                                }),
                                label: copy.contentField, findMarks: marksForBlock(block.id),
                                allowsCheckboxTap: allowsCheckboxTap
                            )
                            .focused(focus, equals: .body(block.id))
                            .frame(minHeight: blocks.count == 1 ? 150 : NoteSize.touch, alignment: .top)
                            .padding(.horizontal, theme.spacing.medium)
                            .id(block.id)
                        }
                    }
                }
                .padding(.bottom, NoteSpace.s6)
            }
            .accessibilityIdentifier("note.scroll")
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: find) { _, _ in
                guard let blockID = currentMatchBlock else { return }
                if reduceMotion {
                    proxy.scrollTo(blockID, anchor: .center)
                } else {
                    withAnimation { proxy.scrollTo(blockID, anchor: .center) }
                }
            }
        }
        .overlay(alignment: .bottom) { toastView }
    }

    @ViewBuilder
    private var toastView: some View {
        if let active = toast {
            JarvisToast(text: active.text, actionTitle: active.actionTitle, action: active.action.map { action in
                { self.toast = nil; action() }
            })
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, NoteSpace.s2)
            .transition(.opacity)
            .task(id: active.id) {
                try? await Task.sleep(for: .seconds(6))
                if !Task.isCancelled, self.toast?.id == active.id { self.toast = nil }
            }
        }
    }
}

/// Shared markdown block editing, Find in note, Properties, and Connections helpers so opening a note from Notes or
/// from Home behaves identically.
enum JarvisNoteEditingSupport {
    static func activeIndex(in blocks: [JarvisMarkdownBlock], activeBlock: UUID?) -> Int {
        blocks.firstIndex(where: { $0.id == activeBlock && $0.isText })
            ?? blocks.lastIndex(where: \.isText) ?? 0
    }

    static func editRange(in blocks: [JarvisMarkdownBlock], index: Int, selections: [UUID: NSRange]) -> Range<String.Index> {
        let text = blocks[index].text
        if let selection = selections[blocks[index].id], let range = Range(selection, in: text) { return range }
        return text.endIndex..<text.endIndex
    }

    static func lineStart(in blocks: [JarvisMarkdownBlock], index: Int, selections: [UUID: NSRange]) -> String.Index {
        let text = blocks[index].text
        let caret = editRange(in: blocks, index: index, selections: selections).lowerBound
        return text[..<caret].lastIndex(of: "\n").map { text.index(after: $0) } ?? text.startIndex
    }

    static func currentLine(in blocks: [JarvisMarkdownBlock], index: Int, selections: [UUID: NSRange]) -> String {
        let text = blocks[index].text
        let start = lineStart(in: blocks, index: index, selections: selections)
        let end = text[start...].firstIndex(of: "\n") ?? text.endIndex
        return String(text[start..<end])
    }

    static func replace(
        _ range: Range<String.Index>,
        with value: String,
        caret: Int? = nil,
        blocks: inout [JarvisMarkdownBlock],
        activeBlock: UUID?,
        selections: inout [UUID: NSRange]
    ) -> UUID {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        var text = blocks[index].text
        let offset = text.distance(from: text.startIndex, to: range.lowerBound) + (caret ?? value.count)
        text.replaceSubrange(range, with: value)
        blocks[index].text = text
        let insertion = text.index(text.startIndex, offsetBy: offset)
        selections[blocks[index].id] = NSRange(insertion..<insertion, in: text)
        return blocks[index].id
    }

    static func wrap(
        _ start: String,
        _ end: String? = nil,
        blocks: inout [JarvisMarkdownBlock],
        activeBlock: UUID?,
        selections: inout [UUID: NSRange]
    ) -> UUID {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        let selected = editRange(in: blocks, index: index, selections: selections)
        let value = String(blocks[index].text[selected])
        return replace(
            selected, with: start + value + (end ?? start), caret: start.count + value.count,
            blocks: &blocks, activeBlock: activeBlock, selections: &selections
        )
    }

    /// Puts the prefix at the start of the caret's line, or removes it when the line already has it.
    static func prefixLine(
        _ prefix: String,
        blocks: inout [JarvisMarkdownBlock],
        activeBlock: UUID?,
        selections: inout [UUID: NSRange]
    ) -> UUID {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        let start = lineStart(in: blocks, index: index, selections: selections)
        if currentLine(in: blocks, index: index, selections: selections).hasPrefix(prefix) {
            let end = blocks[index].text.index(start, offsetBy: prefix.count)
            return replace(start..<end, with: "", blocks: &blocks, activeBlock: activeBlock, selections: &selections)
        }
        return replace(start..<start, with: prefix, blocks: &blocks, activeBlock: activeBlock, selections: &selections)
    }

    static func outdentLine(
        blocks: inout [JarvisMarkdownBlock],
        activeBlock: UUID?,
        selections: inout [UUID: NSRange]
    ) -> UUID? {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        let start = lineStart(in: blocks, index: index, selections: selections)
        let line = currentLine(in: blocks, index: index, selections: selections)
        let spaces = line.prefix(while: { $0 == " " }).count
        if spaces > 0 {
            let end = blocks[index].text.index(start, offsetBy: min(2, spaces))
            return replace(start..<end, with: "", blocks: &blocks, activeBlock: activeBlock, selections: &selections)
        }
        if line.hasPrefix("\t") {
            let end = blocks[index].text.index(after: start)
            return replace(start..<end, with: "", blocks: &blocks, activeBlock: activeBlock, selections: &selections)
        }
        return nil
    }

    static func insertTable(
        blocks: inout [JarvisMarkdownBlock],
        activeBlock: inout UUID?,
        selections: inout [UUID: NSRange]
    ) {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        let text = blocks[index].text
        let caret = editRange(in: blocks, index: index, selections: selections).lowerBound
        let before = String(text[..<caret])
        let after = String(text[caret...])
        blocks[index].text = before + (before.isEmpty || before.hasSuffix("\n") ? "" : "\n")
        let table = JarvisMarkdownTable()
        let tail = JarvisMarkdownBlock(text: (after.hasPrefix("\n") ? "" : "\n") + after)
        blocks.insert(contentsOf: [.init(text: table.markdown, table: table), tail], at: index + 1)
        activeBlock = tail.id
        selections = [:]
    }

    static func litTools(
        focus: JarvisNoteEditorField?,
        blocks: [JarvisMarkdownBlock],
        activeBlock: UUID?,
        selections: [UUID: NSRange]
    ) -> Set<JarvisNoteTool> {
        let index = activeIndex(in: blocks, activeBlock: activeBlock)
        guard focus != nil, blocks.indices.contains(index), blocks[index].isText else { return [] }
        let line = currentLine(in: blocks, index: index, selections: selections).drop(while: { $0 == " " })
        if line.hasPrefix("#") { return [.heading] }
        if line.hasPrefix("> ") { return [.quote] }
        if line.hasPrefix("- [ ] ") || line.hasPrefix("- [x] ") { return [.task] }
        if line.hasPrefix("- ") { return [.bulletList] }
        if let dot = line.firstIndex(of: "."), dot != line.startIndex, line[..<dot].allSatisfy(\.isNumber),
           line[line.index(after: dot)...].hasPrefix(" ") { return [.numberedList] }
        return []
    }

    static func findMatches(query: String?, in blocks: [JarvisMarkdownBlock]) -> [JarvisNoteFindMatch] {
        guard let query, !query.isEmpty else { return [] }
        var found: [JarvisNoteFindMatch] = []
        for block in blocks where block.isText {
            let text = block.text as NSString
            var from = 0
            while from < text.length {
                let range = text.range(
                    of: query, options: [.caseInsensitive, .diacriticInsensitive],
                    range: NSRange(location: from, length: text.length - from)
                )
                if range.location == NSNotFound { break }
                found.append(JarvisNoteFindMatch(block: block.id, range: range))
                from = range.location + max(range.length, 1)
            }
        }
        return found
    }

    static func currentMatch(find: JarvisNoteFind?, matches: [JarvisNoteFindMatch]) -> JarvisNoteFindMatch? {
        guard !matches.isEmpty else { return nil }
        return matches[min(find?.index ?? 0, matches.count - 1)]
    }

    static func marks(for block: UUID, find: JarvisNoteFind?, matches: [JarvisNoteFindMatch]) -> JarvisNoteFindMarks {
        guard find != nil else { return JarvisNoteFindMarks() }
        let current = currentMatch(find: find, matches: matches)
        return JarvisNoteFindMarks(
            ranges: matches.filter { $0.block == block }.map(\.range),
            current: current?.block == block ? current?.range : nil
        )
    }

    static func linkedCount(path: String?, in graph: KnowledgeGraph?) -> Int? {
        guard let path, let graph else { return nil }
        let connections = JarvisNoteLinks.connections(of: path, in: graph)
        let unique = Set((connections.outgoing + connections.incoming).map(\.path))
        return unique.count
    }

    static func connectionsSections(
        path: String?,
        in graph: KnowledgeGraph?,
        copy: JarvisNotesCopy
    ) -> (sections: [JarvisConnectionsSection], showsEmptyForAll: Bool) {
        guard let path, let graph else { return ([], false) }
        let connections = JarvisNoteLinks.connections(of: path, in: graph)
        let sections = [
            JarvisConnectionsSection(title: copy[.linksInThisNote], nodes: connections.outgoing),
            JarvisConnectionsSection(title: copy[.notesLinkingHere], nodes: connections.incoming),
        ]
        return (sections, connections.outgoing.isEmpty && connections.incoming.isEmpty)
    }

    static func propertiesInfo(
        baseline: VaultNote?,
        folder: String,
        parts: JarvisNoteParts,
        bodyText: String,
        graph: KnowledgeGraph?,
        copy: JarvisNotesCopy
    ) -> JarvisNotePropertiesInfo {
        let connections = baseline.flatMap { note in graph.map { JarvisNoteLinks.connections(of: note.path, in: $0) } }
        let words = bodyText.split(whereSeparator: \.isWhitespace).count
        let edited = baseline?.updatedAt
            ?? baseline.flatMap { note in graph?.nodes.first(where: { $0.path == note.path })?.updatedAt }
        let bytes = baseline?.size.map { " \u{00B7} " + ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) } ?? ""
        return JarvisNotePropertiesInfo(
            folder: folder.isEmpty ? copy.vaultRoot : folder.replacingOccurrences(of: "/", with: " / "),
            file: baseline?.path.split(separator: "/").last.map(String.init),
            created: baseline?.createdAt.flatMap(JarvisNotesGrouping.date).map(createdText),
            edited: edited.map { JarvisNotesGrouping.stamp($0) },
            size: "\(words) words \u{00B7} \(bodyText.count) characters" + bytes,
            tags: JarvisNoteTags.tags(in: parts.head + "\n" + bodyText),
            linksTo: connections?.outgoing.map(\.title) ?? [],
            linkedFrom: connections?.incoming.map(\.title) ?? [],
            graphKnown: graph != nil
        )
    }

    /// "2 Dec 2026, 14:05": when the note was made, in full.
    static func createdText(_ date: Date) -> String {
        date.formatted(.dateTime.day().month(.abbreviated).year().hour(.twoDigits(amPM: .omitted)).minute()
            .locale(Locale(identifier: "en_GB")))
    }
}
