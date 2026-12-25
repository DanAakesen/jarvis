import Foundation
import JarvisCore
import SwiftUI

/// Workouts and Lifts: the latest rows the iPhone holds. A lift opens its editor; a workout opens its facts.
struct WatchHealthList: View {
    private struct Listing {
        let rows: [[String: JSONValue]]
        var incomplete = false
    }

    var lifts: Bool
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchLoader<Listing>()
    @State private var showAdd = false

    private var rows: [[String: JSONValue]] { loader.value?.rows ?? [] }
    private var incomplete: Bool { loader.value?.incomplete == true }
    /// A row keeps its place by the id the iPhone gave it, so a reload that reorders the list cannot hand an open editor another lift.
    private var keyedRows: [(key: String, row: [String: JSONValue])] {
        rows.enumerated().map { index, row in (row["id"]?.stringValue ?? "row-\(index)", row) }
    }

    var body: some View {
        WatchPage(
            hasLoaded: loader.value != nil, isEmpty: rows.isEmpty, isLoading: loader.isLoading, failure: loader.failure,
            empty: lifts
                ? .empty("No lifts recorded", message: "Log a lift and it appears here.", icon: .dumbbell)
                : incomplete
                ? .empty("Workouts not read", message: "Unlock iPhone if locked. Jarvis tries again.", icon: .figureRun)
                : .empty("No workouts this week", message: "Workouts from the last 7 days appear here.", icon: .figureRun),
            reload: { await load() },
            clear: { loader.clear(); showAdd = false }
        ) {
            if incomplete {
                WatchNote(text: "Some workouts may be missing. Unlock iPhone if locked.", kind: .caution)
            }
            ForEach(keyedRows, id: \.key) { keyed in
                let row = keyed.row
                if lifts {
                    NavigationLink {
                        WatchLiftEditor(row: row) { Task { await load() } }
                    } label: { liftRow(row) }
                    .buttonStyle(.plain)
                } else {
                    NavigationLink {
                        WatchWorkoutDetail(row: row)
                    } label: { workoutRow(row) }
                    .buttonStyle(.plain)
                }
            }
            if rows.count == 30 {
                WatchNote(text: "Showing the latest 30. Open iPhone for full history.")
            }
            WatchFreshness(date: loader.readAt)
        }
        .navigationTitle(lifts ? "Lifts" : "Workouts")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if lifts {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showAdd = true } label: { WatchAddButtonLabel() }
                        .buttonStyle(.plain).accessibilityLabel("Add lift")
                        .disabled(connection.isSignedOut)
                }
            }
        }
        .sheet(isPresented: $showAdd) {
            NavigationStack { WatchLiftEditor { Task { await load() } } }
        }
        .task(id: incomplete) {
            // Ask again until the iPhone can read Apple Health and its uploaded rows.
            while incomplete && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                if connection.reachable && !connection.isSignedOut { await load() }
            }
        }
        .task {
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-screen=new-lift") { showAdd = true }
            #endif
        }
    }

    private func workoutRow(_ row: [String: JSONValue]) -> some View {
        WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(WatchTraining.name(row)).watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(2)
                    if WatchTraining.isMuscleRow(row) {
                        Text("Muscles logged").watchType(.small).foregroundStyle(WatchColor.inkMuted)
                    } else if let seconds = row["duration_seconds"]?.numberValue {
                        Text("\(Int(seconds / 60)) min").watchType(.small).foregroundStyle(WatchColor.inkMuted)
                    }
                }
                Spacer(minLength: WatchDesignMetrics.gap)
                JarvisIcon(.chevronRight).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.inkFaint)
                    .accessibilityHidden(true)
            }
        }
    }

    private func liftRow(_ row: [String: JSONValue]) -> some View {
        WatchRow {
            HStack(spacing: WatchDesignMetrics.gap) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(row["exerciseName"]?.stringValue ?? "Lift")
                        .watchType(.rowTitle).foregroundStyle(WatchColor.ink).lineLimit(2)
                    Text(liftSummary(row)).watchType(.small).foregroundStyle(WatchColor.inkMuted)
                    if let date = row["performedAt"]?.stringValue {
                        Text(JarvisHealthLocalization.formattedDateTime(date, language: .en))
                            .watchType(.small).foregroundStyle(WatchColor.inkFaint)
                    }
                }
                Spacer(minLength: WatchDesignMetrics.gap)
                JarvisIcon(.chevronRight).font(WatchFonts.icon(small: true)).foregroundStyle(WatchColor.inkFaint)
                    .accessibilityHidden(true)
            }
        }
    }

    private func liftSummary(_ row: [String: JSONValue]) -> String {
        let weight = row["weightKg"]?.numberValue.map { String(format: "%g", $0) } ?? "—"
        let reps = row["reps"]?.numberValue.map { String(Int($0)) } ?? "—"
        let sets = row["sets"]?.numberValue.map { String(Int($0)) } ?? "—"
        return "\(weight) kg · \(reps) × \(sets)"
    }

    private func load() async {
        await loader.load {
            let result: Listing
            if lifts {
                result = Listing(rows: try await connection.load(.lifts))
            } else {
                let list = try await connection.loadWorkouts()
                result = Listing(rows: list.rows, incomplete: list.incomplete)
            }
            #if DEBUG
            WatchPreview.captureReady(lifts ? "lifts" : "workouts")
            #endif
            return result
        }
    }
}

struct WatchWorkoutDetail: View {
    let row: [String: JSONValue]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(WatchTraining.name(row))
                    .watchType(.headline).foregroundStyle(WatchColor.ink)
                if let start = row["start_at"]?.stringValue ?? row["workout_date"]?.stringValue {
                    WatchFactRow(label: WatchTraining.isMuscleRow(row) ? "Logged" : "Started",
                                 value: JarvisHealthLocalization.formattedDateTime(start, language: .en))
                }
                if let seconds = row["duration_seconds"]?.numberValue {
                    WatchFactRow(label: "Duration", value: "\(Int(seconds / 60)) min")
                }
                if let kcal = row["active_energy_value"]?.numberValue {
                    WatchFactRow(label: "Active energy",
                                 value: "\(Int(kcal)) \(row["active_energy_unit"]?.stringValue ?? "")")
                }
                if let distance = row["distance_value"]?.numberValue {
                    WatchFactRow(label: "Distance",
                                 value: "\(String(format: "%.1f", distance)) \(row["distance_unit"]?.stringValue ?? "")")
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle(WatchTraining.isMuscleRow(row) ? "Muscles" : "Workout")
        .navigationBarTitleDisplayMode(.inline)
        .watchDismissOnSignOut()
    }
}

struct WatchLiftEditor: View {
    var saved: () -> Void
    @EnvironmentObject private var connection: WatchConnection
    @Environment(\.dismiss) private var dismiss
    @State private var exercise = WatchLiftInput.blank.exercise
    @State private var kilograms = WatchLiftInput.blank.kilograms
    @State private var reps = WatchLiftInput.blank.reps
    @State private var sets = WatchLiftInput.blank.sets
    /// What the form opened with, to tell an edit from a form that was only looked at.
    @State private var baseline = WatchLiftInput.blank
    @State private var submissionID = UUID()
    @State private var busy = false
    @State private var failure: String?
    @State private var initialized = false
    @State private var unsupportedRecord = false
    @State private var deleteID = UUID()
    /// The lift this editor opened with. It never follows the list underneath it.
    @State private var row: [String: JSONValue]
    private var id: String? { row["id"]?.stringValue }
    private var value: WatchLiftInput { .init(submissionID: submissionID, exercise: exercise, kilograms: kilograms, reps: reps, sets: sets) }
    private var locked: Bool { busy || unsupportedRecord }
    /// A change to any value, or a save on its way. The exercise field reports itself; the steppers need this.
    private var holdsWork: Bool { !unsupportedRecord && (busy || value.hasChanges(since: baseline)) }

    init(row: [String: JSONValue] = [:], saved: @escaping () -> Void) {
        _row = State(initialValue: row)
        self.saved = saved
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                WatchTextInput(title: "Exercise", text: $exercise).disabled(locked)
                WatchStepper(
                    title: "kg", value: kilograms.formatted(), canDecrease: kilograms > 0,
                    canIncrease: kilograms < 1000, isEnabled: !locked,
                    decrease: { kilograms = Self.step(kilograms, by: -Self.weightStep) },
                    increase: { kilograms = Self.step(kilograms, by: Self.weightStep) }
                )
                WatchStepper(
                    title: "Reps", value: reps.formatted(), canDecrease: reps > 1, canIncrease: reps < 1000,
                    isEnabled: !locked, decrease: { reps -= 1 }, increase: { reps += 1 }
                )
                WatchStepper(
                    title: "Sets", value: sets.formatted(), canDecrease: sets > 1, canIncrease: sets < 100,
                    isEnabled: !locked, decrease: { sets -= 1 }, increase: { sets += 1 }
                )
                if !connection.reachable { WatchNote(text: WatchFailure.unavailable.message, kind: .caution) }
                if let failure { WatchNote(text: failure, kind: .critical) }
                WatchPill(title: busy ? "Saving…" : "Save", kind: .go,
                          isEnabled: !(locked || !value.isValid || !connection.reachable || (!row.isEmpty && id == nil))) {
                    Task { await save() }
                }
                if id != nil {
                    WatchPill(title: "Delete lift", kind: .stop, isEnabled: !(busy || !connection.reachable)) {
                        Task { await remove() }
                    }
                }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle(id == nil ? "New lift" : "Edit lift")
        .navigationBarTitleDisplayMode(.inline)
        .interactiveDismissDisabled(busy)
        .watchDismissOnSignOut()
        .watchKeepsOpen(.editing, when: holdsWork)
        .onAppear {
            guard !initialized else { return }; initialized = true
            if !row.isEmpty {
                guard let record = WatchLiftInput(record: row) else {
                    unsupportedRecord = true
                    failure = "This lift cannot be edited on Watch. Open it on iPhone."
                    return
                }
                exercise = record.exercise; kilograms = record.kilograms
                reps = record.reps; sets = record.sets
                baseline = record
            }
            #if DEBUG
            WatchPreview.captureReady("new-lift")
            #endif
        }
    }

    private static let weightStep = 2.5

    /// Keeps the weight within 0 to 1000 kg and on two decimals, as `JarvisLiftDraft.isValid` requires.
    private static func step(_ weight: Double, by delta: Double) -> Double {
        let next = ((weight + delta) * 100).rounded() / 100
        return min(1000, max(0, next))
    }

    private func save() async {
        guard !busy, !unsupportedRecord, value.isValid, connection.reachable else { return }
        busy = true; defer { busy = false }
        do {
            _ = try await connection.request(.init(action: .saveLift, itemID: id, data: WatchCodec.encode(value), id: submissionID))
            saved(); dismiss()
        } catch { failure = (error as? WatchFailure)?.message ?? "Save failed. Your entry is kept for retry." }
    }

    private func remove() async {
        guard !busy, let id else { return }
        busy = true; defer { busy = false }
        do { _ = try await connection.request(.init(action: .deleteLift, itemID: id, id: deleteID)); saved(); dismiss() }
        catch { failure = (error as? WatchFailure)?.message ?? "Delete failed" }
    }
}

struct WatchFactoryView: View {
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchLoader<[FactoryProject]>()
    @State private var previewProject: FactoryProject?
    @State private var previewTasks = false

    private var projects: [FactoryProject] { loader.value ?? [] }

    var body: some View {
        WatchPage(
            hasLoaded: loader.value != nil, isEmpty: projects.isEmpty, isLoading: loader.isLoading,
            failure: loader.failure,
            empty: .empty("No projects", message: "Projects from Software Factory appear here.", icon: .folder),
            reload: { await load() },
            clear: { loader.clear(); previewProject = nil; previewTasks = false }
        ) {
            ForEach(projects) { project in
                NavigationLink {
                    WatchFactoryTasks(project: project)
                } label: { WatchNavRowLabel(title: project.name, icon: .folder) }
                .buttonStyle(.plain)
            }
            WatchFreshness(date: loader.readAt)
        }
        .navigationTitle("Factory")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $previewProject) { project in NavigationStack { WatchFactoryTaskEditor(project: project) {} } }
        .navigationDestination(isPresented: $previewTasks) {
            if let project = projects.first { WatchFactoryTasks(project: project) }
        }
    }

    private func load() async {
        await loader.load {
            let result: [FactoryProject] = try await connection.load(.projects)
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--watch-screen=new-task") { previewProject = result.first }
            if ProcessInfo.processInfo.arguments.contains("--watch-screen=project") { previewTasks = true }
            #endif
            return result
        }
    }
}

struct WatchFactoryTasks: View {
    var project: FactoryProject
    @EnvironmentObject private var connection: WatchConnection
    @StateObject private var loader = WatchLoader<[WatchFactoryTask]>()
    @State private var showCreate = false

    private var tasks: [WatchFactoryTask] { loader.value ?? [] }

    var body: some View {
        WatchPage(
            hasLoaded: loader.value != nil, isEmpty: tasks.isEmpty, isLoading: loader.isLoading,
            failure: loader.failure,
            empty: .empty("No tasks", message: "Start one and it appears here.", icon: .checklist),
            reload: { await load() },
            clear: { loader.clear(); showCreate = false }
        ) {
            let states = Dictionary(grouping: tasks, by: \.state)
            let stateOrder = tasks.map(\.state).reduce(into: [String]()) { order, state in
                if !order.contains(state) { order.append(state) }
            }
            ForEach(stateOrder, id: \.self) { state in
                WatchSectionLabel(title: state, trailing: (states[state]?.count ?? 0).formatted())
                ForEach(states[state] ?? []) { task in
                    NavigationLink {
                        WatchFactoryTaskDetail(task: task)
                    } label: { WatchNavRowLabel(title: task.title) }
                    .buttonStyle(.plain)
                }
            }
            if tasks.count == 10 { WatchNote(text: "Latest 10 tasks. Full board on iPhone.") }
            WatchFreshness(date: loader.readAt)
        }
        .navigationTitle(project.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { showCreate = true } label: { WatchAddButtonLabel() }
                    .buttonStyle(.plain).accessibilityLabel("New task")
            }
        }
        .watchCaptureReady("project")
        .sheet(isPresented: $showCreate) {
            NavigationStack { WatchFactoryTaskEditor(project: project) { Task { await load() } } }
        }
    }

    private func load() async {
        await loader.load { try await connection.load(.factoryTasks, id: project.id) }
    }
}

struct WatchFactoryTaskDetail: View {
    let task: WatchFactoryTask

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: WatchDesignMetrics.gap) {
                Text(task.title).watchType(.headline).foregroundStyle(WatchColor.ink)
                WatchFactRow(label: "State", value: task.state)
                WatchFactRow(label: "Request", value: task.request)
                if let activity = task.activity { WatchFactRow(label: "Activity", value: activity) }
            }
            .padding(.horizontal, WatchDesignMetrics.pagePadding)
            .padding(.bottom, WatchDesignMetrics.pagePadding)
        }
        .background(WatchColor.ground)
        .navigationTitle("Task")
        .navigationBarTitleDisplayMode(.inline)
        .watchDismissOnSignOut()
    }
}

extension JSONValue {
    var stringValue: String? { if case .string(let value) = self { return value }; return nil }
    var numberValue: Double? { if case .number(let value) = self { return value }; return nil }
}
