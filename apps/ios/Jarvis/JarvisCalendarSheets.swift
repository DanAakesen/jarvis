import JarvisCore
import SwiftUI

/// The calendars list (ScreenPhoneCalendarMore): every calendar with a switch to show or hide it, grouped by
/// account, which calendar new events go to, and Add an account.
struct JarvisCalendarsSheet: View {
    let model: JarvisCalendarModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var showsAddAccount = false

    private var palette: JarvisDesignPalette { design.palette }

    var body: some View {
        VStack(spacing: 0) {
            JarvisCalendarSheetHeader(title: "Calendars", note: syncedText, closeTitle: "Close calendars") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.large) {
                    if model.needsConsent {
                        JarvisStatusBanner(
                            systemImage: "calendar.badge.exclamationmark",
                            title: "Only your main calendar is connected.",
                            message: "Other calendars need one more permission from Google."
                        )
                    }
                    if !model.failedCalendarIds.isEmpty {
                        JarvisStatusBanner(
                            systemImage: "exclamationmark.circle",
                            title: "Some calendars did not load:",
                            message: failedNames,
                            isBad: true
                        )
                    }
                    if model.calendarsFailed, model.calendars.isEmpty {
                        JarvisFailureNotice(
                            title: "The calendars did not load",
                            message: "Check the connection and try again.",
                            actionTitle: "Try again"
                        ) { Task { await model.loadCalendars() } }
                    } else {
                        googleGroup
                        icloudGroup
                    }
                    addAccountRow
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.bottom, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
            newEventsRow
                .padding(.horizontal, theme.spacing.large)
                .padding(.bottom, theme.spacing.small)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
        .sheet(isPresented: $showsAddAccount) { JarvisCalendarAddAccountSheet() }
        .task {
            await model.loadCalendars()
#if DEBUG && targetEnvironment(simulator)
            if ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-sheet=accounts") { showsAddAccount = true }
#endif
        }
    }

    private var syncedText: String? {
        model.lastSynced.map { "Synced " + model.format.time($0) }
    }

    private var failedNames: String {
        model.failedCalendarIds
            .map { id in model.calendars.first { $0.id == id }?.name ?? "a calendar" }
            .joined(separator: ", ")
    }

    @ViewBuilder private var googleGroup: some View {
        if !model.calendars.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                groupTitle("Google")
                ForEach(Array(model.calendars.enumerated()), id: \.element.id) { _, info in
                    calendarRow(info)
                }
            }
        }
    }

    private func groupTitle(_ title: String) -> some View {
        Text(title)
            .font(JarvisFont.font(size: 12, weight: .medium))
            .foregroundStyle(palette.inkMuted)
            .accessibilityAddTraits(.isHeader)
            .padding(.bottom, theme.spacing.xSmall)
    }

    /// iCloud has no connection in the backend yet, so the group says so instead of showing calendars.
    private var icloudGroup: some View {
        VStack(alignment: .leading, spacing: 0) {
            groupTitle("iCloud")
            Text("Not connected. iCloud calendars cannot be added yet.")
                .font(JarvisFont.font(size: 13))
                .foregroundStyle(palette.inkFaint)
        }
        .accessibilityIdentifier("calendar.calendars.icloud")
    }

    private func calendarRow(_ info: JarvisCalendarInfo) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: info), palette: palette)
        let binding = Binding(get: { model.isShown(info) }, set: { model.setShown(info, $0) })
        let label = info.isReadOnly ? "read only" : (info.isShared ? "shared" : nil)
        return HStack(spacing: theme.spacing.small) {
            RoundedRectangle(cornerRadius: JarvisCalendarMetrics.calendarSwatchRadius, style: .continuous)
                .fill(colour)
                .frame(width: JarvisCalendarMetrics.calendarDot, height: JarvisCalendarMetrics.calendarDot)
                .accessibilityHidden(true)
            Text(info.name)
                .font(JarvisFont.font(size: 14, weight: .medium))
                .foregroundStyle(palette.ink)
                .lineLimit(1)
            if let label {
                Text(label).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
            Spacer(minLength: 0)
            Toggle(isOn: binding) { EmptyView() }
                .toggleStyle(JarvisToggleStyle())
                .fixedSize()
                .accessibilityLabel(info.name)
                .accessibilityIdentifier("calendar.calendars.toggle")
        }
        .frame(minHeight: theme.size.touchTarget)
        .accessibilityElement(children: .contain)
    }

    private var addAccountRow: some View {
        Button { showsAddAccount = true } label: {
            HStack(spacing: theme.spacing.xSmall) {
                JarvisIcon(systemName: "plus")
                Text("Add an account").font(JarvisFont.font(size: 14, weight: .medium))
            }
            .foregroundStyle(palette.accentInk)
            .frame(minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("calendar.calendars.add")
    }

    @ViewBuilder private var newEventsRow: some View {
        if let target = model.newEventCalendar {
            VStack(spacing: 0) {
                JarvisDivider()
                HStack(spacing: theme.spacing.small) {
                    Text("New events go to")
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(palette.inkMuted)
                    Spacer(minLength: 0)
                    if model.writableCalendars.count > 1 {
                        Menu {
                            ForEach(model.writableCalendars) { info in
                                Button(info.name) { model.setNewEventCalendar(info) }
                            }
                        } label: {
                            HStack(spacing: theme.spacing.xSmall) {
                                Text(target.name).lineLimit(1)
                                JarvisIcon(systemName: "chevron.down")
                            }
                            .font(JarvisFont.font(size: 13, weight: .medium))
                            .foregroundStyle(palette.ink)
                            .padding(.horizontal, theme.spacing.small)
                            .frame(height: theme.size.touchTarget)
                            .contentShape(Rectangle())
                        }
                        .accessibilityLabel("Calendar for new events")
                        .accessibilityValue(target.name)
                        .accessibilityIdentifier("calendar.calendars.target")
                    } else {
                        Text(target.name).font(JarvisFont.font(size: 13, weight: .medium)).foregroundStyle(palette.ink)
                    }
                }
                .frame(minHeight: theme.size.touchTarget)
            }
            .accessibilityElement(children: .contain)
        }
    }
}

/// Which calendar an event is in, when there are more than three. Read-only calendars are not in the list.
struct JarvisCalendarPickerSheet: View {
    let model: JarvisCalendarModel
    let selectedId: String?
    let onSelect: (JarvisCalendarInfo) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var palette: JarvisDesignPalette { design.palette }

    var body: some View {
        VStack(spacing: 0) {
            JarvisCalendarSheetHeader(title: "Calendar", note: nil, closeTitle: "Close") { dismiss() }
            ScrollView {
                JarvisPanel(isFlush: true) {
                    VStack(spacing: 0) {
                        ForEach(Array(model.writableCalendars.enumerated()), id: \.element.id) { index, info in
                            row(info, isLast: index == model.writableCalendars.count - 1)
                        }
                    }
                }
                .padding(.horizontal, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium], dragIndicator: .visible)
        .accessibilityIdentifier("calendar.picker")
    }

    private func row(_ info: JarvisCalendarInfo, isLast: Bool) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: info), palette: palette)
        let isSelected = info.id == selectedId
        return Button {
            onSelect(info)
            dismiss()
        } label: {
            HStack(spacing: theme.spacing.small) {
                Circle().fill(colour)
                    .frame(width: JarvisCalendarMetrics.calendarDot, height: JarvisCalendarMetrics.calendarDot)
                Text(info.name)
                    .font(JarvisFont.font(size: 14, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if isSelected { JarvisIcon(systemName: "checkmark").foregroundStyle(palette.accentInk) }
            }
            .padding(.horizontal, theme.spacing.large)
            .frame(minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) { if !isLast { JarvisDivider() } }
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("calendar.picker.row")
    }
}

/// Adding an account, step 1 (ScreenPhoneCalendarAccounts). The backend connects neither a second Google account
/// nor iCloud yet, so both choices say that and nothing is faked.
struct JarvisCalendarAddAccountSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var palette: JarvisDesignPalette { design.palette }

    var body: some View {
        VStack(spacing: 0) {
            JarvisCalendarSheetHeader(title: "Add an account", note: nil, closeTitle: "Close") { dismiss() }
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.large) {
                    JarvisStatusBanner(
                        systemImage: "info.circle",
                        title: "Adding accounts is not available yet.",
                        message: "Jarvis cannot connect another account to the calendar today."
                    )
                    JarvisPanel(isFlush: true) {
                        VStack(spacing: 0) {
                            choice("Google", note: "Another Google account", isLast: false)
                            choice("iCloud", note: "Needs the Apple account and an app password", isLast: true)
                        }
                    }
                }
                .padding(.horizontal, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
        }
        .jarvisAmbientBackground()
        .jarvisSheetChrome(detents: [.medium], dragIndicator: .visible)
        .accessibilityIdentifier("calendar.addAccount")
    }

    private func choice(_ title: String, note: String, isLast: Bool) -> some View {
        HStack(spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(title).font(JarvisFont.font(size: 14, weight: .medium)).foregroundStyle(palette.ink)
                Text(note).font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
            }
            Spacer(minLength: 0)
            Text("Not available yet").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, JarvisCalendarMetrics.rowVertical)
        .overlay(alignment: .bottom) { if !isLast { JarvisDivider() } }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("calendar.addAccount.\(title.lowercased())")
    }
}

/// The title row of a Calendar sheet: the title, an optional note and Close.
struct JarvisCalendarSheetHeader: View {
    let title: String
    let note: String?
    let closeTitle: String
    let onClose: () -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(alignment: .top, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(title)
                    .jarvisType(.title)
                    .foregroundStyle(design.palette.ink)
                    .accessibilityAddTraits(.isHeader)
                if let note {
                    Text(note).font(JarvisFont.font(size: 12)).foregroundStyle(design.palette.inkFaint)
                }
            }
            Spacer(minLength: 0)
            JarvisSheetCloseButton(title: closeTitle, action: onClose)
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.vertical, theme.spacing.small)
    }
}
