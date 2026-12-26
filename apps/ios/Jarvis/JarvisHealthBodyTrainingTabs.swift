import JarvisCore
import SwiftUI

// MARK: - Training

/// The Training tab's choices. The page owns them so they survive a switch of tab.
struct JarvisHealthTrainingState {
    enum Filter: Hashable, Identifiable {
        case all, gym, run, activities
        case group(JarvisMuscleGroup)

        var id: String {
            switch self {
            case .all: "all"
            case .gym: "gym"
            case .run: "run"
            case .activities: "activities"
            case .group(let group): "group.\(group.rawValue)"
            }
        }

        var title: String {
            switch self {
            case .all: "All"
            case .gym: "Gym"
            case .run: "Run"
            case .activities: "Activities"
            case .group(let group): group.title
            }
        }

        func accessibilityIdentifier(prefix: String) -> String {
            switch self {
            case .activities: ""
            default: "\(prefix).\(id)"
            }
        }

        static let options: [Filter] = [.all, .gym, .run] + JarvisMuscleGroup.allCases.map(Filter.group) + [.activities]
    }

    static let latestSessions = 3

    var filter = Filter.all
    var expanded: String?
    var visibleSessions = latestSessions
    var visibleMuscleLogs = latestSessions
    var visibleRecords = 10
    /// The lift, run log or muscle log waiting for the person to confirm its deletion.
    var confirmingLift: JarvisEditableLift?
    var confirmingWorkout: JarvisEditableWorkout?
    /// The unsent entry waiting for the person to confirm that it is thrown away.
    var confirmingPending: JarvisPendingTraining?
}

struct JarvisHealthTrainingTab: View {
    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    @Binding var state: JarvisHealthTrainingState
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisOpenSwipeRow) private var openSwipe

    private typealias Filter = JarvisHealthTrainingState.Filter

    private var read: JarvisHealthRead { snapshot.data.workouts }
    private var liftRows: [JarvisHealthSeries.LiftRow] { JarvisHealthSeries.liftRows(snapshot.lifts) }
    private var entries: [JarvisLiftEntry] { JarvisHealthSeries.liftEntries(liftRows) }
    private var records: [JarvisLiftRecord] { JarvisLiftStrength.records(entries) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            // Each section is its own type (#2454).
            // Each confirmation sits on the row whose button asked for it, so it opens by that button (build 188).
            logButtons.jarvisTypeBoundary()
            pendingPanel.jarvisTypeBoundary()
            sessionsPanel.jarvisTypeBoundary()
            musclesPanel.jarvisTypeBoundary()
            strength.jarvisTypeBoundary()
            recordsPanel.jarvisTypeBoundary()
        }
        .onChange(of: records.map(\.entry.id)) { _, _ in openSwipe?.wrappedValue = nil }
        .onChange(of: derived.sessions.map(\.id)) { _, _ in openSwipe?.wrappedValue = nil }
        .onChange(of: derived.muscleLogs.compactMap(\.manualWorkoutID)) { _, _ in openSwipe?.wrappedValue = nil }
    }

    /// Entries kept on this iPhone: never counted as saved, sent once with their own key.
    @ViewBuilder private var pendingPanel: some View {
        if !snapshot.pending.isEmpty {
            JarvisPanel(title: "Not sent") {
                JarvisHealthNote(text: "These entries are kept on this iPhone and are sent once when the connection is back.")
                VStack(spacing: 0) {
                    ForEach(snapshot.pending) { entry in
                        pendingRow(entry)
                        JarvisDivider()
                    }
                }
            }
            .accessibilityIdentifier("health.pending")
        }
    }

    /// The day on this iPhone's calendar, the same one saved rows use.
    private func localDay(_ date: Date) -> String {
        format.day(JarvisHealthPeriod.make(.today, now: date).endDate)
    }

    private func pendingTitle(_ entry: JarvisPendingTraining) -> String {
        switch entry.payload {
        case let .workout(groups, _, startedAt):
            let day = localDay(startedAt)
            return "Muscles · " + groups.map(\.title).joined(separator: ", ") + " · " + day
        case let .lift(name, weight, reps, sets, performedAt):
            let day = localDay(performedAt)
            return "\(name) · \(format.number(weight, fraction: 1)) kg × \(reps) × \(sets) · \(day)"
        }
    }

    private func pendingRow(_ entry: JarvisPendingTraining) -> some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(pendingTitle(entry)).jarvisType(.body).foregroundStyle(palette.ink)
                JarvisNotSentMark(title: entry.isRejected ? "The server did not accept it" : "Not sent")
            }
            .accessibilityElement(children: .combine)
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(
                    title: "Send again", identifier: "health.pending.retry." + entry.id.uuidString, isCompact: true,
                    action: { actions.retryPending(entry.id) }
                )
                JarvisLabelledButton(
                    title: "Discard", identifier: "health.pending.discard." + entry.id.uuidString, isCompact: true,
                    action: { state.confirmingPending = entry }
                )
                .confirmationDialog(
                    "Discard this entry?", isPresented: Binding(
                        get: { state.confirmingPending?.id == entry.id }, set: { if !$0 { state.confirmingPending = nil } }
                    ), titleVisibility: .visible
                ) {
                    Button("Discard entry", role: .destructive) { actions.discardPending(entry.id) }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("\(pendingTitle(entry)). It was never sent, so it is gone for good.")
                }
            }
        }
        .padding(.vertical, theme.spacing.small)
    }

    private var logButtons: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Log lift", systemImage: "dumbbell", identifier: "health.logLift",
                isDisabled: !snapshot.canLog, isFullWidth: true,
                hint: snapshot.canLog ? "" : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                role: .primary, action: actions.logLift
            )
            JarvisLabelledButton(
                title: "Log muscles", systemImage: "figure.strengthtraining.traditional", identifier: "health.logWorkout",
                isDisabled: !snapshot.canLog, isFullWidth: true,
                hint: snapshot.canLog ? "" : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                role: .standard, action: actions.logWorkout
            )
        }
    }

    /// All recorded activities inside the period (including raw activities like walks).
    private var windowSessions: [JarvisHealthSession] { derived.sessions(in: span) }

    /// Counted workouts (gym and runs only) inside the period.
    private var windowCountedSessions: [JarvisHealthSession] { derived.countedSessions(in: span) }

    private var filtered: [JarvisHealthSession] {
        switch state.filter {
        case .all: return windowCountedSessions
        case .gym: return windowCountedSessions.filter { $0.kind == .gym }
        case .run: return windowCountedSessions.filter { $0.kind == .run }
        case .activities: return windowSessions.filter { !$0.kind.isCountedWorkout }
        case .group(let group):
            // Older workouts are not all loaded, so a result there would look complete and not be.
            guard let from = snapshot.savedWorkoutsFrom else { return windowCountedSessions.filter { $0.muscleGroups.contains(group) } }
            return windowCountedSessions.filter { $0.muscleGroups.contains(group) && $0.day >= from }
        }
    }

    private func periodCaption(_ text: String) -> some View {
        Text(text).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
    }

    /// Workout energy is shown here only; it is already part of the day's active energy.
    private var workoutStats: some View {
        let list = windowCountedSessions
        let kcal = list.compactMap(\.kcal)
        return JarvisHealthFacts(facts: [
            JarvisHealthFact(label: "Gym sessions", value: "\(list.filter { $0.kind == .gym }.count)"),
            JarvisHealthFact(label: "Runs", value: "\(list.filter { $0.kind == .run }.count)"),
            JarvisHealthFact(label: "Workout kcal",
                             value: kcal.isEmpty && !list.isEmpty ? "—" : format.number(kcal.reduce(0, +))),
        ])
    }

    private var sessionsPanel: some View {
        let palette = design.palette
        let list = filtered
        let noun = state.filter == .activities ? "activities" : "workouts"
        return JarvisPanel(title: "Workouts", accessory: { periodCaption(span.periodTitle) }) {
            if !read.items.isEmpty || read.state == .empty || read.state == .available { workoutStats }
            if let from = snapshot.savedWorkoutsFrom, let window = derived.window(span), window.start < from {
                JarvisHealthNote(text: "Not all older saved entries are shown. Muscles, editing and the muscle filter cover days since \(format.day(from)) only.")
                    .accessibilityIdentifier("health.sessions.coverage")
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: theme.spacing.small) {
                    ForEach(Filter.options) { option in
                        JarvisChip(
                            title: option.title,
                            isOn: state.filter == option,
                            isLarge: false,
                            identifier: option.accessibilityIdentifier(prefix: "health.sessions")
                        ) {
                            state.filter = option
                            state.visibleSessions = JarvisHealthTrainingState.latestSessions
                        }
                    }
                }
            }
            if list.isEmpty {
                JarvisHealthReadStatus(
                    read: read,
                    emptyText: state.filter == .activities ? "No other activities in this period." : "No sessions of this kind.",
                    language: snapshot.language,
                    retry: actions.retry
                )
            } else {
                VStack(spacing: 0) {
                    JarvisHealthTableRow {
                        Spacer(minLength: 0)
                        Text("Min").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Avg bpm").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Kcal").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    }
                    .jarvisType(.caption).foregroundStyle(palette.inkFaint)
                    JarvisDivider()
                    ForEach(list.prefix(state.visibleSessions)) { session in
                        sessionRow(session)
                        JarvisDivider()
                    }
                }
                if list.count > JarvisHealthTrainingState.latestSessions {
                    let showsAll = state.visibleSessions >= list.count
                    JarvisLabelledButton(
                        title: showsAll ? "Show latest \(JarvisHealthTrainingState.latestSessions)" : "All \(list.count) \(noun)",
                        identifier: "health.sessions.more", isFullWidth: true
                    ) {
                        state.visibleSessions = showsAll ? JarvisHealthTrainingState.latestSessions : list.count
                    }
                }
            }
        }
    }

    private func sessionRow(_ session: JarvisHealthSession) -> some View {
        let palette = design.palette
        let isOpen = state.expanded == session.id
        let editable = session.editable
        let isBusy = editable.map { snapshot.deletingWorkoutID == $0.id } ?? false
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisRowButton(identifier: "health.session." + session.id, action: { state.expanded = isOpen ? nil : session.id }) {
                HStack(spacing: theme.spacing.small) {
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(session.name).jarvisType(.body).foregroundStyle(palette.ink)
                        Text(format.day(session.day)).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                        if !session.muscleGroups.isEmpty {
                            Text(session.muscleGroups.map(\.title).joined(separator: ", "))
                                .jarvisType(.caption).foregroundStyle(palette.inkMuted)
                        }
                    }
                    Spacer(minLength: 0)
                    Text(session.minutes.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.averageHeartRate.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.kcal.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                }
                .jarvisType(.numSM).foregroundStyle(palette.ink)
            }
            .disabled(isBusy)
            .jarvisSwipeRow(trailing: editable.map { workout in
                [
                    JarvisSwipeAction(id: "health.session.\(session.id).edit", title: "Edit", systemImage: "pencil",
                                      perform: { actions.editWorkout(workout) }),
                    JarvisSwipeAction(id: "health.session.\(session.id).delete", title: "Delete", systemImage: "trash",
                                      isDestructive: true, perform: { state.confirmingWorkout = workout }),
                ]
            } ?? [], isEnabled: !isBusy)
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            .confirmationDialog(
                "Delete this workout?", isPresented: Binding(
                    get: { editable != nil && state.confirmingWorkout?.id == editable?.id },
                    set: { if !$0 { state.confirmingWorkout = nil } }
                ), titleVisibility: .visible, presenting: state.confirmingWorkout
            ) { workout in
                Button("Delete workout", role: .destructive) { actions.deleteWorkout(workout.id) }
                Button("Cancel", role: .cancel) {}
            } message: { workout in
                Text("\(session.name), \(format.day(session.day)). This cannot be undone.")
            }
            if isOpen { sessionDetail(session) }
        }
    }

    private func sessionDetail(_ session: JarvisHealthSession) -> some View {
        let supportsSamples = snapshot.data.capabilities?.availableSources.contains(JarvisHealthSource.heartRate.rawValue) == true
        let language = snapshot.language
        let editable = session.editable
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisTrainingSession(
                rows: [session.row],
                name: { JarvisHealthSeries.workoutName($0, language: language) },
                language: language, client: snapshot.client, supportsSamples: supportsSamples
            )
            .id(session.id)
            if let editable {
                HStack(spacing: theme.spacing.small) {
                    JarvisLabelledButton(
                        title: "Edit", systemImage: "pencil", identifier: "health.session.edit." + editable.id,
                        isBusy: snapshot.deletingWorkoutID == editable.id, isCompact: true,
                        action: { actions.editWorkout(editable) }
                    )
                    JarvisLabelledButton(
                        title: "Delete", systemImage: "trash", identifier: "health.session.delete." + editable.id,
                        isBusy: snapshot.deletingWorkoutID == editable.id, isCompact: true, role: .danger,
                        action: { state.confirmingWorkout = editable }
                    )
                }
            }
            JarvisHealthNote(text: "Heart-rate zones and the maximum are not available yet.")
        }
    }

    /// Days each muscle was trained in the period, from the muscle logs, whether or not a workout was recorded that day.
    /// Saved logs may not reach the whole period, which the panel says.
    private var musclesPanel: some View {
        let selected = windowSessions.first { $0.id == state.expanded && !$0.muscleGroups.isEmpty }
        let window = derived.window(span)
        let logs = derived.muscleLogs.filter { window?.contains(JarvisMuscleDays.day($0.performedAt)) ?? true }
        let days: [JarvisMuscleGroup: Int] = selected.map { session in
            Dictionary(uniqueKeysWithValues: session.muscleGroups.map { ($0, 1) })
        } ?? JarvisMuscleDays(logs).dayCounts()
        let counts = JarvisMuscleGroup.allCases.compactMap { group -> (group: JarvisMuscleGroup, count: Int)? in
            days[group].map { (group: group, count: $0) }
        }
        .sorted { $0.count > $1.count }
        let most = counts.first?.count ?? 1
        return JarvisPanel(title: "Muscles trained", accessory: {
            if selected != nil {
                JarvisLabelledButton(title: "Show all", identifier: "health.muscles.all", isCompact: true) {
                    state.expanded = nil
                }
            }
        }) {
            if counts.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No muscles logged in this period.",
                                       language: snapshot.language, retry: actions.retry)
            } else {
                periodCaption(selected.map { "\($0.name) · \(format.day($0.day))" } ?? "Days by muscle")
                ForEach(counts, id: \.group) { item in
                    JarvisShareBarRow(title: item.group.title, value: "\(item.count)",
                                      share: Double(item.count) / Double(most))
                }
                if selected == nil {
                    muscleLogList(logs)
                    if let from = snapshot.savedWorkoutsFrom, let window = derived.window(span), window.start < from {
                        JarvisHealthNote(text: "Covers muscle logs since \(format.day(from)).")
                    }
                }
            }
        }
    }

    @ViewBuilder private func muscleLogList(_ logs: [JarvisGymLogEntry]) -> some View {
        if !logs.isEmpty {
            VStack(spacing: 0) {
                JarvisDivider()
                ForEach(logs.prefix(state.visibleMuscleLogs), id: \.manualWorkoutID) { log in
                    muscleLogRow(log)
                    JarvisDivider()
                }
            }
            if logs.count > JarvisHealthTrainingState.latestSessions {
                let showsAll = state.visibleMuscleLogs >= logs.count
                JarvisLabelledButton(
                    title: showsAll ? "Show latest \(JarvisHealthTrainingState.latestSessions)" : "All \(logs.count) logs",
                    identifier: "health.muscleLogs.more", isFullWidth: true
                ) {
                    state.visibleMuscleLogs = showsAll ? JarvisHealthTrainingState.latestSessions : logs.count
                }
            }
        }
    }

    @ViewBuilder private func muscleLogRow(_ log: JarvisGymLogEntry) -> some View {
        if let id = log.manualWorkoutID {
            let editable = JarvisEditableWorkout(id: id, muscleGroups: log.muscleGroups,
                                                 durationMinutes: log.manualDurationMinutes, isMuscleLog: true)
            let day = format.day(JarvisMuscleDays.day(log.performedAt))
            let muscles = log.muscleGroups.map(\.title).joined(separator: ", ")
            JarvisEditableRow(
                identifier: "health.muscleLog." + id, editTitle: "Edit", deleteTitle: "Delete",
                isBusy: snapshot.deletingWorkoutID == id,
                onEdit: { actions.editWorkout(editable) },
                onDelete: { state.confirmingWorkout = editable }
            ) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text(muscles).jarvisType(.body).foregroundStyle(design.palette.ink)
                    Text(day).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
                }
                .accessibilityElement(children: .combine)
            }
            .confirmationDialog(
                "Delete this muscle log?", isPresented: Binding(
                    get: { state.confirmingWorkout?.id == id },
                    set: { if !$0 { state.confirmingWorkout = nil } }
                ), titleVisibility: .visible
            ) {
                Button("Delete muscle log", role: .destructive) { actions.deleteWorkout(id) }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("\(muscles), \(day). This cannot be undone.")
            }
        }
    }

    /// The best set at the same reps, this period against the one before it.
    private var strength: some View {
        let palette = design.palette
        let start = derived.window(span)?.start ?? snapshot.today
        let rows = JarvisStrengthChange.progression(entries, from: start, to: snapshot.today)
        return JarvisPanel(title: "Strength", accessory: { periodCaption("Best set at matching reps · kg") }) {
            if rows.isEmpty {
                liftStatus(emptyText: "No lifts logged in this period.")
            } else {
                VStack(spacing: 0) {
                    JarvisHealthTableRow {
                        Text("Lift")
                        Spacer(minLength: 0)
                        Text("Previous").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Current").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Change").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    }
                    .jarvisType(.caption).foregroundStyle(palette.inkFaint)
                    JarvisDivider()
                    ForEach(rows) { row in
                        JarvisHealthTableRow {
                            Text("\(row.exercise) × \(row.reps)").jarvisType(.bodySmall).foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                            Text(row.previousKg.map { format.number($0, fraction: 1) } ?? "—")
                                .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                            Text(format.number(row.currentKg, fraction: 1))
                                .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                            Text(row.changeKg.map { format.signed($0, fraction: 1) } ?? "—")
                                .foregroundStyle((row.changeKg ?? 0) > 0 ? palette.positive : palette.ink)
                                .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        }
                        .jarvisType(.numSM).foregroundStyle(palette.ink)
                        .accessibilityElement(children: .combine)
                        JarvisDivider()
                    }
                }
                JarvisHealthNote(text: "A dash means no comparable set.")
                partialHistoryNote
            }
        }
    }

    @ViewBuilder private func liftStatus(emptyText: String) -> some View {
        if snapshot.liftsLoading {
            JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
        } else if snapshot.liftsFailed {
            JarvisFailureNotice(
                title: JarvisHealthFailure.failed.title(language: snapshot.language),
                actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry), action: actions.retryLifts
            )
        } else {
            JarvisHealthNote(text: emptyText)
        }
    }

    @ViewBuilder private var partialHistoryNote: some View {
        if snapshot.liftsFailed || snapshot.liftsPartial || snapshot.liftsHasMore {
            JarvisHealthNote(text: JarvisHealthCopy(language: snapshot.language).text(.partial))
        }
    }

    private var recordsPanel: some View {
        let list = records
        let editables = Dictionary(
            liftRows.compactMap { item in item.editable.map { (item.id, $0) } },
            uniquingKeysWith: { first, _ in first }
        )
        return JarvisPanel(title: "Records", subtitle: "\(list.count) lifts") {
            if list.isEmpty {
                liftStatus(emptyText: "No lifts logged yet.")
            } else {
                partialHistoryNote
                VStack(spacing: 0) {
                    ForEach(list.prefix(state.visibleRecords)) { record in
                        recordRow(record, editable: editables[record.entry.id])
                            .id(record.entry.id)
                        JarvisDivider()
                    }
                }
                if list.count > state.visibleRecords {
                    JarvisLabelledButton(title: "Show more", identifier: "health.lifts.more", isFullWidth: true) {
                        state.visibleRecords += 10
                    }
                } else if snapshot.liftsHasMore {
                    JarvisLabelledButton(title: "Load older lifts", identifier: "health.lifts.loadMore",
                                         isBusy: snapshot.liftsPaging, isDisabled: snapshot.liftsPaging, isFullWidth: true,
                                         action: actions.loadMoreLifts)
                }
                if snapshot.liftsFailed {
                    JarvisLabelledButton(
                        title: snapshot.liftsFailedOlderPage ? "Retry older lifts" : JarvisHealthCopy(language: snapshot.language).text(.retry),
                        identifier: "health.lifts.retry", isDisabled: snapshot.liftsPaging, isFullWidth: true, action: actions.retryLifts
                    )
                }
            }
        }
    }

    private func recordRow(_ record: JarvisLiftRecord, editable: JarvisEditableLift?) -> some View {
        let palette = design.palette
        let content = HStack(spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(record.entry.exercise).jarvisType(.body).foregroundStyle(palette.ink)
                Text("\(format.day(record.entry.day)) · \(format.number(record.entry.weightKg, fraction: 1)) kg × \(record.entry.reps) × \(record.entry.sets)")
                    .jarvisType(.caption).foregroundStyle(palette.inkMuted)
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: theme.spacing.xxSmall) {
                Text("\(format.number(record.estimate, fraction: 1)) kg").jarvisType(.numSM).foregroundStyle(palette.ink)
                if record.entry.isBest {
                    Text("Best").jarvisType(.caption).foregroundStyle(palette.positive)
                }
            }
        }
        .accessibilityElement(children: .combine)
        return Group {
            if let editable {
                JarvisEditableRow(
                    identifier: "health.lift." + editable.id,
                    editTitle: "Edit", deleteTitle: "Delete",
                    isBusy: snapshot.deletingLiftID == editable.id,
                    onEdit: { actions.editLift(editable) },
                    onDelete: { state.confirmingLift = editable }
                ) { content }
            } else {
                content.frame(minHeight: theme.size.touchTarget)
            }
        }
        .confirmationDialog(
            "Delete this lift?", isPresented: Binding(
                get: { editable != nil && state.confirmingLift?.id == editable?.id },
                set: { if !$0 { state.confirmingLift = nil } }
            ), titleVisibility: .visible, presenting: state.confirmingLift
        ) { lift in
            Button("Delete lift", role: .destructive) { actions.deleteLift(lift) }
            Button("Cancel", role: .cancel) {}
        } message: { lift in
            Text("\(lift.value.exerciseName), \(format.number(lift.value.weightKg, fraction: 1)) kg × \(lift.value.reps) × \(lift.value.sets). This cannot be undone.")
        }
    }
}
