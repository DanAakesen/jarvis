import JarvisCore
import SwiftUI

/// The only two answers to a change that met a newer version in the calendar.
struct JarvisCalendarReviewChoices: View {
    let session: JarvisCalendarEditSession

    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(spacing: theme.spacing.small) {
            JarvisLargeButton(title: "Keep my changes", identifier: "calendar.editor.keepChanges") {
                session.keepMyChanges()
            }
            JarvisLargeButton(title: "Use calendar version", role: .plain, identifier: "calendar.editor.useLatest") {
                session.useLatest()
            }
        }
    }
}

/// "Review changes": what differs between the two versions, then the two choices. It has no close and cannot be swiped
/// away, so no other control competes with them.
struct JarvisCalendarReviewSheet: View {
    let session: JarvisCalendarEditSession
    let review: JarvisCalendarConflictReview
    let format: JarvisCalendarFormat

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.medium) {
                    Text("Review changes")
                        .jarvisType(.title)
                        .foregroundStyle(design.palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text(context)
                        .jarvisType(.bodySmall)
                        .foregroundStyle(design.palette.inkMuted)
                    if review.differences.isEmpty {
                        Text("Both versions show the same details.")
                            .jarvisType(.bodySmall)
                            .foregroundStyle(design.palette.ink)
                    } else {
                        version("My changes", review.mine, review.myRepeat, identifier: "calendar.review.mine")
                        version("Calendar version", review.latest, review.latestRepeat,
                                identifier: "calendar.review.calendar")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(theme.spacing.large)
            }
            JarvisCalendarReviewChoices(session: session)
                .padding(theme.spacing.large)
        }
        .jarvisSheetChrome(detents: [.large])
        .interactiveDismissDisabled()
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("calendar.review")
    }

    /// Which event and how far the choice reaches, without repeating what the versions below already show.
    private var context: String {
        var parts: [String] = []
        if !review.differences.contains(.title) { parts.append(review.mine.title) }
        switch review.scope {
        case .event?: parts.append("This event only")
        case .following?: parts.append("This and later events")
        case .all?: parts.append("All events in the series")
        case nil: break
        }
        if !review.differences.contains(.when) { parts.append(when(review.mine)) }
        return parts.joined(separator: " · ")
    }

    private func version(_ title: String, _ draft: CalendarEventDraft, _ rule: JarvisCalendarRecurrenceDraft?,
                         identifier: String) -> some View {
        JarvisPanel(title: title) {
            VStack(spacing: 0) {
                ForEach(Array(review.differences.enumerated()), id: \.element) { index, field in
                    JarvisKeyValueRow(label: label(field), value: value(field, draft, rule), showsTopDivider: index > 0)
                }
            }
        }
        .accessibilityIdentifier(identifier)
    }

    private func label(_ field: JarvisCalendarConflictReview.Field) -> String {
        switch field {
        case .title: "Title"
        case .when: "When"
        case .repeats: "Repeat"
        case .place: "Place"
        case .notes: "Notes"
        case .showAs: "Show as"
        case .reminders: "Remind"
        case .workCalendar: "Work calendar"
        case .noteLink: "Jarvis note"
        }
    }

    private func value(_ field: JarvisCalendarConflictReview.Field, _ draft: CalendarEventDraft,
                       _ rule: JarvisCalendarRecurrenceDraft?) -> String {
        switch field {
        case .title: draft.title
        case .when: when(draft)
        case .repeats: rule.map { repeats($0) } ?? "—"
        case .place: draft.location.isEmpty ? "—" : draft.location
        case .notes: draft.description.isEmpty ? "—" : draft.description
        case .showAs: draft.busy ? "Busy" : "Free"
        case .reminders: reminders(draft.reminders)
        case .workCalendar: draft.workMirror == true ? "Added" : "Not added"
        case .noteLink: draft.noteId == nil ? "—" : "Linked"
        }
    }

    private func when(_ draft: CalendarEventDraft) -> String {
        let first = format.fullDay(draft.start)
        if draft.allDay {
            let last = format.addDays(-1, to: draft.end)
            if format.isSameDay(draft.start, last) { return "\(first) · All day" }
            return "\(first) to \(format.fullDay(last)) · All day"
        }
        let start = "\(first) · \(format.time(draft.start))"
        if format.isSameDay(draft.start, draft.end) { return "\(start) to \(format.time(draft.end))" }
        return "\(start) to \(format.fullDay(draft.end)) · \(format.time(draft.end))"
    }

    private func repeats(_ rule: JarvisCalendarRecurrenceDraft) -> String {
        switch rule.choice {
        case .never: return "Does not repeat"
        case .other: return "Custom"
        default: break
        }
        var text = rule.interval == 1 ? "Every \(rule.unitName)" : "Every \(rule.interval) \(rule.unitNamePlural)"
        if rule.choice == .weekly, !rule.weekdays.isEmpty {
            var named = format.calendar
            named.locale = format.language.locale
            let symbols = named.shortWeekdaySymbols
            text += " on " + rule.weekdays.sorted().map { symbols[$0 - 1] }.joined(separator: ", ")
        }
        if rule.end == .onDate, let until = rule.until { text += " until \(format.dayMonthYear(until))" }
        if rule.end == .afterCount { text += ", \(rule.count) times" }
        return text
    }

    private func reminders(_ reminders: JarvisCalendarReminders) -> String {
        if reminders.useDefault { return "Calendar default" }
        if reminders.minutes.isEmpty { return "No reminder" }
        return reminders.minutes.sorted().map { format.reminder($0) }.joined(separator: ", ")
    }
}

private struct JarvisCalendarReviewItem: Identifiable {
    let id: UUID
    let session: JarvisCalendarEditSession
    let review: JarvisCalendarConflictReview
}

/// Presented by the page, not the editor row, so the choices appear even when that row is scrolled away.
private struct JarvisCalendarReviewPresentation: ViewModifier {
    let model: JarvisCalendarModel

    func body(content: Content) -> some View {
        // Read in the body, so a conflict that arrives later redraws this.
        let current: JarvisCalendarReviewItem? = model.editor.flatMap { session in
            session.conflictReview.map { JarvisCalendarReviewItem(id: session.identity, session: session, review: $0) }
        }
        content.sheet(item: Binding(get: { current }, set: { _ in })) { item in
            JarvisCalendarReviewSheet(session: item.session, review: item.review, format: model.format)
        }
    }
}

extension View {
    /// Opens "Review changes" over this view while its open event waits for the owner's choice.
    func jarvisCalendarReview(_ model: JarvisCalendarModel) -> some View {
        modifier(JarvisCalendarReviewPresentation(model: model))
    }
}
