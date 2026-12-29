import JarvisCore
import SwiftUI

// Agenda, Notes and the note reader. Each reads from the iPhone through the shared loaders and `WatchPage`, so each
// has the same loading, empty, offline, failed and signed-out states, and each drops what it read when the account
// signs out.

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
