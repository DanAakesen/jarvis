import JarvisCore
import SwiftUI

/// Month: the grid of the month with up to two pills per day, and the selected day's events under it.
struct JarvisCalendarMonth: View {
    let model: JarvisCalendarModel

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var palette: JarvisDesignPalette { design.palette }
    private var format: JarvisCalendarFormat { model.format }
    private var grid: [Date] { format.monthGrid(of: model.selectedDay) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.large) {
                VStack(spacing: 0) {
                    weekdayRow
                    let columns = Array(repeating: GridItem(.flexible(), spacing: 0), count: 7)
                    LazyVGrid(columns: columns, spacing: 0) {
                        ForEach(grid, id: \.self) { day in cell(day) }
                    }
                }
                .gesture(
                    DragGesture(minimumDistance: theme.spacing.xLarge).onEnded { value in
                        guard abs(value.translation.width) > abs(value.translation.height) else { return }
                        model.shift(by: value.translation.width < 0 ? 1 : -1)
                    }
                )
                selectedList
            }
            .padding(.horizontal, theme.spacing.small)
            .padding(.bottom, theme.spacing.xxLarge)
        }
        .scrollIndicators(.hidden)
        .refreshable { await model.load() }
        .accessibilityIdentifier("calendar.month")
    }

    private var weekdayRow: some View {
        HStack(spacing: 0) {
            ForEach(format.weekDays(of: model.selectedDay), id: \.self) { day in
                Text(format.weekdayShort(day))
                    .font(JarvisFont.font(size: 10.5))
                    .foregroundStyle(palette.inkMuted)
                    .frame(maxWidth: .infinity)
                    .accessibilityLabel(format.text(day, .dateTime.weekday(.wide)))
            }
        }
        .padding(.bottom, theme.spacing.xSmall)
    }

    private func cell(_ day: Date) -> some View {
        let entries = model.entries(on: day)
        let isToday = format.isSameDay(day, model.now)
        let isSelected = format.isSameDay(day, model.selectedDay)
        let inMonth = format.isInMonth(day, of: model.selectedDay)
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(JarvisCalendarMetrics.monthCellRadius), style: .continuous)
        let extra = entries.count - JarvisCalendarMetrics.monthPills
        return Button { model.selectedDay = day } label: {
            VStack(spacing: theme.spacing.xxSmall) {
                Text(format.dayNumber(day))
                    .font(JarvisFont.font(size: 12.5, weight: .medium))
                    .foregroundStyle(isToday ? palette.onAccent : (inMonth ? palette.ink : palette.inkFaint))
                    .frame(width: JarvisCalendarMetrics.monthDayCircle, height: JarvisCalendarMetrics.monthDayCircle)
                    .background(isToday ? palette.accent : Color.clear, in: Circle())
                ForEach(entries.prefix(JarvisCalendarMetrics.monthPills)) { entry in pill(entry, dimmed: !inMonth) }
                if extra > 0 {
                    Text("+\(extra)")
                        .font(JarvisFont.font(size: 8.5))
                        .foregroundStyle(palette.inkMuted)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, theme.spacing.xxSmall)
            .padding(.top, theme.spacing.xxSmall)
            .frame(maxWidth: .infinity, minHeight: JarvisCalendarMetrics.monthCellHeight, alignment: .top)
            .background(isSelected ? palette.fillSelected : Color.clear, in: shape)
            .overlay(shape.strokeBorder(isSelected ? palette.lineStrong : Color.clear, lineWidth: 1))
            .overlay(alignment: .top) { if !isSelected { JarvisDivider() } }
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(format.fullDay(day) + (entries.isEmpty ? "" : ", \(entries.count) events"))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("calendar.month.day.\(format.dayNumber(day))")
    }

    private func pill(_ entry: JarvisTodayCalendarEntry, dimmed: Bool) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        return Text(entry.title)
            .font(JarvisFont.font(size: 8.5, weight: .medium))
            .foregroundStyle(palette.ink)
            .lineLimit(1)
            .padding(.horizontal, theme.spacing.xxSmall)
            .frame(maxWidth: .infinity, minHeight: JarvisCalendarMetrics.monthPillHeight, alignment: .leading)
            .background(colour.mix(with: palette.surface, by: 1 - JarvisCalendarMetrics.monthPillMix),
                        in: RoundedRectangle(cornerRadius: theme.radius.tiny, style: .continuous))
            .opacity(dimmed ? JarvisCalendarMetrics.pastOpacity : 1)
    }

    // MARK: Selected day

    @ViewBuilder private var selectedList: some View {
        let day = model.selectedDay
        let entries = model.entries(on: day)
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisGroupHeading(title: format.fullDay(day), count: entries.count)
            if let session = model.editor, session.isNew {
                JarvisCalendarEditorBox(session: session, model: model, isShort: true)
            }
            if entries.isEmpty, model.editor == nil {
                JarvisEmptyState(title: "Nothing planned", message: "Press the plus to add an event.")
            }
            if !entries.isEmpty {
                JarvisPanel(isFlush: true) {
                    VStack(spacing: 0) {
                        ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                            if let session = model.editor, !session.isNew, session.occurrence.id == entry.id {
                                JarvisCalendarEditorBox(session: session, model: model, isShort: true)
                                    .padding(theme.spacing.small)
                            } else {
                                listRow(entry, isLast: index == entries.count - 1)
                            }
                        }
                    }
                }
            }
        }
        .padding(.horizontal, theme.spacing.small)
    }

    private func listRow(_ entry: JarvisTodayCalendarEntry, isLast: Bool) -> some View {
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        return Button { model.open(entry) } label: {
            HStack(spacing: theme.spacing.small) {
                Text(entry.isAllDay ? "All day" : format.time(entry.start))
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
                    Text([format.duration(entry), model.name(of: entry), entry.location]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(JarvisFont.font(size: 12))
                        .foregroundStyle(palette.inkFaint)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if model.isReadOnly(entry) {
                    JarvisIcon(systemName: "lock").foregroundStyle(palette.inkFaint)
                        .accessibilityLabel("Read only")
                }
            }
            .padding(.vertical, JarvisCalendarMetrics.rowVertical)
            .padding(.horizontal, theme.spacing.large)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) { if !isLast { JarvisDivider() } }
        .accessibilityIdentifier("calendar.month.event.\(entry.id)")
    }
}
