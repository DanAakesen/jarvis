import JarvisCore
import SwiftUI

// Agenda, Body Fat, Notes and the note reader, the Home brief and Nutrition. Each reads from the iPhone through the
// shared loaders and `WatchPage`, so each has the same loading, empty, offline, failed and signed-out states, and each
// drops what it read when the account signs out.

private func watchDayTitle(_ day: Date) -> String {
    if day == .distantPast { return "Undated" }
    if Calendar.current.isDateInToday(day) { return "Today" }
    if Calendar.current.isDateInTomorrow(day) { return "Tomorrow" }
    return day.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
}

// MARK: - Agenda

struct WatchAgendaView: View {
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchPagedLoader<JarvisTodayCalendarEntry>()

    private var days: [(day: Date, entries: [JarvisTodayCalendarEntry])] {
        var result: [(day: Date, entries: [JarvisTodayCalendarEntry])] = []
        for entry in loader.items {
            let day = Calendar.current.startOfDay(for: entry.start)
            if let last = result.last, last.day == day {
                result[result.count - 1].entries.append(entry)
            } else {
                result.append((day: day, entries: [entry]))
            }
        }
        return result
    }

    var body: some View {
        WatchPage(
            hasLoaded: loader.hasLoaded, isEmpty: loader.items.isEmpty, isLoading: loader.isLoading,
            failure: loader.failure,
            empty: .empty("No events", message: "Nothing in the next 7 days.", icon: .calendar),
            reload: { await load(reset: true) },
            clear: { loader.clear() }
        ) {
            ForEach(days, id: \.day) { group in
                WatchSectionLabel(title: watchDayTitle(group.day))
                ForEach(group.entries) { entry in
                    NavigationLink { WatchEventDetailView(entry: entry) } label: { row(entry) }
                        .buttonStyle(.plain)
                }
            }
            if loader.nextOffset != nil {
                WatchPill(title: "Load more", isSmall: true, isEnabled: !loader.isLoading) {
                    Task { await load(reset: false) }
                }
            }
            WatchFreshness(date: loader.readAt)
        }
        .navigationTitle("Agenda")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ entry: JarvisTodayCalendarEntry) -> some View {
        let past = entry.end < Date()
        return WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                Text((entry.allDay == true) ? "All day" : entry.start.formatted(.dateTime.hour().minute()))
                    .watchType(.time).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                    .frame(minWidth: WatchDesignMetrics.timeColumn, alignment: .leading)
                Capsule().fill(WatchColor.data1)
                    .frame(width: WatchDesignMetrics.dataBarWidth, height: WatchDesignMetrics.dataBarHeight)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 0) {
                    Text(entry.title).watchType(.rowTitle)
                        .foregroundStyle(past ? WatchColor.inkMuted : WatchColor.ink).lineLimit(2)
                    let detail = [WatchHomeSummary.durationText(from: entry.start, to: entry.end), entry.location]
                        .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if entry.allDay != true && !detail.isEmpty {
                        Text(detail).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                    }
                }
            }
        }
    }

    private func load(reset: Bool) async {
        await loader.load(reset: reset) { offset in
            let page = try await connection.loadAgenda(offset: offset)
            return WatchPagedResult(items: page.entries, offset: page.offset, nextOffset: page.nextOffset)
        }
    }
}

struct WatchEventDetailView: View {
    let entry: JarvisTodayCalendarEntry

    private var endText: String {
        let sameDay = Calendar.current.isDate(entry.start, inSameDayAs: entry.end)
        let style: Date.FormatStyle = sameDay ? .dateTime.hour().minute()
            : .dateTime.weekday().month(.abbreviated).day().hour().minute()
        return entry.end.formatted(style)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(entry.title).watchType(.headline).foregroundStyle(WatchColor.ink)
                WatchFactRow(label: "Starts", value: entry.allDay == true
                             ? entry.start.formatted(.dateTime.weekday().month(.abbreviated).day()) + ", all day"
                             : entry.start.formatted(.dateTime.weekday().month(.abbreviated).day().hour().minute()))
                if entry.allDay != true {
                    WatchFactRow(label: "Ends", value: endText)
                }
                if let location = entry.location, !location.isEmpty {
                    WatchFactRow(label: "Where", value: location)
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Event")
        .watchDismissOnSignOut()
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Body fat

struct WatchBodyFatView: View {
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchLoader<[WatchBodyFatPoint]>()

    var body: some View {
        let points = loader.value ?? []
        WatchPage(
            hasLoaded: loader.value != nil, isEmpty: points.isEmpty, isLoading: loader.isLoading,
            failure: loader.failure,
            empty: .empty("No measurements", message: "None in the last three months.", icon: .chartLineUptrendXyaxis),
            reload: { await load() },
            clear: { loader.clear() }
        ) {
            if let latest = points.last {
                WatchCard {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(WatchDashboardFormatting.percentage(latest.percent))
                            .watchType(.number).foregroundStyle(WatchColor.ink)
                        Text("Measured \(WatchDashboardFormatting.dayLabel(latest.date))").watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                        WatchLineChart(values: points.map(\.percent))
                            .frame(height: WatchDesignMetrics.dataBarHeight * 3)
                            .padding(.top, WatchDesignMetrics.gap)
                    }
                }
                .accessibilityElement(children: .combine)
                .accessibilityValue(WatchBodyFatSummary.trend(points))
                WatchNote(text: WatchBodyFatSummary.trend(points))
                WatchSectionLabel(title: "Measurements", trailing: "\(points.count)")
                ForEach(Array(points.reversed())) { point in
                    WatchRow {
                        HStack {
                            Text(WatchDashboardFormatting.dayLabel(point.date)).watchType(.body).foregroundStyle(WatchColor.inkMuted)
                            Spacer(minLength: WatchDesignMetrics.gap)
                            Text(WatchDashboardFormatting.percentage(point.percent))
                                .watchType(.rowTitle).foregroundStyle(WatchColor.ink)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
                WatchFreshness(date: loader.readAt)
            }
        }
        .navigationTitle("Body fat")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func load() async {
        await loader.load { try await connection.load(.bodyFat) }
    }
}

/// A plain line through the values, oldest first, scaled to the range they cover.
struct WatchLineChart: View {
    let values: [Double]

    var body: some View {
        GeometryReader { geometry in
            let low = values.min() ?? 0
            let span = max((values.max() ?? 0) - low, 0.1)
            let step = values.count > 1 ? geometry.size.width / Double(values.count - 1) : 0
            Path { path in
                for (index, value) in values.enumerated() {
                    let point = CGPoint(x: step * Double(index),
                                        y: geometry.size.height * (1 - (value - low) / span))
                    if index == 0 { path.move(to: point) } else { path.addLine(to: point) }
                }
            }
            .stroke(WatchColor.data1, style: StrokeStyle(lineWidth: WatchDesignMetrics.tickLine, lineCap: .round,
                                                          lineJoin: .round))
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Notes

struct WatchNotesView: View {
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchPagedLoader<VaultNoteSummary>()

    private var days: [(day: Date, notes: [VaultNoteSummary])] {
        var result: [(day: Date, notes: [VaultNoteSummary])] = []
        for note in loader.items {
            let instant = WatchDashboardDates.instant(note.updatedAt)
            let day = instant.map { Calendar.current.startOfDay(for: $0) } ?? .distantPast
            if let last = result.last, last.day == day {
                result[result.count - 1].notes.append(note)
            } else {
                result.append((day: day, notes: [note]))
            }
        }
        return result
    }

    var body: some View {
        WatchPage(
            hasLoaded: loader.hasLoaded, isEmpty: loader.items.isEmpty, isLoading: loader.isLoading,
            failure: loader.failure,
            empty: .empty("No recent notes", message: "Notes you change on your iPhone show up here.", icon: .bookClosed),
            reload: { await load(reset: true) },
            clear: { loader.clear() }
        ) {
            ForEach(days, id: \.day) { group in
                WatchSectionLabel(title: watchDayTitle(group.day))
                ForEach(group.notes) { note in
                    NavigationLink { WatchNoteReaderView(note: note) } label: { row(note) }
                        .buttonStyle(.plain)
                }
            }
            if loader.nextOffset != nil {
                WatchPill(title: "Load more", isSmall: true, isEnabled: !loader.isLoading) {
                    Task { await load(reset: false) }
                }
            }
            WatchFreshness(date: loader.readAt)
        }
        .navigationTitle("Recent notes")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func row(_ note: VaultNoteSummary) -> some View {
        WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(note.title).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(2)
                    let time = WatchDashboardDates.instant(note.updatedAt)?.formatted(.dateTime.hour().minute())
                    let detail = [note.folder, time].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if !detail.isEmpty {
                        Text(detail).watchType(.caption).foregroundStyle(WatchColor.inkMuted).lineLimit(1)
                    }
                }
                Spacer(minLength: WatchDesignMetrics.gap)
                JarvisIcon(.chevronRight).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.inkFaint)
                    .accessibilityHidden(true)
            }
        }
    }

    private func load(reset: Bool) async {
        await loader.load(reset: reset) { offset in
            let page = try await connection.loadNotes(offset: offset)
            return WatchPagedResult(items: page.notes, offset: page.offset, nextOffset: page.nextOffset)
        }
    }
}

/// One note read in pages. A page that does not match the first one (the note changed, or the path or offset is
/// wrong) is a failure that Retry answers by reading the note again from the start.
@MainActor
final class WatchNoteReader: ObservableObject {
    @Published private(set) var content = ""
    @Published private(set) var revision: String?
    @Published private(set) var nextOffset: Int?
    @Published private(set) var isLoading = false
    @Published private(set) var failure: String?
    @Published private(set) var readAt: Date?
    private var token = UUID()

    func load(note: VaultNoteSummary, reset: Bool, using connection: WatchConnection) async {
        let mine = UUID()
        token = mine
        isLoading = true
        failure = nil
        do {
            let offset = reset ? 0 : nextOffset ?? 0
            let page = try await connection.loadNote(path: note.path, offset: offset, revision: reset ? nil : revision)
            guard token == mine else { return }
            if Task.isCancelled { isLoading = false; return }
            guard page.path == note.path, page.offset == offset, reset || page.revision == revision,
                  page.nextOffset.map({ $0 > offset }) ?? true else { throw WatchFailure.invalidRequest }
            content = reset ? page.content : content + page.content
            revision = page.revision
            nextOffset = page.nextOffset
            readAt = Date()
            isLoading = false
        } catch {
            guard token == mine else { return }
            isLoading = false
            if Task.isCancelled { return }
            if case WatchFailure.invalidRequest = error {
                failure = "This note changed or could not be read. Try again to read it from the start."
            } else {
                failure = WatchFailureText.message(error, fallback: "Note unavailable. Try again.")
            }
        }
    }

    func clear() {
        token = UUID()
        content = ""
        revision = nil
        nextOffset = nil
        failure = nil
        readAt = nil
        isLoading = false
    }
}

struct WatchNoteReaderView: View {
    let note: VaultNoteSummary
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var reader = WatchNoteReader()

    var body: some View {
        WatchPage(
            hasLoaded: reader.revision != nil, isEmpty: reader.content.isEmpty, isLoading: reader.isLoading,
            failure: reader.failure, loadingTitle: "Opening note",
            empty: .empty("Empty note", message: "There is nothing in this note yet.", icon: .docText),
            reload: { await reader.load(note: note, reset: true, using: connection) },
            clear: { reader.clear() }
        ) {
            Text(note.title).watchType(.headline).foregroundStyle(WatchColor.ink)
            Text(reader.content).watchType(.reply).foregroundStyle(WatchColor.ink)
                .fixedSize(horizontal: false, vertical: true)
            if reader.nextOffset != nil {
                WatchNote(text: "Showing part of this note.")
                WatchPill(title: "Read more", isSmall: true, isEnabled: !reader.isLoading) {
                    Task { await reader.load(note: note, reset: false, using: connection) }
                }
            }
            WatchFreshness(date: reader.readAt)
        }
        .navigationTitle("Note")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Home brief

struct WatchHomeBriefView: View {
    @EnvironmentObject private var connection: WatchConnection
    @State private var attempted = false
    @State private var loading = false
    @State private var failure: String?

    var body: some View {
        let brief = connection.dashboard?.brief
        let unavailable = brief == nil || brief?.state == "unavailable"
        WatchPage(
            hasLoaded: brief != nil || (attempted && failure == nil), isEmpty: unavailable, isLoading: loading,
            failure: failure, loadingTitle: "Reading your brief",
            empty: .empty("No brief yet", message: brief?.text ?? "Your Home brief is not ready yet.", icon: .sunrise),
            reload: { await load() },
            clear: { attempted = false; failure = nil; loading = false }
        ) {
            if let brief, !unavailable {
                Text(highlighted(brief.fullText ?? brief.text,
                                 terms: brief.fullText == nil ? brief.highlights : (brief.fullHighlights ?? brief.highlights)))
                    .watchType(.reply).foregroundStyle(WatchColor.ink)
                    .fixedSize(horizontal: false, vertical: true)
                WatchFreshness(date: brief.generatedAt, label: "Generated")
            }
        }
        .navigationTitle("Home brief")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func highlighted(_ text: String, terms: [String]) -> AttributedString {
        var result = AttributedString(text)
        for term in terms where !term.isEmpty {
            var from = text.startIndex
            while let found = text.range(of: term, options: .caseInsensitive, range: from..<text.endIndex) {
                if let target = Range(found, in: result) { result[target].foregroundColor = WatchColor.accentInk }
                from = found.upperBound
            }
        }
        return result
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        failure = nil
        await connection.refreshBrief(force: true)
        loading = false
        attempted = true
        if !Task.isCancelled { failure = connection.briefError }
    }
}

// MARK: - Nutrition

struct WatchNutritionView: View {
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchLoader<WatchNutritionSnapshot>()

    var body: some View {
        WatchPage(
            hasLoaded: loader.value != nil, isEmpty: false, isLoading: loader.isLoading, failure: loader.failure,
            empty: .empty("No nutrition", message: "Log meals on your iPhone.", icon: .forkKnife),
            reload: { await load() },
            clear: { loader.clear() }
        ) {
            if let nutrition = loader.value {
                Text(WatchDashboardFormatting.dayLabel(nutrition.date)).watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                macro("Carbs", key: "CARB", consumed: nutrition.carbsGrams, goal: nutrition.carbsGoalGrams,
                      color: WatchColor.data1, partials: nutrition.partialNutrients)
                macro("Fat", key: "FAT", consumed: nutrition.fatGrams, goal: nutrition.fatGoalGrams,
                      color: WatchColor.data2, partials: nutrition.partialNutrients)
                macro("Protein", key: "PROT", consumed: nutrition.proteinGrams, goal: nutrition.proteinGoalGrams,
                      color: WatchColor.data3, partials: nutrition.partialNutrients)
                if nutrition.carbsGrams == nil && nutrition.fatGrams == nil && nutrition.proteinGrams == nil {
                    WatchNote(text: "No nutrition values for today. Log meals on your iPhone.")
                }
                if !nutrition.partialNutrients.isEmpty {
                    WatchNote(text: "* At least this much: some logged meals have no value for it.", kind: .caution)
                }
                WatchNote(text: "Grams against your saved goals. A missing goal is not estimated.")
                if let updatedAt = nutrition.updatedAt {
                    Text("Source updated \(updatedAt.formatted(date: .abbreviated, time: .shortened))")
                        .watchType(.small).foregroundStyle(WatchColor.inkMuted)
                }
                WatchFreshness(date: loader.readAt)
            }
        }
        .navigationTitle("Nutrition")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func macro(_ title: String, key: String, consumed: Double?, goal: Double?, color: Color,
                       partials: [String]) -> some View {
        let partial = WatchDashboardFormatting.isPartialNutrient(key, in: partials)
        let grams = { (value: Double) in value.formatted(.number.precision(.fractionLength(0))) }
        return WatchCard {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                HStack {
                    Text(title).watchType(.label).foregroundStyle(WatchColor.inkMuted)
                    Spacer(minLength: WatchDesignMetrics.gap)
                    Text(consumed.map { (partial ? "≥ " : "") + grams($0) + " g" + (partial ? "*" : "") } ?? "No value")
                        .watchType(.rowTitle).foregroundStyle(WatchColor.ink)
                }
                if let consumed, let goal, goal > 0 {
                    WatchMeter(value: consumed, goal: goal, color: color)
                }
                if let goal {
                    Text("Goal \(grams(goal)) g").watchType(.caption).foregroundStyle(WatchColor.inkMuted)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func load() async {
        await loader.load { try await connection.load(.nutrition) }
    }
}
