import JarvisCore
import SwiftUI

/// Changes the muscle groups of a muscle log, or the groups and minutes of a saved run. Only what changed is sent.
struct JarvisWorkoutEditorSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let workout: JarvisEditableWorkout
    let onSave: (JarvisWorkoutEdit) async throws -> Void
    @State private var groups: [JarvisMuscleGroup]
    @State private var minutes: String
    @State private var saving = false
    @State private var failed = false

    init(workout: JarvisEditableWorkout, onSave: @escaping (JarvisWorkoutEdit) async throws -> Void) {
        self.workout = workout
        self.onSave = onSave
        _groups = State(initialValue: JarvisMuscleGroup.normalized(workout.muscleGroups))
        _minutes = State(initialValue: workout.durationMinutes.map(String.init) ?? "")
    }

    /// The minutes field: empty clears the saved value, anything else must be a whole number from 1 to 1440.
    private var minutesResult: Result<Int, JarvisNumberProblem> {
        JarvisNumberInput.integer(minutes, in: JarvisTrainingLimits.minutes)
    }

    private var minutesMessage: String? {
        guard case .failure(let problem) = minutesResult, problem != .empty else { return nil }
        let range = JarvisTrainingLimits.minutes
        return "Minutes must be a whole number from \(range.lowerBound) to \(range.upperBound), or empty."
    }

    private var edit: JarvisWorkoutEdit? {
        guard !groups.isEmpty else { return nil }
        let change: JarvisWorkoutEdit.Minutes
        switch minutesResult {
        case _ where workout.isMuscleLog: change = .unchanged
        case .success(let value): change = value == workout.durationMinutes ? .unchanged : .set(value)
        case .failure(.empty): change = workout.durationMinutes == nil ? .unchanged : .cleared
        case .failure: return nil
        }
        let groupsChanged = Set(groups) != Set(workout.muscleGroups)
        let value = JarvisWorkoutEdit(muscleGroups: groupsChanged ? groups : nil, minutes: change)
        return value.isValid ? value : nil
    }

    var body: some View {
        NavigationStack {
            JarvisForm {
                Section("Muscle groups trained") {
                    LazyVGrid(
                        columns: Array(repeating: GridItem(.flexible()), count: dynamicTypeSize.isAccessibilitySize ? 1 : 2),
                        alignment: .leading
                    ) {
                        ForEach(JarvisMuscleGroup.allCases) { group in
                            JarvisChip(
                                title: group.title, isOn: groups.contains(group), isLarge: false,
                                identifier: "health.workout.edit.group.\(group.rawValue)"
                            ) {
                                if let index = groups.firstIndex(of: group) {
                                    groups.remove(at: index)
                                } else {
                                    groups = JarvisMuscleGroup.normalized(groups + [group])
                                }
                            }
                        }
                    }
                    if groups.isEmpty {
                        Text("Pick at least one muscle group.")
                            .accessibilityIdentifier("health.workout.edit.groupsHint")
                    }
                }
                if !workout.isMuscleLog {
                    Section {
                        LabeledContent("Minutes") {
                            TextField("Minutes", text: $minutes)
                                .multilineTextAlignment(.trailing)
                                .keyboardType(.numberPad)
                                .accessibilityLabel("Minutes")
                                .accessibilityIdentifier("health.workout.edit.minutes")
                        }
                        if let minutesMessage {
                            Text(minutesMessage)
                                .foregroundStyle(JarvisStatusRole.failure.color)
                                .accessibilityIdentifier("health.workout.edit.minutesHint")
                        }
                    }
                }
                if failed {
                    Text("The change could not be confirmed. Close and refresh before trying again.")
                        .foregroundStyle(JarvisStatusRole.failure.color)
                        .accessibilityIdentifier("health.workout.edit.error")
                }
            }
            .disabled(saving)
            .navigationTitle(workout.isMuscleLog ? "Edit muscles" : "Edit workout")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                JarvisSheetToolbar(
                    confirmTitle: "Save", closeTitle: "Close",
                    isWorking: saving, isConfirmDisabled: edit == nil || failed,
                    onConfirm: { Task { await save() } }, onClose: { dismiss() }
                )
            }
            .jarvisAmbientBackground(transparentNavigationBar: true)
        }
        .interactiveDismissDisabled(saving)
    }

    private func save() async {
        guard !saving, !failed, let edit else { return }
        saving = true
        defer { saving = false }
        do { try await onSave(edit); dismiss() }
        catch { failed = true }
    }
}
