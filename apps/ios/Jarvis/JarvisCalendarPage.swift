import JarvisCore
import SwiftUI

struct JarvisCalendarPage: View {
    enum Period: String, CaseIterable { case day = "Day", week = "Week", month = "Month" }

    let source: JarvisBackendCalendarSource?
    let language: JarvisAppLanguage
    let onChanged: () async -> Void
    private let calendar = JarvisHealthSyncWindow.calendar
    @State private var date = Date()
#if targetEnvironment(simulator)
    @State private var period: Period = ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-week") ? .week : .day
#else
    @State private var period = Period.day
#endif
    @State private var events: [JarvisTodayCalendarEntry] = []
    @State private var search = ""
    @State private var draft: CalendarEventDraft?
    @State private var loading = false
    @State private var truncated = false
    @State private var error: String?
    @State private var refresh = UUID()
#if DEBUG && targetEnvironment(simulator)
    @State private var didOpenScreenshotEditor = false
#endif

    private var initialEditorScope: String? {
#if DEBUG && targetEnvironment(simulator)
        let args = ProcessInfo.processInfo.arguments
        return args.contains("--screenshot-calendar-series-editor") && args.contains("--screenshot-calendar-event-editor") ? "series" : nil
#else
        return nil
#endif
    }

    private var interval: DateInterval {
        let component: Calendar.Component = period == .week ? .weekOfYear : period == .month ? .month : .day
        return calendar.dateInterval(of: component, for: date)!
    }
    private var days: [Date] {
        (0..<(period == .week ? 7 : 1)).compactMap { calendar.date(byAdding: .day, value: $0, to: interval.start) }
    }
    private var listed: [JarvisTodayCalendarEntry] {
        events.filter { entry in
            if !search.isEmpty {
                return entry.title.localizedCaseInsensitiveContains(search) || entry.location?.localizedCaseInsensitiveContains(search) == true
            }
            guard period != .day else { return true }
            let day = calendar.dateInterval(of: .day, for: date)!
            return entry.start < day.end && entry.end > day.start
        }
    }
    private func label(_ date: Date, _ format: Date.FormatStyle) -> String {
        var local = format
        local.locale = language.locale
        local.calendar = calendar
        local.timeZone = calendar.timeZone
        return date.formatted(local)
    }

    private func clock(_ date: Date) -> String {
        JarvisTodayGreeting.timeText(date, language: language, calendar: calendar)
    }

    private var periodTitle: String {
        switch period {
        case .day: return label(date, .dateTime.weekday(.abbreviated).day().month(.wide))
        case .week: return label(interval.start, .dateTime.day().month(.abbreviated)) + " – " +
                label(days.last!, .dateTime.day().month(.abbreviated))
        case .month: return label(date, .dateTime.month(.wide).year())
        }
    }

    var body: some View { page }

    private var page: some View {
        JarvisPageScaffold(title: "Calendar", language: language, actions: {}, headline: {}, hero: {
            VStack(spacing: 12) {
                HStack {
                    Text(periodTitle).font(.headline)
                    Spacer()
                    arrow("Previous", -1)
                    arrow("Next", 1)
                }
                if period == .month {
                    DatePicker("Selected day", selection: $date, displayedComponents: .date)
                        .datePickerStyle(.graphical).tint(JarvisPalette.shared.primaryColor)
                } else {
                    JarvisCalendarTimeline(days: days, events: events, calendar: calendar, selectedDay: $date,
                                           onSelect: { draft = CalendarEventDraft($0) }, onMove: move,
                                           onCreate: startDraft)
                }
            }.padding().jarvisDashboardSurface().environment(\.jarvisCardRole, "calendar")
        }, sections: {
            VStack(alignment: .leading, spacing: 8) {
                Text(search.isEmpty ? label(date, .dateTime.weekday(.wide).day().month(.wide)) : "Search results").font(.headline)
                if loading { JarvisProgressIndicator() }
                if let error {
                    Text(error).font(.footnote)
                    JarvisLabelledButton(title: "Refresh", systemImage: "arrow.clockwise") { refresh = UUID() }
                }
                if truncated { Text("Showing the first 200 appointments. Select a shorter period to see more.").font(.footnote) }
                if listed.isEmpty && !loading && error == nil {
                    Text(search.isEmpty ? "No appointments" : "No matching appointments").foregroundStyle(JarvisTextTone.secondary.style)
                }
                ForEach(listed) { event in
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            draft = CalendarEventDraft(event)
                        } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    if period != .day { Text(event.start, format: .dateTime.weekday(.abbreviated).day().month(.abbreviated)).font(.caption) }
                                    Text(event.allDay == true ? "All day" : clock(event.start) + " – " + clock(event.end))
                                        .font(.subheadline).foregroundStyle(JarvisPalette.shared.primaryColor)
                                }
                                Text(event.title).font(.body.weight(.semibold)).multilineTextAlignment(.leading)
                                Spacer()
                                JarvisIcon(.chevronRight).font(.caption)
                            }.contentShape(Rectangle())
                        }.buttonStyle(.plain)
                            .accessibilityIdentifier("calendar.agenda.event.\(event.id)")
                    }.padding().jarvisDashboardSurface().environment(\.jarvisCardRole, "agenda").id(event.id)
                }
            }
        })
        .jarvisPageFooter {
            VStack(spacing: 6) {
                HStack {
                    JarvisSegmentedBar(title: "Calendar period", identifierPrefix: "calendar.period", items: Period.allCases.map { JarvisTabItem(tag: $0, title: $0.rawValue, identifier: "calendar." + $0.rawValue) }, selection: $period)
                    JarvisLabelledButton(title: "Today", isEmphasised: true) { date = Date() }
                }
                HStack {
                    JarvisSearchField(placeholder: "Search calendar", text: $search, identifier: "calendar.search", clearTitle: "Clear")
                    JarvisIconButton(title: "New event", systemImage: "plus", identifier: "calendar.add", tint: JarvisPalette.shared.primaryColor) {
                        startDraft(at: calendar.date(bySettingHour: 9, minute: 0, second: 0, of: date) ?? date)
                    }
                }
            }.padding(.horizontal).jarvisPadding(.vertical, .xSmall)
        }
        .environment(\.calendar, calendar).environment(\.timeZone, calendar.timeZone)
        .task(id: CalendarQuery(interval: interval, refresh: refresh)) {
            await load()
#if DEBUG && targetEnvironment(simulator)
            await loadScreenshotEditorIfRequested()
#endif
        }
        .sheet(item: $draft) { initial in
            CalendarEventEditor(
                initial: initial,
                source: source,
                calendar: calendar,
                initialScope: initialEditorScope,
                onSaved: {
                    refresh = UUID()
                    await onChanged()
                }
            )
        }
    }

    private func startDraft(at start: Date) {
        search = ""
        draft = CalendarEventDraft(start: start)
    }

    private func arrow(_ label: String, _ direction: Int) -> some View {
        JarvisIconButton(title: label, systemImage: direction < 0 ? "chevron.left" : "chevron.right",
                         identifier: "calendar." + label, tint: JarvisPalette.shared.primaryColor) {
            let unit: Calendar.Component = period == .month ? .month : .day
            date = calendar.date(byAdding: unit, value: direction * (period == .week ? 7 : 1), to: date) ?? date
        }
    }

    private func move(_ event: JarvisTodayCalendarEntry, to start: Date) {
        Task { @MainActor in
            do {
                guard let source else { throw JarvisTodayDataError.unavailable }
                let latest = try await source.event(id: event.id)
                guard let etag = latest.etag, !etag.isEmpty else { throw JarvisTodayDataError.failed }
                let duration = latest.end.timeIntervalSince(latest.start)
                try await source.save(
                    id: latest.id, title: latest.title, start: start, end: start.addingTimeInterval(duration),
                    allDay: latest.allDay == true, calendar: calendar, version: etag,
                    location: latest.location ?? "", description: latest.description ?? "", recurrence: nil
                )
                refresh = UUID()
                await onChanged()
            } catch {
                self.error = "The appointment could not be moved. Refresh the Calendar before trying again."
            }
        }
    }

    @MainActor private func load() async {
        let range = interval
        loading = true; error = nil
        do {
            guard let source else { throw JarvisTodayDataError.unavailable }
            let page = try await source.page(from: range.start, to: range.end)
            try Task.checkCancellation()
            events = page.entries; truncated = page.truncated
        } catch {
            if Task.isCancelled { return }
            events = []; truncated = false
            self.error = "Calendar could not load these appointments."
        }
        loading = false
    }

#if DEBUG && targetEnvironment(simulator)
    @MainActor private func loadScreenshotEditorIfRequested() async {
        guard !didOpenScreenshotEditor,
              ProcessInfo.processInfo.arguments.contains("--screenshot-calendar-event-editor"),
              !loading, draft == nil,
              let event = events.first(where: { $0.id == "fixture-0" }) ?? events.first else { return }
        didOpenScreenshotEditor = true
        draft = CalendarEventDraft(event)
    }
#endif
}

private struct CalendarQuery: Equatable {
    let interval: DateInterval
    let refresh: UUID
}
