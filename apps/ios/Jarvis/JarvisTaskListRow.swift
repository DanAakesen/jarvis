import Foundation
import JarvisCore
import SwiftUI

/// Shared task anatomy, inside a native List so swipe completion remains available.
struct JarvisTaskListRow: View {
    private static let scopeDotSize: CGFloat = 7

    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    private let iconFontSize: CGFloat = 20
    @ScaledMetric(relativeTo: .body) private var iconFrameSize: CGFloat = 20
    @ScaledMetric(relativeTo: .subheadline) private var maximumDueWidth: CGFloat = 120
    let task: VaultTask
    let copy: JarvisNotesCopy
    let today: String
    let isFirst: Bool
    let isLast: Bool
    var accessibilityPrefix = "notes.task"
    let onOpen: () -> Void

    private var priorityColor: Color {
        switch task.priority {
        case .high: .red
        case .medium: JarvisPalette.shared.primaryColor
        case .normal: .secondary
        }
    }

    private var priority: String {
        switch task.priority {
        case .high: copy.priorityHigh
        case .medium: copy.priorityMedium
        case .normal: copy.priorityNormal
        }
    }

    private var scope: String { task.scope == .work ? copy.work : copy.personal }
    private var overdue: Bool { task.dueDate.map { $0 < today } ?? false }

    private var due: String? {
        let time = task.dueTime.map { JarvisNotesLocalization.formattedDueTime($0, language: copy.language) }
        guard let day = task.dueDate, day != today else { return time }
        let input = DateFormatter()
        input.locale = Locale(identifier: "en_US_POSIX")
        input.calendar = Calendar(identifier: .gregorian)
        input.timeZone = TimeZone(secondsFromGMT: 0)
        input.dateFormat = "yyyy-MM-dd"
        let date: String
        if let value = input.date(from: day) {
            let output = DateFormatter()
            output.locale = copy.language.locale
            output.calendar = input.calendar
            output.timeZone = input.timeZone
            output.setLocalizedDateFormatFromTemplate(day.prefix(4) == today.prefix(4) ? "EEE d MMM" : "d MMM yyyy")
            date = output.string(from: value)
        } else {
            date = day
        }
        return [date, time].compactMap { $0 }.joined(separator: " ")
    }

    private var shape: UnevenRoundedRectangle {
        UnevenRoundedRectangle(
            topLeadingRadius: isFirst ? theme.radius.surface : 0,
            bottomLeadingRadius: isLast ? theme.radius.surface : 0,
            bottomTrailingRadius: isLast ? theme.radius.surface : 0,
            topTrailingRadius: isFirst ? theme.radius.surface : 0
        )
    }

    var body: some View {
        JarvisRowButton(identifier: "\(accessibilityPrefix).open", action: onOpen) {
            JarvisThemeHStack(alignment: .center, spacing: .medium) {
                JarvisIcon(.checklist)
                    .jarvisThemeFont(points: iconFontSize, weight: .regular)
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
                    .frame(width: iconFrameSize + theme.spacing.xSmall,
                           height: iconFrameSize + theme.spacing.xSmall)
                    .accessibilityHidden(true)
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    title
                    if dynamicTypeSize.isAccessibilitySize {
                        metadata
                        dueLabel
                    } else {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            metadata
                            Spacer(minLength: theme.spacing.small)
                            dueLabel
                                .frame(maxWidth: maximumDueWidth, alignment: .trailing)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
            .jarvisListRow(separator: !isLast)
        }
        .accessibilityLabel(JarvisTaskTitle.plain(task.text))
        .accessibilityValue([scope, priority, due].compactMap { $0 }.joined(separator: ", "))
        .jarvisRowSurface(shape)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(accessibilityPrefix).row.\(task.id)")
    }

    private var title: some View {
        Text(JarvisTaskTitle.formatted(task.text))
            .font(.body)
            .foregroundStyle(JarvisTextTone.primary.style)
            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var metadata: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                scopeLabel
                priorityLabel
            }
            VStack(alignment: .leading, spacing: 2) {
                scopeLabel
                priorityLabel
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .font(.footnote)
        .foregroundStyle(JarvisTextTone.secondary.style)
    }

    private var scopeLabel: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(task.scope == .work ? JarvisPalette.shared.primaryColor : JarvisNotesFolderPalette.personal)
                .frame(width: Self.scopeDotSize, height: Self.scopeDotSize)
                .accessibilityHidden(true)
            Text(scope).fixedSize()
        }
    }

    @ViewBuilder private var priorityLabel: some View {
        if task.priority != .normal {
            // List's automatic Label style can hide the word and give the symbol
            // an expanded row proposal. Keep this compact metadata explicit.
            HStack(spacing: 3) {
                JarvisIcon(.flag).accessibilityHidden(true)
                Text(priority)
            }
            .foregroundStyle(priorityColor)
            .fixedSize()
        }
    }

    @ViewBuilder private var dueLabel: some View {
        if let due {
            Text(due)
                .font(.subheadline)
                .multilineTextAlignment(dynamicTypeSize.isAccessibilitySize ? .leading : .trailing)
        .foregroundStyle(overdue ? JarvisStatusRole.overdue.color : Color.secondary)
        }
    }
}
