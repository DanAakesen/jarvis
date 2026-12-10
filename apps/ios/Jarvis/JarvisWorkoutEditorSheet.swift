import JarvisCore
import SwiftUI

/// Changes the muscle groups and the minutes of a saved workout. Only what changed is sent.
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

    /// The minutes field: empty keeps the saved value, anything else must be a whole number the server accepts.
    private var enteredMinutes: Int? { JarvisNumberInput.integer(minutes) }

    private var edit: JarvisWorkoutEdit? {
        let trimmed = minutes.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, enteredMinutes == nil { return nil }
        let groupsChanged = Set(groups) != Set(workout.muscleGroups)
        let minutesChanged = enteredMinutes != nil && enteredMinutes != workout.durationMinutes
        let value = JarvisWorkoutEdit(
            muscleGroups: groupsChanged ? groups : nil, durationMinutes: minutesChanged ? enteredMinutes : nil
        )
        return value.isValid && !groups.isEmpty ? value : nil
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
                Section {
                    LabeledContent("Minutes") {
                        TextField("Minutes", text: $minutes)
                            .multilineTextAlignment(.trailing)
                            .keyboardType(.numberPad)
                            .accessibilityLabel("Minutes")
                            .accessibilityIdentifier("health.workout.edit.minutes")
                    }
                }
                if failed {
                    Text("The change could not be confirmed. Close and refresh the workouts before trying again.")
                        .foregroundStyle(JarvisStatusRole.failure.color)
                        .accessibilityIdentifier("health.workout.edit.error")
                }
            }
            .disabled(saving)
            .navigationTitle("Edit workout")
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
