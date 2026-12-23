import JarvisCore
import SwiftUI

/// Sleep, calorie, carb and fat goals for Home and Health. Stored on this device; protein uses the server target.
struct JarvisHealthGoalsSettingsView: View {
    let language: JarvisAppLanguage

    @Environment(\.dismiss) private var dismiss
    @State private var original = JarvisHealthGoals.load()
    @State private var sleep = ""
    @State private var kcal = ""
    @State private var carbs = ""
    @State private var fat = ""

    private func copy(_ key: JarvisSettingsLocalizationKey) -> String {
        JarvisSettingsLocalization.string(key, language: language)
    }

    private static func parse(_ text: String, maximum: Double) -> Double? {
        let value = Double(text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: "."))
        guard let value, value > 0, value <= maximum else { return nil }
        return value
    }

    /// An empty field means no goal; nil while a field holds something that is not a usable number.
    private var edited: JarvisHealthGoals? {
        let fields: [(String, Double)] = [(sleep, 24), (kcal, 20_000), (carbs, 2_000), (fat, 2_000)]
        guard fields.allSatisfy({ text, maximum in
            text.trimmingCharacters(in: .whitespaces).isEmpty || Self.parse(text, maximum: maximum) != nil
        }) else { return nil }
        return JarvisHealthGoals(
            sleepHours: Self.parse(sleep, maximum: 24),
            kcal: Self.parse(kcal, maximum: 20_000),
            carbsGrams: Self.parse(carbs, maximum: 2_000),
            fatGrams: Self.parse(fat, maximum: 2_000)
        )
    }

    var body: some View {
        JarvisForm {
            field(.sleepGoal, text: $sleep, id: "health.goal.sleep")
            field(.goalKcal, text: $kcal, id: "health.goal.kcal")
            field(.goalCarbs, text: $carbs, id: "health.goal.carbs")
            field(.goalFat, text: $fat, id: "health.goal.fat")
        }
        .jarvisPushedPage(title: copy(.healthGoalsRow)) {
            JarvisSheetConfirmButton(
                title: copy(.save),
                isDisabled: edited == nil || edited == original
            ) {
                edited?.save()
                dismiss()
            }
        }
        .onAppear {
            original = JarvisHealthGoals.load()
            sleep = Self.text(original.sleepHours)
            kcal = Self.text(original.kcal)
            carbs = Self.text(original.carbsGrams)
            fat = Self.text(original.fatGrams)
        }
    }

    private func field(_ title: JarvisSettingsLocalizationKey, text: Binding<String>, id: String) -> some View {
        JarvisSettingsTextField(title: copy(title), text: text, identifier: id, keyboard: .decimalPad)
    }

    private static func text(_ value: Double?) -> String {
        guard let value else { return "" }
        return value == value.rounded() ? String(Int(value)) : String(value)
    }
}
