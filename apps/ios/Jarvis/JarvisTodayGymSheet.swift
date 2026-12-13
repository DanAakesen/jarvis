import JarvisCore
import SwiftUI

/// Home and Health share the same dated workout and max-lift forms. Both save through the on-device outbox, so an
/// entry that cannot be sent stays on the iPhone, is shown as not sent, and goes out once when the connection is back.
struct JarvisTodayGymSheet: View {
    enum Kind { case workout, lift }

    private enum Status: Equatable {
        case idle
        case saving
        case saved
        /// Kept on this iPhone and not accepted by the server yet; saving again would add a second entry.
        case kept(rejected: Bool)
        case failed(String)
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var formHeight: CGFloat = 0
    @ObservedObject var model: JarvisTodayModel
    let language: JarvisAppLanguage
    let kind: Kind

    @State private var groups: [JarvisMuscleGroup] = []
    @State private var minutes = ""
    @State private var liftName = ""
    @State private var weight = ""
    @State private var reps = ""
    @State private var sets = ""
    @State private var valuesFromPrefill = false
    @State private var exercises: [JarvisExerciseSuggestion] = []
    @State private var date: Date?
    @State private var openedAt: Date
    @State private var status: Status = .idle

    init(model: JarvisTodayModel, language: JarvisAppLanguage, kind: Kind) {
        self.model = model
        self.language = language
        self.kind = kind
        // The model's clock can be hours old (after midnight, before a refresh); the sheet starts from the real now.
        let opened = Date()
        _openedAt = State(initialValue: opened)
        _date = State(initialValue: opened)
    }

    private var prefix: String { kind == .workout ? "today.workout" : "today.lift" }

    private func copy(_ key: JarvisTodayLocalizationKey) -> String {
        JarvisTodayLocalization.string(key, language: language)
    }

    private var trimmedName: String { liftName.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The workout minutes: empty is fine, anything else must be a whole number the server accepts.
    private var parsedMinutes: (isValid: Bool, value: Int?) {
        let text = minutes.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return (true, nil) }
        guard case .success(let value) = JarvisNumberInput.integer(text, in: JarvisTrainingLimits.minutes) else { return (false, nil) }
        return (true, value)
    }

    private var minutesMessage: String? {
        parsedMinutes.isValid ? nil : "Minutes must be a whole number from 1 to \(JarvisTrainingLimits.minutes.upperBound)."
    }

    private var liftNumbers: Result<JarvisLiftNumbers, JarvisLiftNumbers.Problem> {
        JarvisLiftNumbers.parse(weight: weight, reps: reps, sets: sets)
    }

    /// Shown only for a field that has text, so an empty form does not start with a complaint.
    private var liftMessage: String? {
        JarvisLiftNumbers.typedProblem(weight: weight, reps: reps, sets: sets)?.message
    }

    private func liftDraft() -> JarvisLiftDraft? {
        guard case .success(let numbers) = liftNumbers else { return nil }
        let draft = JarvisLiftDraft(
            idempotencyKey: UUID(), exerciseName: trimmedName, weightKg: numbers.weightKg, reps: numbers.reps, sets: numbers.sets
        )
        return draft.isValid ? draft : nil
    }

    private var canSave: Bool {
        guard date != nil else { return false }
        switch status {
        case .saving, .saved, .kept: return false
        default: break
        }
        switch kind {
        case .workout: return !groups.isEmpty && parsedMinutes.isValid
        case .lift: return liftDraft() != nil
        }
    }

    private var dateBinding: Binding<Date> {
        Binding(get: { date ?? openedAt }, set: { date = $0 })
    }

    private func resetStatus() {
        if case .failed = status { status = .idle }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    DatePicker(copy(.logDate), selection: dateBinding, in: ...openedAt, displayedComponents: .date)
                        .environment(\.locale, language.locale)
                        .accessibilityIdentifier("today.log.date")
                        .padding(.horizontal)
                        .jarvisPadding(.vertical, .small)
                        .jarvisDashboardSurface()
                    if kind == .lift {
                        liftFields
                    } else {
                        workoutFields
                    }
                }
                .padding(.horizontal)
                .jarvisPadding(.vertical, .listRowVertical)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { formHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
            .jarvisAmbientBackground()
            .safeAreaInset(edge: .bottom, spacing: 0) { statusView }
            .navigationTitle(copy(kind == .workout ? .logWorkout : .logLift))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                JarvisSheetToolbar(
                    confirmTitle: copy(.save),
                    closeTitle: copy(.close),
                    isWorking: status == .saving,
                    isConfirmDisabled: !canSave,
                    onConfirm: { Task { await save() } },
                    onClose: { dismiss() }
                )
            }
        }
        .jarvisSheetChrome(detents: [.height(formHeight > 0 ? formHeight + 66 + 72 : 390), .large], dragIndicator: .visible)
        .accessibilityIdentifier("\(prefix).sheet")
        .interactiveDismissDisabled(status == .saving)
        .jarvisAnimation(reduceMotion ? nil : .easeOut(duration: JarvisThemeSpec.baseline.motion.short), value: status)
        .jarvisHaptics(.success, trigger: status == .saved) { _, saved in saved }
        .task {
            guard kind == .lift else { return }
            let cache = JarvisExerciseCache()
            exercises = cache.load()
            guard let client = model.healthClient, let fresh = try? await client.exercises() else { return }
            exercises = fresh
            cache.save(fresh)
        }
    }

    // MARK: Workout

    private var workoutFields: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Muscle groups trained").font(JarvisFont.font(.heading))
            Text("Tap every group you trained in this workout. Pick at least one.")
                .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible()), count: dynamicTypeSize.isAccessibilitySize ? 1 : 2), alignment: .leading) {
                ForEach(JarvisMuscleGroup.allCases) { group in
                    JarvisChip(
                        title: group.title, isOn: groups.contains(group), isLarge: false,
                        identifier: "today.workout.group.\(group.rawValue)"
                    ) {
                        if let index = groups.firstIndex(of: group) {
                            groups.remove(at: index)
                        } else {
                            groups = JarvisMuscleGroup.normalized(groups + [group])
                        }
                        resetStatus()
                    }
                }
            }
            Divider()
            numberField("Minutes (optional)", text: $minutes, keyboard: .numberPad, id: "minutes", prefix: "today.workout")
            if let minutesMessage { problemText(minutesMessage, id: "today.workout.minutes.problem") }
        }
        .padding()
        .jarvisDashboardSurface()
    }

    // MARK: Max lift

    private var liftFields: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(copy(.liftName)).font(JarvisFont.font(.heading))
            TextField(copy(.liftName), text: $liftName)
                .textFieldStyle(.roundedBorder)
                .textInputAutocapitalization(.sentences)
                .accessibilityIdentifier("today.lift.name")
                .onChange(of: liftName) {
                    resetStatus()
                    prefillIfKnown()
                }
            let suggestions = JarvisExerciseList.matching(liftName, in: exercises)
            if !suggestions.isEmpty {
                ScrollView(.horizontal) {
                    JarvisThemeHStack(spacing: .small) {
                        ForEach(suggestions) { suggestion in
                            JarvisLabelledButton(title: suggestion.exerciseName, identifier: "today.lift.suggestion.\(suggestion.exerciseKey)", isCompact: true) {
                                liftName = suggestion.exerciseName
                                fill(from: suggestion)
                            }
                        }
                    }
                }
                .scrollIndicators(.hidden)
            }
            Divider()
            let layout = dynamicTypeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(spacing: 12))
            layout {
                numberField("kg", text: $weight, keyboard: .decimalPad, id: "weight", prefix: "today.lift")
                numberField(copy(.reps), text: $reps, keyboard: .numberPad, id: "reps", prefix: "today.lift")
                numberField(copy(.sets), text: $sets, keyboard: .numberPad, id: "sets", prefix: "today.lift")
            }
            if let liftMessage { problemText(liftMessage, id: "today.lift.problem") }
        }
        .padding()
        .jarvisDashboardSurface()
    }

    private func problemText(_ message: String, id: String) -> some View {
        Label(message, systemImage: "exclamationmark.triangle")
            .font(JarvisFont.font(.bodySmall))
            .foregroundStyle(JarvisStatusRole.failure.color)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier(id)
    }

    private func fill(from suggestion: JarvisExerciseSuggestion) {
        weight = suggestion.weightKg.formatted(.number.grouping(.never).precision(.fractionLength(0...2)))
        reps = String(suggestion.reps)
        sets = String(suggestion.sets)
        valuesFromPrefill = true
        resetStatus()
    }

    /// An exact earlier exercise fills kg, reps and sets once, and never over numbers the person typed.
    private func prefillIfKnown() {
        guard let known = JarvisExerciseList.prefill(for: liftName, in: exercises),
              valuesFromPrefill || (weight.isEmpty && reps.isEmpty && sets.isEmpty) else { return }
        fill(from: known)
    }

    private func numberField(_ title: String, text: Binding<String>, keyboard: UIKeyboardType, id: String, prefix: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            TextField("—", text: text)
                .textFieldStyle(.roundedBorder)
                .keyboardType(keyboard)
                .accessibilityLabel(title)
                .accessibilityIdentifier("\(prefix).\(id)")
                .onChange(of: text.wrappedValue) {
                    if id != "minutes", !(valuesFromPrefill && text.wrappedValue == fillValue(id)) { valuesFromPrefill = false }
                    resetStatus()
                }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func fillValue(_ id: String) -> String? {
        guard let known = JarvisExerciseList.prefill(for: liftName, in: exercises) else { return nil }
        switch id {
        case "weight": return known.weightKg.formatted(.number.grouping(.never).precision(.fractionLength(0...2)))
        case "reps": return String(known.reps)
        case "sets": return String(known.sets)
        default: return nil
        }
    }

    // MARK: Status and save

    @ViewBuilder
    private var statusView: some View {
        switch status {
        case .idle:
            EmptyView()
        case .saving:
            Label(copy(.saving), systemImage: "arrow.triangle.2.circlepath")
                .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
                .padding(.horizontal)
                .accessibilityIdentifier("today.log.status")
        case .saved:
            EmptyView()
        case .kept(let rejected):
            VStack(alignment: .leading, spacing: 4) {
                JarvisNotSentMark()
                Text(rejected
                    ? "The server did not accept this entry. It stays under Health > Training, where you can discard it."
                    : "Kept on this iPhone. It is sent once when the connection is back.")
                    .font(JarvisFont.font(.bodySmall))
            }
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
            .padding(.horizontal)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.updatesFrequently)
            .accessibilityIdentifier("today.log.status")
        case .failed(let message):
            Label(message, systemImage: "exclamationmark.triangle")
                .foregroundStyle(JarvisStatusRole.failure.color)
                .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
                .padding(.horizontal)
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(.updatesFrequently)
                .accessibilityIdentifier("today.log.status")
        }
    }

    /// The chosen day at the current time of day.
    private func moment(on day: Date) -> Date {
        let calendar = Calendar.current
        let now = Date()
        let time = calendar.dateComponents([.hour, .minute], from: now)
        var parts = calendar.dateComponents([.year, .month, .day], from: day)
        parts.hour = time.hour
        parts.minute = time.minute
        return min(calendar.date(from: parts) ?? day, now)
    }

    private func save() async {
        guard let date, canSave else { return }
        let payload: JarvisPendingTraining.Payload
        switch kind {
        case .workout:
            payload = .workout(muscleGroups: groups, durationMinutes: parsedMinutes.value, startedAt: moment(on: date))
        case .lift:
            guard let draft = liftDraft() else { return }
            payload = .lift(
                exerciseName: draft.exerciseName, weightKg: draft.weightKg, reps: draft.reps, sets: draft.sets,
                performedAt: moment(on: date)
            )
        }
        status = .saving
        switch await model.logTraining(payload) {
        case .saved:
            status = .saved
            dismiss()
        case .notSent(let rejected):
            status = .kept(rejected: rejected)
        case .unavailable:
            status = .failed(copy(.saveUnavailable))
        }
    }
}
