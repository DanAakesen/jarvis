import JarvisCore
import SwiftUI
import UIKit

/// The day view: a gutter of hours and `JarvisCalendarMetrics.spanDays` day columns from the model's first day, on the
/// `JarvisCalendarMetrics.hourHeight` scale (#2455: five days, so each column is wide enough to read). Hold an empty
/// slot to create, hold an event and drag to move it, tap an event to edit it in a box at the event. The all-day row
/// uses the same gutter: its label sits where the hour labels sit, and its events span the day columns they cover.
/// Every measure follows the number of days; nothing assumes seven.
struct JarvisCalendarDays: View {
    let model: JarvisCalendarModel

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @State private var interaction = JarvisCalendarEventMoveSession()
    @State private var hold: Hold?
    @State private var placed = false
    @ScaledMetric(relativeTo: .caption) private var allDayLane = JarvisCalendarMetrics.minimumEventHeight
    @ScaledMetric(relativeTo: .caption) private var gridTop = JarvisCalendarMetrics.gridTopInset
    @ScaledMetric(relativeTo: .body) private var gutter = JarvisCalendarMetrics.gutterWidth

    private struct CalendarWindowKey: Equatable {
        let selectedDay: Date
        let firstDay: Date
    }

    private struct Hold: Equatable {
        let day: Date
        let minutes: Int
    }

    private var dragging: String? { interaction.activeEventID }
    private var shift: CGSize {
        CGSize(width: interaction.translationWidth, height: interaction.translationHeight)
    }
    private var windowKey: CalendarWindowKey {
        CalendarWindowKey(selectedDay: model.selectedDay, firstDay: model.firstDay)
    }
    private var movableVisibleTimedEventIDs: Set<String> {
        var ids: Set<String> = []
        for day in days {
            for entry in model.entries(on: day) where !entry.isAllDay && !model.isReadOnly(entry) {
                ids.insert(entry.calendarEventKey)
            }
        }
        return ids
    }

    private struct Slot: Identifiable {
        let entry: JarvisTodayCalendarEntry
        let start, end: CGFloat
        let lane: Int
        var lanes: Int
        var id: String { entry.calendarEventKey }
    }

    /// An all-day event across the days shown: the first and last day column it covers and its lane in the row.
    private struct AllDaySpan: Identifiable {
        let entry: JarvisTodayCalendarEntry
        let first, last: Int
        var lane = 0
        var id: String { entry.calendarEventKey }
    }

    private var palette: JarvisDesignPalette { design.palette }
    private var format: JarvisCalendarFormat { model.format }
    private var days: [Date] { model.spanDays }
    private var dayCount: CGFloat { CGFloat(max(1, days.count)) }
    private var hour: CGFloat { JarvisCalendarMetrics.hourHeight }
    private var gridHeight: CGFloat { 24 * hour }

    var body: some View {
        VStack(spacing: 0) {
            dayHeads
            // All-day events take a row only while a day shown has one (#2455): no label and no empty row, so the
            // hours keep the room. Paging to days with or without one shows or hides the row with the page's motion.
            let spans = allDaySpans
            if !spans.isEmpty {
                allDayRow(spans)
                    .jarvisTypeBoundary()
                    .transition(.opacity)
            }
            JarvisDivider()
            GeometryReader { viewport in
                ScrollViewReader { proxy in
                    ScrollView {
                        // The grid is erased at its boundary (#2454), so the day view's body type stays small.
                        grid(width: viewport.size.width, viewport: viewport.size.height)
                            .jarvisTypeBoundary()
                    }
                    .scrollIndicators(.hidden)
                    // Lock vertical scrolling only once a deliberate hold-move or blank-slot hold has begun.
                    .scrollDisabled(interaction.isHandlingInteraction)
                    // The day view's identifier sits on its scroll view, a container VoiceOver does not stop on, so
                    // the day heads and events keep their own.
                    .accessibilityIdentifier("calendar.days")
                    .refreshable { await model.load() }
                    .task(id: model.editor?.occurrence.id) {
                        if let session = model.editor {
                            // The grid gains its room for the box in this update; scroll once it has, and again
                            // shortly after in case the first pass ran before the new height was laid out.
                            let target = hourId(editorGeometry(session, viewport: viewport.size.height).hour)
                            await Task.yield()
                            proxy.scrollTo(target, anchor: .top)
                            try? await Task.sleep(for: .milliseconds(120))
                            if !Task.isCancelled { proxy.scrollTo(target, anchor: .top) }
                        } else if !placed {
                            proxy.scrollTo(hourId(JarvisCalendarMetrics.initialHour), anchor: .top)
                        }
                        placed = true
                    }
                }
            }
        }
        .padding(.trailing, theme.spacing.small)
        .jarvisMotion(.base, value: allDaySpans.isEmpty)
        // Moving an event or holding a slot keeps the sideways paging out of the way.
        .onChange(of: interaction.isHandlingInteraction) { _, handling in model.isHandlingEvent = handling }
        .onChange(of: windowKey) { _, _ in resetInteraction() }
        .onChange(of: movableVisibleTimedEventIDs) { _, ids in reconcileVisibleEvents(ids) }
        .onChange(of: model.editor?.occurrence.id) { _, editorID in
            if editorID != nil { resetInteraction() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { resetInteraction() }
        }
        .onDisappear { resetInteraction() }
    }

    private func resetInteraction() {
        _ = interaction.cancelInteraction()
        hold = nil
        model.isHandlingEvent = interaction.isHandlingInteraction
    }

    private func reconcileVisibleEvents(_ visibleIDs: Set<String>) {
        if interaction.reconcileVisibleTimedEvents(visibleIDs) {
            model.isHandlingEvent = interaction.isHandlingInteraction
        }
    }

    private func handleEventBlockDisappear(_ eventID: String) {
        if interaction.handleBlockDisappear(eventID: eventID) {
            model.isHandlingEvent = interaction.isHandlingInteraction
        }
    }

    private func hourId(_ value: Int) -> String { "calendar.hour.\(value)" }

    // MARK: Header

    private var dayHeads: some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: gutter)
            ForEach(days, id: \.self) { day in
                let isToday = format.isSameDay(day, model.now)
                let isSelected = format.isSameDay(day, model.selectedDay)
                Button { model.selectedDay = day } label: {
                    VStack(spacing: theme.spacing.xxSmall) {
                        Text(format.weekdayShort(day))
                            .font(JarvisFont.font(size: 10.5))
                            .foregroundStyle(palette.inkMuted)
                        Text(format.dayNumber(day))
                            .font(JarvisFont.font(size: 12.5, weight: .medium))
                            .foregroundStyle(isToday ? palette.onAccent : palette.ink)
                            .frame(width: JarvisCalendarMetrics.weekHeaderCircle, height: JarvisCalendarMetrics.weekHeaderCircle)
                            .background(isToday ? palette.accent : (isSelected ? palette.fillSelected : Color.clear), in: Circle())
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(format.fullDay(day))
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                .accessibilityIdentifier("calendar.days.day.\(format.dayNumber(day))")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, theme.spacing.xSmall)
    }

    /// Every all-day event of the days shown once, spanning the columns it covers, packed into as few lanes as fit.
    private var allDaySpans: [AllDaySpan] {
        var spans: [AllDaySpan] = []
        for (index, day) in days.enumerated() {
            for entry in model.entries(on: day) where entry.isAllDay {
                if let found = spans.firstIndex(where: { $0.entry.calendarEventKey == entry.calendarEventKey }) {
                    spans[found] = AllDaySpan(entry: entry, first: spans[found].first, last: index)
                } else {
                    spans.append(AllDaySpan(entry: entry, first: index, last: index))
                }
            }
        }
        spans.sort { ($0.first, $1.last - $1.first) < ($1.first, $0.last - $0.first) }
        var laneEnds: [Int] = []
        for index in spans.indices {
            let lane = laneEnds.firstIndex { $0 < spans[index].first } ?? laneEnds.count
            if lane == laneEnds.count { laneEnds.append(spans[index].last) } else { laneEnds[lane] = spans[index].last }
            spans[index].lane = lane
        }
        return spans
    }

    /// The all-day events of the days shown, in as few lanes as they fit, each lane one compact event high. The
    /// gutter is left empty so the columns line up with the grid's.
    private func allDayRow(_ spans: [AllDaySpan]) -> some View {
        let lanes = CGFloat((spans.map(\.lane).max() ?? 0) + 1)
        let gap = theme.spacing.xxSmall
        let height = lanes * allDayLane + max(0, lanes - 1) * gap
        return HStack(alignment: .top, spacing: 0) {
            // Fixed on both axes: a clear spacer of open height would take every point the row is offered.
            Color.clear.frame(width: gutter, height: height)
            GeometryReader { proxy in
                let column = max(1, proxy.size.width / dayCount)
                ZStack(alignment: .topLeading) {
                    ForEach(spans) { span in
                        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: span.entry), palette: palette)
                        Button { model.open(span.entry) } label: {
                            JarvisCalendarEventBlock(title: span.entry.title, tone: .calendar(colour), height: allDayLane)
                        }
                        .buttonStyle(.plain)
                        .frame(width: max(1, CGFloat(span.last - span.first + 1) * column - JarvisCalendarMetrics.eventInset * 2))
                        .offset(x: CGFloat(span.first) * column + JarvisCalendarMetrics.eventInset,
                                y: CGFloat(span.lane) * (allDayLane + gap))
                        .accessibilityLabel("\(span.entry.title), all day")
                        .accessibilityIdentifier("calendar.days.event.\(span.entry.id)")
                    }
                }
                .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
            }
            .frame(height: height)
        }
        .padding(.vertical, theme.spacing.xxSmall)
    }

    // MARK: Grid

    private func grid(width: CGFloat, viewport: CGFloat) -> some View {
        let column = max(1, (width - gutter) / dayCount)
        return ZStack(alignment: .topLeading) {
            // The scroll targets start a `gridTop` above their hour line, so the label centred on the first visible
            // line is never cut by the top of the scroll area.
            VStack(spacing: 0) {
                ForEach(0..<24, id: \.self) { index in
                    Color.clear.frame(height: hour).id(hourId(index))
                }
            }
            .accessibilityHidden(true)
            hours(column: column, width: width, viewport: viewport)
                .padding(.top, gridTop)
        }
        .frame(width: width, height: gridTop + gridHeight + (model.editor == nil ? 0 : viewport), alignment: .topLeading)
    }

    /// The hour lines sit exactly on the hour (where events start) with their labels centred on them in the gutter.
    private func hours(column: CGFloat, width: CGFloat, viewport: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            VStack(spacing: 0) {
                ForEach(0..<24, id: \.self) { index in
                    HStack(spacing: theme.spacing.xxSmall) {
                        Text(index == 0 ? "" : String(format: "%02d", index))
                            .jarvisType(.gridLabel)
                            .foregroundStyle(palette.inkFaint)
                            .monospacedDigit()
                            .frame(width: gutter - theme.spacing.xxSmall, alignment: .trailing)
                        Rectangle().fill(palette.grid).frame(height: JarvisCalendarMetrics.eventRing)
                    }
                    .alignmentGuide(.top) { $0[VerticalAlignment.center] }
                    .frame(height: hour, alignment: .top)
                }
            }
            columnRules(column: column)
            blankPress(column: column)
            ForEach(Array(days.enumerated()), id: \.element) { index, day in
                dayColumn(day: day, index: index, column: column)
            }
            nowLine(column: column)
            dragTime()
            holdBlock(column: column)
            newEventBlock(column: column)
            editorBox(width: width, viewport: viewport)
        }
        .frame(width: width, height: gridHeight + (model.editor == nil ? 0 : viewport), alignment: .topLeading)
    }

    private func columnRules(column: CGFloat) -> some View {
        ZStack(alignment: .topLeading) {
            ForEach(Array(days.enumerated()), id: \.element) { index, day in
                if format.isSameDay(day, model.now) {
                    Rectangle().fill(palette.accent.opacity(JarvisCalendarMetrics.todayWash))
                        .frame(width: column, height: gridHeight)
                        .offset(x: gutter + CGFloat(index) * column)
                }
            }
            ForEach(0..<days.count, id: \.self) { index in
                Rectangle().fill(palette.grid)
                    .frame(width: JarvisCalendarMetrics.eventRing, height: gridHeight)
                    .offset(x: gutter + CGFloat(index) * column)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func nowLine(column: CGFloat) -> some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            if let index = days.firstIndex(where: { format.isSameDay($0, context.date) }) {
                let y = format.clock(context.date) * hour
                ZStack(alignment: .leading) {
                    Rectangle().fill(palette.critical)
                        .frame(width: column, height: JarvisCalendarMetrics.nowLineHeight)
                    Circle().fill(palette.critical)
                        .frame(width: JarvisCalendarMetrics.nowDot, height: JarvisCalendarMetrics.nowDot)
                        .offset(x: -JarvisCalendarMetrics.nowDot / 2)
                }
                .offset(x: gutter + CGFloat(index) * column, y: y - JarvisCalendarMetrics.nowLineHeight / 2)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    // MARK: Events

    private func slots(_ day: Date) -> [Slot] {
        guard let range = model.calendar.dateInterval(of: .day, for: day) else { return [] }
        let entries = model.entries(on: day).filter { !$0.isAllDay }
        var output: [Slot] = []
        var group: [Slot] = []
        var ends: [Date] = []
        func flush() {
            output += group.map { item in
                var copy = item
                copy.lanes = ends.count
                return copy
            }
            group.removeAll()
            ends.removeAll()
        }
        for entry in entries {
            if let last = ends.max(), entry.start >= last { flush() }
            let lane = ends.firstIndex { $0 <= entry.start } ?? ends.count
            if lane == ends.count { ends.append(entry.end) } else { ends[lane] = entry.end }
            let start: CGFloat = entry.start <= range.start ? 0 : format.clock(entry.start)
            let end: CGFloat = entry.end >= range.end ? 24 : format.clock(entry.end)
            group.append(Slot(entry: entry, start: start, end: max(start + 0.05, end), lane: lane, lanes: 1))
        }
        flush()
        return output
    }

    @ViewBuilder private func dayColumn(day: Date, index: Int, column: CGFloat) -> some View {
        let daySlots = slots(day)
        ForEach(daySlots) { slot in
            let width = column / CGFloat(slot.lanes)
            let isActive = dragging == slot.id
            eventBlock(slot, width: width, column: column, coversEarlier: coversEarlier(slot, in: daySlots))
                .offset(
                    x: gutter + CGFloat(index) * column + CGFloat(slot.lane) * width + (isActive ? shift.width : 0),
                    y: slot.start * hour + (isActive ? shift.height : 0)
                )
                .zIndex(isActive ? 2 : 1)
        }
    }

    /// A short event is drawn taller than it lasts, so the next one lies over its text.
    private func coversEarlier(_ slot: Slot, in slots: [Slot]) -> Bool {
        slots.contains { other in
            other.id != slot.id && other.entry.end <= slot.entry.start
                && other.start * hour + JarvisCalendarMetrics.minimumEventHeight > slot.start * hour
        }
    }

    private func eventBlock(_ slot: Slot, width: CGFloat, column: CGFloat, coversEarlier: Bool) -> some View {
        let entry = slot.entry
        let colour = JarvisCalendarPalette.colour(slot: model.colourSlot(for: entry), palette: palette)
        let height = max(JarvisCalendarMetrics.minimumEventHeight, (slot.end - slot.start) * hour - JarvisCalendarMetrics.eventInset)
        let shape = RoundedRectangle(cornerRadius: theme.radius.scaled(JarvisCalendarMetrics.eventRadius), style: .continuous)
        let isPast = entry.end < model.now
        let isActive = dragging == entry.calendarEventKey
        return ZStack(alignment: .topLeading) {
            if isActive {
                shape.strokeBorder(colour, style: StrokeStyle(lineWidth: JarvisCalendarMetrics.eventRing, dash: [3, 3]))
                    .frame(width: max(1, width - JarvisCalendarMetrics.eventInset), height: height)
                    .offset(x: -shift.width, y: -shift.height)
            }
            JarvisCalendarEventBlock(
                title: entry.title,
                detail: height > hour * 0.9 && slot.lanes == 1 ? format.time(entry.start) : nil,
                tone: .calendar(colour),
                height: height,
                titleLines: slot.lanes > 1 ? 1 : (height > hour * 1.4 ? 3 : (height > hour ? 2 : 1)),
                isSolid: isActive || coversEarlier
            )
            .frame(width: max(1, width - JarvisCalendarMetrics.eventInset), height: height, alignment: .topLeading)
            .opacity(isPast && !isActive ? JarvisCalendarMetrics.pastOpacity : 1)
            .contentShape(shape)
            .onTapGesture {
                guard interaction.canOpenOnTap(
                    now: Date(),
                    cooldown: JarvisCalendarMetrics.eventMoveTapCooldown
                ) else { return }
                model.open(entry)
            }
            .gesture(moveRecognizer(entry, column: column))
        }
        .onDisappear { handleEventBlockDisappear(entry.calendarEventKey) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(entry.title), \(format.time(entry.start))")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { model.open(entry) }
        .accessibilityIdentifier("calendar.days.event.\(entry.id)")
    }

    /// Hold an editable timed event still, then drag it to a new time or day. Uses a native UIKit long press
    /// (`JarvisCalendarMoveRecognizer`) instead of SwiftUI `LongPressGesture.sequenced(before: DragGesture)` so
    /// UIKit resolves touches against the parent `ScrollView` pan gesture (#2395 pattern): an ordinary vertical
    /// swipe starting on any event (including read-only and overlapping blocks) scrolls the grid immediately.
    private func moveRecognizer(_ entry: JarvisTodayCalendarEntry, column: CGFloat) -> JarvisCalendarMoveRecognizer {
        let isEnabled = interaction.canRecognizeMove(
            eventID: entry.calendarEventKey,
            isReadOnly: model.isReadOnly(entry),
            isEditorOpen: model.editor != nil
        )
        return JarvisCalendarMoveRecognizer(
            minimumDuration: JarvisCalendarMetrics.eventMoveHoldDuration,
            allowableMovement: JarvisCalendarMetrics.eventMoveAllowableMovement,
            isEnabled: isEnabled,
            resetGeneration: interaction.resetGeneration,
            onBegin: {
                let token = interaction.beginMove(
                    eventID: entry.calendarEventKey,
                    isReadOnly: model.isReadOnly(entry),
                    isEditorOpen: model.editor != nil
                )
                model.isHandlingEvent = interaction.isHandlingInteraction
                return token
            },
            onMove: { token, translation in
                interaction.updateMove(
                    token: token,
                    eventID: entry.calendarEventKey,
                    translationWidth: Double(translation.width),
                    translationHeight: Double(translation.height)
                )
            },
            onEnd: { token, translation in
                let target = interaction.endMove(
                    token: token,
                    eventID: entry.calendarEventKey,
                    translationWidth: translation.map { Double($0.width) },
                    translationHeight: translation.map { Double($0.height) },
                    start: entry.start,
                    columnWidth: Double(column),
                    hourHeight: Double(hour),
                    snapMinutes: JarvisCalendarMetrics.snapMinutes,
                    isReadOnly: model.isReadOnly(entry),
                    calendar: model.calendar,
                    now: Date()
                )
                model.isHandlingEvent = interaction.isHandlingInteraction
                if let target {
                    model.requestMove(entry, to: target)
                }
            }
        )
    }

    /// While an event is dragged its new start shows at the left edge, on the line it would land on.
    @ViewBuilder private func dragTime() -> some View {
        if let id = dragging, let entry = model.events.first(where: { $0.calendarEventKey == id }) {
            let minutes = JarvisCalendarEventMove.snappedMinutes(
                translationHeight: Double(shift.height),
                hourHeight: Double(hour),
                snapMinutes: JarvisCalendarMetrics.snapMinutes
            )
            let start = model.calendar.date(byAdding: .minute, value: minutes, to: entry.start) ?? entry.start
            Text(format.time(start))
                .font(JarvisFont.font(.gridLabel, weight: .semibold))
                .foregroundStyle(palette.accentInk)
                .monospacedDigit()
                .frame(width: gutter, alignment: .trailing)
                .offset(y: format.clock(entry.start) * hour + CGFloat(minutes) / 60 * hour)
                .zIndex(3)
                .allowsHitTesting(false)
        }
    }

    // MARK: Hold to create

    private func blankPress(column: CGFloat) -> some View {
        JarvisCalendarBlankPress(
            isEnabled: dragging == nil && model.editor == nil,
            resetGeneration: interaction.resetGeneration,
            onBegin: {
                let token = interaction.beginBlankHold(isEditorOpen: model.editor != nil)
                model.isHandlingEvent = interaction.isHandlingInteraction
                return token
            },
            update: { token, state, point in
                switch state {
                case .began, .changed:
                    guard interaction.isActiveBlankHold(token: token), model.editor == nil else { return }
                    if let target = slot(at: point, column: column) {
                        hold = target
                    } else {
                        _ = interaction.endBlankHold(token: token)
                        hold = nil
                        model.isHandlingEvent = interaction.isHandlingInteraction
                    }
                case .ended:
                    guard interaction.endBlankHold(token: token) else { return }
                    let chosen = hold != nil && model.editor == nil ? slot(at: point, column: column) : nil
                    hold = nil
                    model.isHandlingEvent = interaction.isHandlingInteraction
                    if let chosen {
                        model.create(on: chosen.day, minutes: chosen.minutes,
                                     endMinutes: min(24 * 60 - 1, chosen.minutes + JarvisCalendarMetrics.defaultEventMinutes))
                    }
                default:
                    if interaction.endBlankHold(token: token) {
                        hold = nil
                        model.isHandlingEvent = interaction.isHandlingInteraction
                    }
                }
            }
        )
        .frame(width: column * dayCount, height: gridHeight)
        .offset(x: gutter)
        .accessibilityHidden(true)
    }

    private func slot(at point: CGPoint, column: CGFloat) -> Hold? {
        guard column > 0, !days.isEmpty else { return nil }
        let index = min(days.count - 1, max(0, Int(floor(point.x / column))))
        let quarter = min(95, max(0, Int((point.y / hour * 4).rounded(.down))))
        return Hold(day: days[index], minutes: quarter * JarvisCalendarMetrics.snapMinutes)
    }

    @ViewBuilder private func holdBlock(column: CGFloat) -> some View {
        if let hold, let index = days.firstIndex(where: { format.isSameDay($0, hold.day) }) {
            draftBlock(index: index, minutes: hold.minutes, length: JarvisCalendarMetrics.defaultEventMinutes, column: column,
                       label: format.time(format.dateSetting(day: hold.day, minutes: hold.minutes)))
        }
    }

    @ViewBuilder private func newEventBlock(column: CGFloat) -> some View {
        if let session = model.editor, session.isNew,
           let index = days.firstIndex(where: { format.isSameDay($0, session.occurrence.start) }) {
            let start = session.occurrence.start
            draftBlock(index: index, minutes: Int(format.clock(start) * 60),
                       length: max(JarvisCalendarMetrics.snapMinutes, Int(session.occurrence.end.timeIntervalSince(start) / 60)),
                       column: column, label: session.occurrence.title.isEmpty ? format.time(start) : session.occurrence.title)
        }
    }

    private func draftBlock(index: Int, minutes: Int, length: Int, column: CGFloat, label: String) -> some View {
        let height = max(JarvisCalendarMetrics.minimumEventHeight, CGFloat(length) / 60 * hour)
        return JarvisCalendarEventBlock(title: label, tone: .draft, height: height)
            .frame(width: max(1, column - JarvisCalendarMetrics.eventInset), height: height, alignment: .topLeading)
            .offset(x: gutter + CGFloat(index) * column, y: CGFloat(minutes) / 60 * hour)
            .zIndex(3)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    // MARK: Editor

    /// The box opens just under the event. The grid gets a screenful of room below the hours while an editor is
    /// open, so the box can be scrolled to whatever the hour, and the box is no taller than what is visible from
    /// there: its fields scroll inside it and the Delete and Done row stays above the floating bar.
    @ViewBuilder private func editorBox(width: CGFloat, viewport: CGFloat) -> some View {
        if let session = model.editor {
            let geometry = editorGeometry(session, viewport: viewport)
            let boxWidth = max(1, width - gutter - theme.spacing.small * 2)
            JarvisCalendarEditorBox(session: session, model: model, isShort: true, maxHeight: geometry.maxHeight,
                                    isFloating: true)
                .frame(width: boxWidth)
                .padding(.leading, gutter + theme.spacing.small)
                .padding(.top, geometry.top)
                .zIndex(4)
        }
    }

    /// Where the box starts, the hour the grid scrolls to, and how tall the box may be from there.
    private func editorGeometry(_ session: JarvisCalendarEditSession, viewport: CGFloat)
        -> (top: CGFloat, hour: Int, maxHeight: CGFloat) {
        let startY = format.clock(session.occurrence.start) * hour
        let endY = max(startY + JarvisCalendarMetrics.minimumEventHeight, format.clock(session.occurrence.end) * hour)
        let top = endY + theme.spacing.xxSmall
        let wanted = max(startY - hour, top - viewport * JarvisCalendarMetrics.editorLeadShare)
        let scrollHour = min(23, max(0, Int((wanted / hour).rounded(.down))))
        let room = viewport - (gridTop + top - CGFloat(scrollHour) * hour) - theme.spacing.small
        return (top, scrollHour, max(JarvisCalendarMetrics.editorMinimumFields, room))
    }
}

/// Hold-then-drag to move a timed event: a native UIKit long press that UIKit resolves against the parent
/// `ScrollView` pan gesture. Translation is measured in window coordinates (`location(in: nil)`) so offsetting the
/// dragged event block under the finger never shifts its own coordinate reference.
struct JarvisCalendarMoveRecognizer: UIGestureRecognizerRepresentable {
    let minimumDuration: TimeInterval
    let allowableMovement: CGFloat
    let isEnabled: Bool
    /// Incremented only when the owning view cancels an active interaction, so a still-mounted UIKit recogniser aborts
    /// its in-flight touch sequence immediately rather than lingering in `.changed`.
    let resetGeneration: UInt64
    let onBegin: () -> UInt64?
    let onMove: (_ token: UInt64, _ translation: CGSize) -> Void
    /// Non-nil translation when the finger lifts after a recognised hold; `nil` when cancelled or failed.
    let onEnd: (_ token: UInt64, _ translation: CGSize?) -> Void

    final class Recognizer: UILongPressGestureRecognizer {
        var start = CGPoint.zero
        var activeToken: UInt64?
        var lastResetGeneration: UInt64 = 0
    }

    func makeUIGestureRecognizer(context: Context) -> Recognizer {
        let recognizer = Recognizer()
        recognizer.minimumPressDuration = minimumDuration
        recognizer.allowableMovement = allowableMovement
        recognizer.isEnabled = isEnabled
        recognizer.lastResetGeneration = resetGeneration
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: Recognizer, context: Context) {
        recognizer.minimumPressDuration = minimumDuration
        recognizer.allowableMovement = allowableMovement
        if recognizer.lastResetGeneration != resetGeneration {
            recognizer.lastResetGeneration = resetGeneration
            if recognizer.activeToken != nil || recognizer.state == .began || recognizer.state == .changed {
                recognizer.activeToken = nil
                recognizer.isEnabled = false
            }
        }
        recognizer.isEnabled = isEnabled
    }

    func handleUIGestureRecognizerAction(_ recognizer: Recognizer, context: Context) {
        let location = recognizer.location(in: nil)
        switch recognizer.state {
        case .began:
            guard let token = onBegin() else {
                recognizer.activeToken = nil
                return
            }
            recognizer.start = location
            recognizer.activeToken = token
            onMove(token, .zero)
        case .changed:
            guard let token = recognizer.activeToken else { return }
            onMove(token, CGSize(width: location.x - recognizer.start.x, height: location.y - recognizer.start.y))
        case .ended:
            guard let token = recognizer.activeToken else { return }
            recognizer.activeToken = nil
            onEnd(token, CGSize(width: location.x - recognizer.start.x, height: location.y - recognizer.start.y))
        case .cancelled, .failed:
            guard let token = recognizer.activeToken else { return }
            recognizer.activeToken = nil
            onEnd(token, nil)
        default:
            break
        }
    }
}

/// A stationary hold reports its place even when the finger lifts without moving.
struct JarvisCalendarBlankPress: UIViewRepresentable {
    let isEnabled: Bool
    let resetGeneration: UInt64
    let onBegin: () -> UInt64?
    let update: (UInt64, UIGestureRecognizer.State, CGPoint) -> Void

    final class TouchSurface: UIView {
        var onBegin: (() -> UInt64?)?
        var update: ((UInt64, UIGestureRecognizer.State, CGPoint) -> Void)?
        var press: UILongPressGestureRecognizer?
        var activeToken: UInt64?
        var lastResetGeneration: UInt64 = 0

        @objc func handlePress(_ recognizer: UILongPressGestureRecognizer) {
            let location = recognizer.location(in: self)
            switch recognizer.state {
            case .began:
                guard let token = onBegin?() else {
                    activeToken = nil
                    return
                }
                activeToken = token
                update?(token, .began, location)
            case .changed:
                guard let token = activeToken else { return }
                update?(token, .changed, location)
            case .ended, .cancelled, .failed:
                guard let token = activeToken else { return }
                activeToken = nil
                update?(token, recognizer.state, location)
            default:
                break
            }
        }
    }

    func makeUIView(context: Context) -> TouchSurface {
        let view = TouchSurface()
        view.onBegin = onBegin
        view.update = update
        view.lastResetGeneration = resetGeneration
        let press = UILongPressGestureRecognizer(target: view, action: #selector(TouchSurface.handlePress(_:)))
        press.minimumPressDuration = JarvisCalendarMetrics.eventMoveHoldDuration
        press.allowableMovement = JarvisCalendarMetrics.eventMoveAllowableMovement
        press.isEnabled = isEnabled
        view.press = press
        view.addGestureRecognizer(press)
        return view
    }

    func updateUIView(_ view: TouchSurface, context: Context) {
        view.onBegin = onBegin
        view.update = update
        view.press?.minimumPressDuration = JarvisCalendarMetrics.eventMoveHoldDuration
        view.press?.allowableMovement = JarvisCalendarMetrics.eventMoveAllowableMovement
        if view.lastResetGeneration != resetGeneration {
            view.lastResetGeneration = resetGeneration
            if view.activeToken != nil || view.press?.state == .began || view.press?.state == .changed {
                view.activeToken = nil
                view.press?.isEnabled = false
            }
        }
        view.press?.isEnabled = isEnabled
    }
}
