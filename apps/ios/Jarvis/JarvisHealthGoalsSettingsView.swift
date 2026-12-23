import JarvisCore
import SwiftUI

/// Sleep, calorie, carb and fat goals for Home and Health. The sleep goal is shared through the server when it offers
/// one; the others are stored on this device. Protein uses the server target.
struct JarvisHealthGoalsSettingsView: View {
    let client: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let readOnly: Bool
    let onFailure: (Error) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var original = JarvisHealthGoals.load()
    @State private var sleep = ""
    @State private var sleepBaseline = ""
    @State private var kcal = ""
    @State private var carbs = ""
    @State private var fat = ""
    @State private var saving = false
    @State private var error: String?

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private static func parse(_ text: String, maximum: Double, allowsZero: Bool = false) -> Double? {
        let value = Double(text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: "."))
        guard let value, value > 0 || (allowsZero && value == 0), value <= maximum else { return nil }
        return value
    }

    private static func parseSleep(_ text: String) -> Double? { parse(text, maximum: 24, allowsZero: true) }

    /// An empty field means no goal; nil while a field holds something that is not a usable number.
    private var edited: JarvisHealthGoals? {
        let fields: [(String, Double, Bool)] = [
            (sleep, 24, true), (kcal, 20_000, false), (carbs, 2_000, false), (fat, 2_000, false),
        ]
        guard fields.allSatisfy({ text, maximum, allowsZero in
            text.trimmingCharacters(in: .whitespaces).isEmpty
                || Self.parse(text, maximum: maximum, allowsZero: allowsZero) != nil
        }) else { return nil }
        return JarvisHealthGoals(
            sleepHours: Self.parseSleep(sleep),
            kcal: Self.parse(kcal, maximum: 20_000),
            carbsGrams: Self.parse(carbs, maximum: 2_000),
            fatGrams: Self.parse(fat, maximum: 2_000)
        )
    }

    /// Only a sleep goal the owner typed is shared, never one the field was filled with.
    private var sleepEdited: Bool { Self.parseSleep(sleep) != Self.parseSleep(sleepBaseline) }

    private var unchanged: Bool {
        guard var goals = edited else { return true }
        goals.sleepHours = original.sleepHours
        return !sleepEdited && goals == original
    }

    var body: some View {
        JarvisForm {
            if let error {
                Text(error).foregroundStyle(JarvisStatusRole.failure.color)
            }
            field(.sleepGoal, text: $sleep, id: "health.goal.sleep")
                .disabled(readOnly)
            field(.goalKcal, text: $kcal, id: "health.goal.kcal")
            field(.goalCarbs, text: $carbs, id: "health.goal.carbs")
            field(.goalFat, text: $fat, id: "health.goal.fat")
        }
        .jarvisPushedPage(title: copy(.healthGoalsRow)) {
            JarvisSheetConfirmButton(
                title: copy(.save),
                isWorking: saving,
                isDisabled: unchanged
            ) {
                Task { await save() }
            }
        }
        .task { await load() }
    }

    private func load() async {
        original = JarvisHealthGoals.load()
        sleep = Self.text(original.sleepHours)
        sleepBaseline = sleep
        kcal = Self.text(original.kcal)
        carbs = Self.text(original.carbsGrams)
        fat = Self.text(original.fatGrams)
        error = nil
        guard let client else { return }
        let repository = await JarvisAppCache.sleepTargetRepository { _ in
            .modified(try await client.loadSleepTarget(), validator: nil)
        }
        for await update in repository.updates(force: true) {
            guard !Task.isCancelled else { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                show(value.targets.sleepHours)
            case .refreshing: break
            case .failed(let failure, _):
                // An older server shares no sleep goal; the one on this device still applies.
                if (failure as? JarvisSettingsClientError) != .notFound {
                    error = copy(.loadFailed)
                    onFailure(failure)
                }
            }
        }
    }

    /// The shared goal replaces the device one unless the owner has started typing.
    private func show(_ shared: Double?) {
        guard let shared = JarvisSleepGoal.valid(shared), sleep == sleepBaseline else { return }
        sleep = Self.text(shared)
        sleepBaseline = sleep
    }

    private func save() async {
        guard var goals = edited, !saving else { return }
        let hours = goals.sleepHours
        goals.sleepHours = original.sleepHours
        goals.save()
        original = goals
        guard sleepEdited, !readOnly else { dismiss(); return }
        saving = true
        defer { saving = false }
        error = nil
        do {
            if let client, let hours {
                let saved = try await client.saveSleepTarget(hours)
                let repository = await JarvisAppCache.sleepTargetRepository { _ in .modified(saved, validator: nil) }
                _ = await repository.resolve(force: true)
                await JarvisAppCache.invalidateAll(.health)
            } else if let client, let shared = try await client.loadSleepTarget().targets.sleepHours {
                // The server keeps a shared goal once set, so show it again instead of pretending it is gone.
                sleep = Self.text(shared)
                sleepBaseline = sleep
                error = copy(.sleepCannotClear)
                return
            }
        } catch JarvisSettingsClientError.notFound {
            // An older server: keep the goal on this device until it can be shared.
        } catch {
            self.error = copy(.saveFailed)
            onFailure(error)
            return
        }
        goals.sleepHours = hours
        goals.save()
        dismiss()
    }

    private func field(_ title: JarvisSettingsLocalizationKey, text: Binding<String>, id: String) -> some View {
        JarvisSettingsTextField(title: copy(title), text: text, identifier: id, keyboard: .decimalPad)
    }

    private static func text(_ value: Double?) -> String {
        guard let value else { return "" }
        return value == value.rounded() ? String(Int(value)) : String(value)
    }
}
