import Foundation
import JarvisCore
import SwiftUI

/// A task in the Tasks page (`.jv-task`, ScreenPhoneTasks): the 3 by 14 priority mark, the checkbox, the title with
/// its list underneath, and the day or time at the end. The checkbox completes; the rest of the row opens the task
/// in place. Swipe actions are added by the page.
struct JarvisTaskListRow: View {
    let task: VaultTask
    let detail: String
    let meta: String?
    let isLate: Bool
    var isLocked = false
    let completeLabel: String
    let identifier: String
    let onToggle: () -> Void
    let onOpen: () -> Void
    var pin: JarvisTaskPinControl?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let palette = design.palette
        let wraps = typeSize.isAccessibilitySize
        HStack(spacing: JarvisTaskMetrics.gap) {
            RoundedRectangle(cornerRadius: JarvisTaskMetrics.markRadius, style: .continuous)
                .fill(markColor)
                .frame(width: JarvisTaskMetrics.markWidth, height: JarvisTaskMetrics.markHeight)
                .accessibilityHidden(true)
            Button(action: onToggle) {
                JarvisCheckMark(isChecked: false)
                    .frame(width: JarvisTaskMetrics.control, height: JarvisTaskMetrics.touch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .accessibilityLabel(completeLabel)
            .accessibilityIdentifier("\(identifier).complete")
            Button(action: onOpen) {
                HStack(spacing: JarvisTaskMetrics.gap) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(JarvisTaskTitle.formatted(task.text))
                            .font(JarvisFont.font(size: 14, weight: .medium))
                            .foregroundStyle(palette.ink)
                            .lineLimit(wraps ? nil : 1)
                            .multilineTextAlignment(.leading)
                        Text(detail)
                            .font(JarvisFont.font(size: 11.5))
                            .foregroundStyle(palette.inkFaint)
                            .lineLimit(1)
                        if wraps { metaText }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if !wraps { metaText }
                }
                .frame(minHeight: JarvisTaskMetrics.rowHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .accessibilityIdentifier("\(identifier).open")
            if let pin { JarvisTaskPinButton(pin: pin) }
        }
        .padding(.leading, JarvisTaskMetrics.inset)
        .padding(.trailing, pin == nil ? JarvisTaskMetrics.inset : JarvisTaskMetrics.gapSmall)
        .frame(minHeight: JarvisTaskMetrics.rowHeight)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }

    @ViewBuilder private var metaText: some View {
        if let meta {
            HStack(spacing: JarvisTaskMetrics.gapSmall) {
                if task.remindAtDue == true {
                    Image(systemName: JarvisTaskMetrics.bell).font(JarvisFont.font(size: 10, weight: .medium))
                        .accessibilityHidden(true)
                }
                Text(meta).font(JarvisFont.font(size: 12)).monospacedDigit()
            }
            .foregroundStyle(isLate ? design.palette.critical : design.palette.inkFaint)
        }
    }

    private var markColor: Color {
        let palette = design.palette
        switch task.priority {
        case .high: return palette.critical
        case .medium: return palette.caution
        case .normal: return palette.track
        }
    }
}

/// The short day text at the end of a row: a time or "Today", "Yesterday", "Tomorrow", a weekday for the coming
/// week, otherwise the date.
enum JarvisTaskMeta {
    private static let calendar: Calendar = {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
        return value
    }()

    static func text(for task: VaultTask, today: String, language: JarvisAppLanguage) -> String? {
        let time = task.dueTime.map { JarvisNotesLocalization.formattedDueTime($0, language: language) }
        guard let day = task.dueDate else { return time }
        if day == today { return time ?? JarvisNotesLocalization.string(.today, language: language) }
        let label: String
        if let date = parse(day), let base = parse(today) {
            let delta = calendar.dateComponents([.day], from: base, to: date).day ?? 0
            switch delta {
            case -1: label = JarvisNotesLocalization.string(.yesterday, language: language)
            case 1: label = JarvisNotesLocalization.string(.tomorrow, language: language)
            case 2...6: label = format(date, "EEE", language)
            default:
                let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: base)
                label = format(date, sameYear ? "d MMM" : "d MMM yyyy", language)
            }
        } else {
            label = day
        }
        return [label, time].compactMap { $0 }.joined(separator: " ")
    }

    private static func parse(_ value: String) -> Date? {
        let parts = value.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }

    private static func format(_ date: Date, _ template: String, _ language: JarvisAppLanguage) -> String {
        let formatter = DateFormatter()
        formatter.locale = language.locale
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter.string(from: date)
    }
}
