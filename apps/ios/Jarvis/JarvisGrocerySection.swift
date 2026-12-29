import JarvisCore
import SwiftUI
import UIKit

/// The linked Apple Reminders list inside Tasks: its own collapsible group, apart from the Vault tasks, with check
/// off, reopen, rename in place and add. Rows stay live while an edit is being confirmed in Apple.
struct JarvisGrocerySection: View {
    @ObservedObject var groceries: JarvisGroceryCoordinator
    var onEditingChange: (Bool) -> Void = { _ in }
    @Environment(\.jarvisDesign) private var design
    @AppStorage("jarvis.groceries.expanded") private var isExpanded = false
    @State private var showsCompleted = false
    @State private var newTitle = ""
    /// The row as it was when renaming began, and any edit of it still on its way to Apple then.
    @State private var editing: JarvisGroceryItem?
    @State private var editingAfter: Task<String?, Never>?
    @State private var editedTitle = ""
    @FocusState private var focus: Field?

    private enum Field: Hashable {
        case add, item(String)
    }

    private struct Row: Identifiable {
        let item: JarvisGroceryItem
        let title: String
        let completed: Bool
        var id: String { item.id }
    }

    private var rows: [Row] {
        (groceries.snapshot.items ?? []).map { item in
            let pending = groceries.pendingEdits[item.id]
            return Row(item: item, title: pending?.title ?? item.title, completed: pending?.completed ?? item.completed)
        }
    }

    var body: some View {
        if let link = groceries.snapshot.link {
            VStack(alignment: .leading, spacing: JarvisTaskMetrics.gapSmall) {
                heading(link)
                notices(link)
                if isExpanded, link.status == .linked { panel }
            }
            .onChange(of: focus) { old, new in
                if case .item(let id)? = old, old != new { commitRename(id) }
                onEditingChange(new != nil)
            }
            .onDisappear {
                if let editing { commitRename(editing.id) }
                onEditingChange(false)
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("notes.groceries")
        }
    }

    private func heading(_ link: JarvisGroceryLinkSummary) -> some View {
        Button {
            isExpanded.toggle()
        } label: {
            HStack(spacing: JarvisTaskMetrics.gapSmall) {
                JarvisGroupHeading(
                    title: link.name,
                    count: link.status == .linked ? rows.count(where: { !$0.completed }) : nil
                )
                JarvisFreshness(state: freshness(link), text: JarvisGroceryCopy.synced(groceries.snapshot.sentAt))
                JarvisIcon(.chevronDown)
                    .font(JarvisFont.font(size: 12, weight: .medium))
                    .foregroundStyle(design.palette.inkFaint)
                    .rotationEffect(isExpanded ? .degrees(180) : .zero)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: JarvisTaskMetrics.touch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("notes.groceries.toggle")
    }

    private func freshness(_ link: JarvisGroceryLinkSummary) -> JarvisFreshnessState {
        if link.status != .linked || groceries.snapshot.issue == .rejected { return .failed }
        return groceries.snapshot.issue == nil && groceries.snapshot.sentAt != nil ? .live : .stale
    }

    @ViewBuilder private func notices(_ link: JarvisGroceryLinkSummary) -> some View {
        switch link.status {
        case .needsAccess:
            JarvisFailureNotice(
                title: JarvisGroceryCopy.accessOff, message: JarvisGroceryCopy.accessOffNote,
                actionTitle: JarvisGroceryCopy.openSettings, action: openSystemSettings
            )
        case .missing:
            JarvisFailureNotice(title: JarvisGroceryCopy.missing, message: JarvisGroceryCopy.missingNote)
        case .linked:
            EmptyView()
        }
        if let issue = groceries.snapshot.issue {
            JarvisStatusBanner(
                systemImage: JarvisTaskMetrics.problem,
                title: issue == .rejected ? JarvisGroceryCopy.rejected
                    : issue == .tooLarge ? JarvisGroceryCopy.tooLarge : JarvisGroceryCopy.unreachable,
                message: issue == .rejected ? JarvisGroceryCopy.rejectedNote
                    : issue == .tooLarge ? JarvisGroceryCopy.tooLargeNote : JarvisGroceryCopy.unreachableNote,
                isBad: issue != .unreachable
            )
        }
        if !groceries.snapshot.problems.isEmpty {
            JarvisStatusBanner(
                systemImage: JarvisTaskMetrics.problem,
                title: JarvisGroceryCopy.problems(groceries.snapshot.problems.count),
                message: problemNames, isBad: true
            )
        }
        if let message = groceries.message {
            JarvisStatusBanner(
                systemImage: JarvisTaskMetrics.problem, title: message, isBad: true,
                actionTitle: JarvisGroceryCopy.ok, action: { groceries.message = nil }
            )
        }
    }

    /// The items the unapplied changes were about, so Dan knows what to check.
    private var problemNames: String? {
        let titles = groceries.snapshot.problems.compactMap { change in
            change.title ?? rows.first(where: { $0.id == change.itemId?.lowercased() })?.title
        }
        return titles.isEmpty ? nil : titles.prefix(3).joined(separator: ", ")
    }

    private var panel: some View {
        let open = rows.filter { !$0.completed }
        let done = rows.filter(\.completed)
        return JarvisPanel(isFlush: true) {
            ForEach(open) { row in
                itemRow(row)
                JarvisDivider()
            }
            addRow
            if !done.isEmpty {
                JarvisDivider()
                completedToggle(done.count)
                if showsCompleted {
                    ForEach(done) { row in
                        JarvisDivider()
                        itemRow(row)
                    }
                }
            }
        }
    }

    private func itemRow(_ row: Row) -> some View {
        let palette = design.palette
        let title = row.title.isEmpty ? JarvisGroceryCopy.untitled : row.title
        return HStack(spacing: JarvisTaskMetrics.gap) {
            Button {
                groceries.setCompleted(row.item, !row.completed)
            } label: {
                JarvisCheckMark(isChecked: row.completed)
                    .frame(width: JarvisTaskMetrics.control, height: JarvisTaskMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(row.completed ? JarvisGroceryCopy.reopen : JarvisGroceryCopy.checkOff) \(title)")
            .accessibilityIdentifier("notes.grocery.\(row.id).check")
            if editing?.id == row.id {
                TextField(JarvisGroceryCopy.untitled, text: $editedTitle)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .tint(palette.accent)
                    .focused($focus, equals: .item(row.id))
                    .submitLabel(.done)
                    .onSubmit { focus = nil }
                    .accessibilityIdentifier("notes.grocery.\(row.id).title")
            } else {
                Button {
                    beginRename(row)
                } label: {
                    Text(title)
                        .font(JarvisFont.font(size: 14, weight: .medium))
                        .foregroundStyle(row.completed || row.title.isEmpty ? palette.inkFaint : palette.ink)
                        .strikethrough(row.completed)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(minHeight: JarvisTaskMetrics.touch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("notes.grocery.\(row.id).open")
            }
        }
        .padding(.horizontal, JarvisTaskMetrics.inset)
        .frame(minHeight: JarvisTaskMetrics.rowHeight)
    }

    private var addRow: some View {
        HStack(spacing: JarvisTaskMetrics.gap) {
            Image(systemName: JarvisTaskMetrics.plus)
                .font(JarvisFont.font(size: 13, weight: .medium))
                .foregroundStyle(design.palette.inkFaint)
                .frame(width: JarvisTaskMetrics.control, height: JarvisTaskMetrics.touch)
                .accessibilityHidden(true)
            TextField(JarvisGroceryCopy.addItem, text: $newTitle)
                .font(JarvisFont.font(size: 14))
                .foregroundStyle(design.palette.ink)
                .tint(design.palette.accent)
                .focused($focus, equals: .add)
                .submitLabel(.done)
                .onSubmit(add)
                .accessibilityIdentifier("notes.grocery.add")
        }
        .padding(.horizontal, JarvisTaskMetrics.inset)
        .frame(minHeight: JarvisTaskMetrics.rowHeight)
    }

    private func completedToggle(_ count: Int) -> some View {
        Button {
            showsCompleted.toggle()
        } label: {
            Text(JarvisGroceryCopy.completed(count))
                .font(JarvisFont.font(size: 12, weight: .medium))
                .foregroundStyle(design.palette.inkMuted)
                .frame(maxWidth: .infinity, alignment: .leading)
                .frame(minHeight: JarvisTaskMetrics.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, JarvisTaskMetrics.inset)
        .accessibilityValue(showsCompleted ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("notes.grocery.completed")
    }

    private func add() {
        let title = newTitle
        newTitle = ""
        guard !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        focus = .add
        Task { await groceries.add(title) }
    }

    private func beginRename(_ row: Row) {
        if let editing { commitRename(editing.id) }
        var item = row.item
        if let pending = groceries.pendingEdits[item.id] {
            item = JarvisGroceryItem(id: item.id, title: pending.title ?? item.title,
                                     completed: pending.completed ?? item.completed, revision: item.revision)
        }
        editing = item
        editingAfter = groceries.pendingWrite(for: item.id)
        editedTitle = item.title
        // The field exists only after this update.
        Task { @MainActor in focus = .item(item.id) }
    }

    private func commitRename(_ id: String) {
        guard let item = editing, item.id == id else { return }
        editing = nil
        groceries.rename(item, to: editedTitle, after: editingAfter)
        editingAfter = nil
    }

    private func openSystemSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}
