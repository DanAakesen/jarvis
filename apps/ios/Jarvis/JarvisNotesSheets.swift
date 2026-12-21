import Foundation
import JarvisCore
import SwiftUI

private enum JarvisNotesSheetLayout {
    static func selectedFolderCornerRadius(_ theme: JarvisSwiftUITheme) -> CGFloat {
        12 * theme.radius.surface / JarvisSwiftUITheme.baseline.radius.surface
    }
}

/// Choose folder: the vault root and every normal folder, nested ones included. Expanding a folder and choosing it
/// are separate targets, and the chosen one carries a check mark. A folder inventory error offers Retry; no tree
/// is ever invented. New folders are only staged: the vault stores a folder when its first note is saved.
struct JarvisFolderChooserSheet: View {
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let initial: String
    @Binding var stagedFolders: [String]
    var allowsNewFolder = true
    let onChoose: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var directories: [String] = []
    @State private var loading = true
    @State private var failed = false
    @State private var selection: String
    @State private var expanded: Set<String> = []
    @State private var query = ""
    @State private var newFolderPresented = false
    @State private var newFolderName = ""
    @State private var folderError: String?

    init(
        client: JarvisNotesClient, copy: JarvisNotesCopy, initial: String,
        stagedFolders: Binding<[String]>, allowsNewFolder: Bool = true, onChoose: @escaping (String) -> Void
    ) {
        self.client = client
        self.copy = copy
        self.initial = initial
        self.allowsNewFolder = allowsNewFolder
        _stagedFolders = stagedFolders
        self.onChoose = onChoose
        _selection = State(initialValue: initial)
        _expanded = State(initialValue: Self.ancestors(of: initial))
    }

    private static func ancestors(of path: String) -> Set<String> {
        var result = Set<String>()
        var prefix = ""
        for segment in path.split(separator: "/") {
            prefix = prefix.isEmpty ? String(segment) : "\(prefix)/\(segment)"
            result.insert(prefix)
        }
        return result
    }

    private var rows: [JarvisFolderPickerRow] {
        JarvisFolderPicker.rows(
            paths: directories + stagedFolders, rootName: copy.vaultRoot, expanded: expanded, query: query
        )
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy[.chooseFolder]).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.cancel) { dismiss() }
            }
            JarvisSearchField(
                placeholder: copy[.searchFolders], text: $query, identifier: "folders.search", clearTitle: copy.clearSearch
            )
            if loading {
                JarvisLoadingView(title: copy.loading, size: .inline)
            } else if failed {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    Text(copy.unavailable).foregroundStyle(JarvisTextTone.secondary.style)
                    JarvisLabelledButton(title: copy.retry, identifier: "folders.retry", isEmphasised: true) {
                        Task { await load() }
                    }
                }
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(rows) { row in folderRow(row) }
                    if !loading, !failed, rows.isEmpty {
                        Text(copy[.noFolders]).foregroundStyle(JarvisTextTone.secondary.style).padding()
                    }
                }
            }
            .accessibilityIdentifier("folders.list")
            if let folderError {
                Text(folderError).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisStatusRole.failure.color)
            } else if stagedFolders.contains(selection) {
                Text(copy[.folderStagedNote]).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            }
            JarvisThemeHStack(spacing: .medium) {
                if allowsNewFolder {
                    JarvisLabelledButton(
                        title: copy.newFolderTitle, systemImage: "plus",
                        identifier: "folders.new", isDisabled: failed || loading
                    ) {
                        folderError = nil
                        newFolderName = ""
                        newFolderPresented = true
                    }
                }
                JarvisLabelledButton(
                    title: copy[.chooseFolder], identifier: "folders.choose", isFullWidth: true, isEmphasised: true
                ) { onChoose(selection) }
            }
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.large], dragIndicator: .visible)
        .alert(copy.newFolderTitle, isPresented: $newFolderPresented) {
            TextField(copy.folderName, text: $newFolderName)
            Button(copy.create) { stageFolder() }
            Button(copy.cancel, role: .cancel) {}
        }
        .task { await load() }
        .accessibilityIdentifier("folders.sheet")
    }

    private func folderRow(_ row: JarvisFolderPickerRow) -> some View {
        let isSelected = row.path == selection
        return HStack(spacing: 0) {
            if row.isExpandable {
                JarvisIconButton(
                    title: row.name, systemImage: row.isExpanded ? "chevron.down" : "chevron.right",
                    identifier: "folders.expand.\(row.path)",
                    hint: row.isExpanded ? copy.expanded : copy.collapsed
                ) {
                    if expanded.contains(row.path) { expanded.remove(row.path) } else { expanded.insert(row.path) }
                }
                .scaleEffect(0.8)
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
            } else {
                Color.clear.frame(width: JarvisSwiftUITheme.baseline.size.touchTarget, height: JarvisSwiftUITheme.baseline.size.touchTarget)
            }
            JarvisRowButton(identifier: "folders.row.\(row.path)", action: { selection = row.path; folderError = nil }) {
                HStack(spacing: 12) {
                    JarvisIcon(row.path.isEmpty ? .trayFull : .folder)
                        .foregroundStyle(JarvisPalette.shared.primaryColor)
                        .accessibilityHidden(true)
                    Text(row.name).font(JarvisFont.font(.body)).foregroundStyle(JarvisTextTone.primary.style)
                    Spacer(minLength: 0)
                    if isSelected {
                        JarvisIcon(.checkmark).foregroundStyle(JarvisPalette.shared.primaryColor).accessibilityHidden(true)
                    }
                }
                .jarvisPadding(.horizontal, .small)
                .background(isSelected ? Color.primary.opacity(0.1) : Color.clear, in: RoundedRectangle(cornerRadius: JarvisNotesSheetLayout.selectedFolderCornerRadius(theme)))
            }
            .accessibilityValue(isSelected ? copy[.selected] : "")
            .accessibilityAddTraits(isSelected ? .isSelected : [])
        }
        .padding(.leading, CGFloat(row.depth) * 16)
    }

    @MainActor
    private func load() async {
        loading = true
        failed = false
        defer { loading = false }
        do {
            directories = try await client.folderTree().directories
        } catch {
            guard !Task.isCancelled else { return }
            failed = true
        }
    }

    private func stageFolder() {
        guard let path = JarvisNotesPresentation.newFolderPath(named: newFolderName, in: selection),
              path.utf16.count <= 171 else {
            folderError = copy.folderInvalidName
            return
        }
        if (directories + stagedFolders).contains(path) {
            folderError = copy.folderAlreadyExists
            return
        }
        stagedFolders.append(path)
        expanded.formUnion(Self.ancestors(of: path))
        selection = path
        folderError = nil
    }
}

/// New folder: choose a parent and a name, then continue to a new note in that proposed destination. Nothing is
/// written here; canceling the note leaves no empty folder behind.
struct JarvisNewFolderSheet: View {
    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let onContinue: (String) -> Void
    let onClose: () -> Void

    @FocusState private var nameFocused: Bool
    @State private var parent: String
    @State private var name = ""
    @State private var directories: [String] = []
    @State private var staged: [String] = []
    @State private var chooserPresented = false

    init(client: JarvisNotesClient, copy: JarvisNotesCopy, initialParent: String,
         onContinue: @escaping (String) -> Void, onClose: @escaping () -> Void) {
        self.client = client
        self.copy = copy
        self.onContinue = onContinue
        self.onClose = onClose
        _parent = State(initialValue: initialParent)
    }

    private var path: String? {
        guard let value = JarvisNotesPresentation.newFolderPath(named: name, in: parent), value.utf16.count <= 171 else { return nil }
        return value
    }

    private var duplicate: Bool {
        guard let path else { return false }
        return directories.contains { $0 == path || $0.hasPrefix(path + "/") }
    }

    private var problem: String? {
        if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        if path == nil { return copy.folderInvalidName }
        return duplicate ? copy.folderAlreadyExists : nil
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(copy.newFolderTitle).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: copy.cancel, action: onClose)
            }
            JarvisRowGroup {
                JarvisDetailRow(
                    title: parent.isEmpty ? copy.vaultRoot : parent.replacingOccurrences(of: "/", with: " / "),
                    systemImage: "folder", identifier: "newfolder.parent", action: { chooserPresented = true }
                )
            }
            .accessibilityLabel(copy.parentFolder)
            TextField(copy.folderName, text: $name)
                .focused($nameFocused)
                .autocorrectionDisabled()
                .submitLabel(.continue)
                .jarvisPadding(.medium)
                .jarvisGlassSurface(cornerRadius: JarvisSwiftUITheme.baseline.radius.surface)
                .accessibilityIdentifier("newfolder.name")
            Text(problem ?? copy[.folderStagedNote])
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(problem == nil ? Color.secondary : JarvisStatusRole.failure.color)
            Spacer(minLength: 0)
            JarvisLabelledButton(
                title: copy[.continueToNote], identifier: "newfolder.continue",
                isDisabled: path == nil || duplicate, isFullWidth: true, isEmphasised: true
            ) {
                if let path { onContinue(path) }
            }
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .sheet(isPresented: $chooserPresented) {
            JarvisFolderChooserSheet(client: client, copy: copy, initial: parent, stagedFolders: $staged) {
                parent = $0
                chooserPresented = false
            }
        }
        .task {
            directories = (try? await client.folderTree().directories) ?? []
            try? await Task.sleep(for: .milliseconds(250))
            nameFocused = true
        }
        .accessibilityIdentifier("newfolder.sheet")
    }
}

struct JarvisReorderItem: Identifiable, Equatable {
    let path: String
    let title: String
    let location: String
    var id: String { path }
}

/// Reorder pins or folders: drag handles plus Move up / Move down actions. The order is display metadata; no file
/// is moved or rewritten. VoiceOver focus stays on the row that was moved. With `onCancel` the top button cancels
/// and Done confirms, so the owner can keep the order as a draft until Done (Home, #2689).
struct JarvisReorderSheet: View {
    let title: String
    let identifierPrefix: String
    let copy: JarvisNotesCopy
    let items: [JarvisReorderItem]
    let onChanged: ([String]) -> Void
    let onClose: () -> Void
    let onCancel: (() -> Void)?

    @State private var order: [String]
    @AccessibilityFocusState private var focusedPath: String?

    init(
        title: String, identifierPrefix: String, copy: JarvisNotesCopy, items: [JarvisReorderItem],
        onChanged: @escaping ([String]) -> Void, onClose: @escaping () -> Void, onCancel: (() -> Void)? = nil
    ) {
        self.title = title
        self.identifierPrefix = identifierPrefix
        self.copy = copy
        self.items = items
        self.onChanged = onChanged
        self.onClose = onClose
        self.onCancel = onCancel
        _order = State(initialValue: items.map(\.path))
    }

    private func item(_ path: String) -> JarvisReorderItem? { items.first { $0.path == path } }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            HStack {
                Text(title).font(JarvisFont.font(.title, weight: .semibold)).accessibilityAddTraits(.isHeader)
                Spacer()
                JarvisSheetCloseButton(title: onCancel == nil ? copy.done : copy.cancel, action: onCancel ?? onClose)
            }
            JarvisList(customRowBackgrounds: true) {
                ForEach(order, id: \.self) { path in
                    if let item = item(path) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title).font(JarvisFont.font(.heading))
                            if !item.location.isEmpty { Text(item.location).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style) }
                        }
                        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                        .listRowBackground(JarvisGlassRowBackground())
                        .accessibilityElement(children: .combine)
                        .accessibilityValue(position(of: path))
                        .accessibilityAction(named: Text(copy[.moveUp])) { move(path, by: -1) }
                        .accessibilityAction(named: Text(copy[.moveDown])) { move(path, by: 1) }
                        .accessibilityFocused($focusedPath, equals: path)
                        .accessibilityIdentifier("\(identifierPrefix).row.\(path)")
                    }
                }
                .onMove { source, destination in
                    order = JarvisManualOrder.moved(order, from: source, to: destination)
                    onChanged(order)
                }
            }
            .listStyle(.plain)
            .environment(\.editMode, .constant(.active))
            JarvisLabelledButton(
                title: copy.done, identifier: "\(identifierPrefix).done", isFullWidth: true, isEmphasised: true, action: onClose
            )
        }
        .jarvisPadding(.large)
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .accessibilityIdentifier("\(identifierPrefix).sheet")
    }

    private func position(of path: String) -> String {
        String(format: copy[.positionOf], (order.firstIndex(of: path) ?? 0) + 1, order.count)
    }

    private func move(_ path: String, by offset: Int) {
        order = JarvisManualOrder.moved(order, path, by: offset)
        focusedPath = path
        onChanged(order)
    }
}
