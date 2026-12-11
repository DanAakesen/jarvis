import JarvisCore
import SwiftUI

/// Agenda: a strip of the week above the next days as lists, with the event being edited open inside its row.
struct JarvisCalendarAgenda: View {
    let model: JarvisCalendarModel
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var palette: JarvisDesignPalette { design.palette }
    private var format: JarvisCalendarFormat { model.format }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.large) {
                weekStrip
                if let session = model.editor, session.isNew {
                    JarvisCalendarEditorBox(session: session, model: model)
                }
                ForEach(shownDays, id: \.self) { day in dayGroup(day) }
                if model.truncated {
                    Text("Only the first events of this period are shown.")
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkFaint)
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, theme.spacing.xxLarge)
        }
        .scrollIndicators(.hidden)
        .refreshable { await model.load() }
        .accessibilityIdentifier("calendar.agenda")
    }

    /// The selected day and every later day of the window that has events.
    private var shownDays: [Date] {
        let window = model.window
        var days: [Date] = []
        var day = model.selectedDay
        while day < window.end {
            if format.isSameDay(day, model.selectedDay) || !model.entries(on: day).isEmpty { days.append(day) }
            day = format.addDays(1, to: day)
        }
        return days
    }

    // MARK: Week strip

    private var weekStrip: some View {
        HStack(spacing: theme.spacing.xxSmall) {
            ForEach(format.weekDays(of: model.selectedDay), id: \.self) { day in stripButton(day) }
        }
        .gesture(
            DragGesture(minimumDistance: theme.spacing.xLarge).onEnded { value in
                if value.translation.width < -theme.spacing.xxLarge { model.shift(by: 1) }
                if value.translation.width > theme.spacing.xxLarge { model.shift(by: -1) }
            }
        )
        .jarvisMotion(.fast, value: model.selectedDay)
    }

    private func stripButton(_ day: Date) -> some View {
        let isSelected = format.isSameDay(day, model.selectedDay)
        let isToday = format.isSameDay(day, model.now)
        let slots = Array(Set(model.entries(on: day).map { model.colourSlot(for: $0) })).sorted().prefix(3)
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        return Button { model.selectedDay = day } label: {
            VStack(spacing: theme.spacing.xxSmall) {
                Text(format.weekdayShort(day))
                    .font(JarvisFont.font(size: 11))
                    .foregroundStyle(palette.inkMuted)
                Text(format.dayNumber(day))
                    .font(JarvisFont.font(size: 16, weight: .semibold))
                    .foregroundStyle(isToday ? palette.accentInk : palette.ink)
                HStack(spacing: theme.spacing.xxSmall) {
                    ForEach(Array(slots), id: \.self) { slot in
                        Circle()
                            .fill(JarvisCalendarPalette.colour(slot: slot, palette: palette))
                            .frame(width: JarvisCalendarMetrics.stripDot, height: JarvisCalendarMetrics.stripDot)
                    }
                }
                .frame(height: JarvisCalendarMetrics.stripDot)
            }
            .frame(maxWidth: .infinity, minHeight: JarvisCalendarMetrics.stripButtonHeight)
            .background(isSelected ? palette.fillSelected : Color.clear, in: shape)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(format.fullDay(day))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("calendar.strip.\(format.dayNumber(day))")
    }

    // MARK: Days

    private func heading(_ day: Date) -> String {
        if format.isSameDay(day, model.now) { return "Today · " + format.fullDay(day) }
        if format.isSameDay(day, format.addDays(1, to: model.now)) { return "Tomorrow · " + format.weekdayAndDay(day) }
        return format.fullDay(day)
    }

    @ViewBuilder private func dayGroup(_ day: Date) -> some View {
        let entries = model.entries(on: day)
        let allDay = entries.filter(\.isAllDay)
        let timed = entries.filter { !$0.isAllDay }
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisGroupHeading(title: heading(day), count: entries.count)
            if entries.isEmpty {
                JarvisEmptyState(title: "Nothing planned", message: "Press the plus to add an event.")
            }
            if !allDay.isEmpty {
                ForEach(allDay) { entry in
                    if let session = model.editor, !session.isNew, session.occurrence.id == entry.id {
                        JarvisCalendarEditorBox(session: session, model: model)
                    } else {
                        allDayChip(entry)
                    }
                }
            }
            if !timed.isEmpty {
                JarvisPanel(isFlush: true) {
                    VStack(spacing: 0) {
                        ForEach(Array(timed.enumerated()), id: \.element.id) { index, entry in
                            if let session = model.editor, !session.isNew, session.occurrence.id == entry.id {
                                JarvisCalendarEditorBox(session: session, model: model)
                                    .padding(theme.spacing.small)
                            } else {
                                row(entry, day: day, isLast: index == timed.count - 1)
                            }
                        }
                    }
                }
            }
        }
    }

    private func allDayChip(_ entry: JarvisTodayCalendarEntry) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        let shape = RoundedRectangle(cornerRadius: theme.radius.control, style: .continuous)
        return Button { model.open(entry) } label: {
            HStack(spacing: theme.spacing.xSmall) {
                Circle().fill(colour)
                    .frame(width: JarvisCalendarMetrics.stripDot, height: JarvisCalendarMetrics.stripDot)
                Text(entry.title)
                    .font(JarvisFont.font(size: 13, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Text("All day").font(JarvisFont.font(size: 12)).foregroundStyle(palette.inkFaint)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, theme.spacing.small)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
            .background(colour.mix(with: palette.surface, by: 1 - JarvisCalendarMetrics.blockMix), in: shape)
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("calendar.agenda.event.\(entry.id)")
    }

    private func row(_ entry: JarvisTodayCalendarEntry, day: Date, isLast: Bool) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        let isPast = entry.end < model.now
        let isNext = isNextEntry(entry, on: day)
        let parts = [format.duration(entry), model.name(of: entry), entry.location]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
        return Button { model.open(entry) } label: {
            HStack(alignment: .center, spacing: theme.spacing.small) {
                Text(format.time(entry.start))
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(palette.inkMuted)
                    .monospacedDigit()
                    .frame(width: JarvisCalendarMetrics.timeColumn, alignment: .leading)
                Capsule().fill(colour)
                    .frame(width: JarvisCalendarMetrics.colourBar, height: JarvisCalendarMetrics.rowBarHeight)
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(entry.title)
                        .font(JarvisFont.font(size: 13, weight: .medium))
                        .foregroundStyle(palette.ink)
                        .lineLimit(1)
                    Text(parts.joined(separator: " · "))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkFaint)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if model.hasDraft(entry) {
                    JarvisInlineTag(title: "Waiting to be sent", isAccent: true)
                }
                if entry.isRepeating {
                    JarvisIcon(systemName: "repeat").foregroundStyle(palette.inkFaint)
                        .accessibilityLabel("Repeats")
                }
                if model.isReadOnly(entry) {
                    JarvisIcon(systemName: "lock").foregroundStyle(palette.inkFaint)
                        .accessibilityLabel("Read only")
                }
                if isNext {
                    Text(format.untilText(from: model.now, to: entry.start))
                        .font(JarvisFont.font(size: 12, weight: .medium))
                        .foregroundStyle(palette.accentInk)
                }
            }
            .padding(.vertical, JarvisCalendarMetrics.rowVertical)
            .padding(.horizontal, theme.spacing.large)
            .opacity(isPast ? JarvisCalendarMetrics.pastOpacity : 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) { if !isLast { JarvisDivider() } }
        .accessibilityIdentifier("calendar.agenda.event.\(entry.id)")
    }

    private func isNextEntry(_ entry: JarvisTodayCalendarEntry, on day: Date) -> Bool {
        guard format.isSameDay(day, model.now) else { return false }
        let upcoming = model.entries(on: day).filter { !$0.isAllDay && $0.start > model.now }
        return upcoming.first?.id == entry.id
    }
}
