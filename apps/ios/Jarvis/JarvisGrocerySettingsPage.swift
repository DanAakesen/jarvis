import JarvisCore
import SwiftUI
import UIKit

/// Settings > This iPhone > Apple Reminders: access, the one grocery list and unlink. A list is chosen by Dan, never
/// matched by name, and changing or unlinking deletes nothing in Apple.
struct JarvisGrocerySettingsPage: View {
    @ObservedObject var groceries: JarvisGroceryCoordinator
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var confirmsUnlink = false

    private var snapshot: JarvisGrocerySnapshot { groceries.snapshot }

    var body: some View {
        JarvisSettingsPage(title: JarvisGroceryCopy.title, model: nil) {
            JarvisSettingsGroupPanel(title: JarvisGroceryCopy.listHeading, note: JarvisGroceryCopy.listNote) {
                accessRow
                linkRows
                statusLines
            }
            if snapshot.authorization == .fullAccess {
                JarvisSettingsGroupPanel(title: JarvisGroceryCopy.chooseHeading, note: JarvisGroceryCopy.chooseNote) {
                    listRows
                }
            }
        }
        .task { await groceries.openSettings() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await groceries.openSettings() } }
        }
    }

    @ViewBuilder private var accessRow: some View {
        switch snapshot.authorization {
        case .notDetermined:
            JarvisSettingsNavRow(
                title: JarvisGroceryCopy.connect, note: JarvisGroceryCopy.connectNote, showsChevron: false,
                showsDivider: false, identifier: "settings.groceries.connect"
            ) { Task { await groceries.connect() } }
        case .denied, .restricted:
            JarvisSettingsNavRow(
                title: JarvisGroceryCopy.accessOff, note: JarvisGroceryCopy.accessOffNote,
                value: JarvisGroceryCopy.openSettings, showsDivider: false, identifier: "settings.groceries.access"
            ) {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
        case .fullAccess:
            EmptyView()
        }
    }

    @ViewBuilder private var linkRows: some View {
        if let link = snapshot.link {
            JarvisSettingsRow(
                title: link.name, note: link.sourceName, showsDivider: snapshot.authorization != .fullAccess
            ) {
                Text(status(link))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(design.palette.inkMuted)
            }
            if confirmsUnlink {
                unlinkConfirmation
            } else {
                JarvisSettingsNavRow(
                    title: JarvisGroceryCopy.unlink, isDisabled: groceries.isWorking, showsChevron: false,
                    identifier: "settings.groceries.unlink"
                ) { confirmsUnlink = true }
            }
        } else if snapshot.authorization == .fullAccess {
            JarvisSettingsReadOnlyLine(text: JarvisGroceryCopy.noList, showsDivider: false)
        }
    }

    private var unlinkConfirmation: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            Text(JarvisGroceryCopy.unlinkAsk)
                .font(JarvisFont.font(size: 14, weight: .semibold))
                .foregroundStyle(design.palette.ink)
            Text(JarvisGroceryCopy.unlinkBody)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
            HStack(spacing: theme.spacing.small) {
                Button(JarvisGroceryCopy.cancel) { confirmsUnlink = false }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                Button(JarvisGroceryCopy.unlink) {
                    confirmsUnlink = false
                    Task { await groceries.unlink() }
                }
                .buttonStyle(JarvisDesignButtonStyle(.danger, isSmall: true))
                .accessibilityIdentifier("settings.groceries.unlink.confirm")
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { JarvisDivider() }
    }

    /// Anything Dan needs to know that the rows above do not say.
    @ViewBuilder private var statusLines: some View {
        ForEach(statusMessages, id: \.self) { JarvisSettingsReadOnlyLine(text: $0) }
    }

    private var statusMessages: [String] {
        var lines: [String] = []
        if let message = groceries.message { lines.append(message) }
        if let server = snapshot.serverLink, server.id.lowercased() != snapshot.link?.id {
            lines.append(JarvisGroceryCopy.replaces(server.name))
        }
        switch snapshot.issue {
        case .rejected?: lines.append("\(JarvisGroceryCopy.rejected) \(JarvisGroceryCopy.rejectedNote)")
        case .tooLarge?: lines.append("\(JarvisGroceryCopy.tooLarge) \(JarvisGroceryCopy.tooLargeNote)")
        case .unreachable? where snapshot.link != nil:
            lines.append("\(JarvisGroceryCopy.unreachable) \(JarvisGroceryCopy.unreachableNote)")
        case .unreachable?, nil: break
        }
        if snapshot.linkUnconfirmed { lines.append(JarvisGroceryCopy.unconfirmed) }
        if snapshot.unlinkPending { lines.append(JarvisGroceryCopy.unlinkPending) }
        return lines
    }

    private func status(_ link: JarvisGroceryLinkSummary) -> String {
        switch link.status {
        case .needsAccess: JarvisGroceryCopy.accessOff
        case .missing: JarvisGroceryCopy.missing
        case .linked: JarvisGroceryCopy.synced(snapshot.sentAt)
        }
    }

    @ViewBuilder private var listRows: some View {
        let lists = groceries.lists
        if lists.isEmpty {
            JarvisSettingsReadOnlyLine(text: JarvisGroceryCopy.noLists, showsDivider: false)
        }
        ForEach(Array(lists.enumerated()), id: \.element.id) { index, list in
            listRow(list, at: index, among: lists)
        }
    }

    private func listRow(_ list: JarvisAppleReminderList, at index: Int, among lists: [JarvisAppleReminderList])
        -> some View {
        let twins = lists.filter { $0.title == list.title && $0.sourceTitle == list.sourceTitle }
        let number = (twins.firstIndex { $0.id == list.id } ?? 0) + 1
        let isSelected = snapshot.link?.listID == list.id && snapshot.link?.status == .linked
        let note = twins.count > 1 ? "\(list.sourceTitle) · \(number) of \(twins.count)" : list.sourceTitle
        return Button {
            // Choosing the current list again is only useful when Jarvis refused its link.
            guard !isSelected || snapshot.issue == .rejected else { return }
            Task { await groceries.link(list) }
        } label: {
            JarvisSettingsRow(title: list.title, note: note, showsDivider: index > 0) {
                HStack(spacing: theme.spacing.xSmall) {
                    // Only same-named lists need their Apple colour to be told apart.
                    if twins.count > 1, let color = groceries.color(of: list.id) {
                        Circle()
                            .fill(Color(cgColor: color))
                            .frame(width: JarvisSettingsLayout.swatch, height: JarvisSettingsLayout.swatch)
                            .accessibilityHidden(true)
                    }
                    if isSelected {
                        Text(JarvisGroceryCopy.selected)
                            .font(JarvisFont.font(size: 12))
                            .foregroundStyle(design.palette.inkMuted)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(groceries.isWorking)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("settings.groceries.list.\(index)")
    }
}
