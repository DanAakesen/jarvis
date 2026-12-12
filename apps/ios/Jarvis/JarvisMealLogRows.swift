import JarvisCore
import SwiftUI

struct JarvisMealLogRows: View {
    let client: JarvisHealthClient?
    let period: JarvisHealthPeriod?
    let language: JarvisAppLanguage

    @State private var meals: [JarvisMealLogPage.Meal] = []
    @State private var next: JarvisMealLogPage.Cursor?
    @State private var loading = true
    @State private var failure: JarvisHealthFailure?
    @State private var request = 0

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(meals) { meal in
                VStack(alignment: .leading, spacing: 4) {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline) {
                            Text(meal.name).fixedSize(horizontal: true, vertical: false)
                            Spacer(minLength: 8)
                            energy(meal)
                        }
                        VStack(alignment: .leading) {
                            Text(meal.name)
                            energy(meal)
                        }
                    }.font(JarvisFont.font(.subheading))
                    Text(detail(for: meal)).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                    let macros = nutrients(for: meal)
                    if !macros.isEmpty { Text(macros).font(JarvisFont.font(.caption)) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                if meal.id != meals.last?.id { Divider() }
            }
            if loading {
                JarvisLoadingPlaceholder(shape: .rows(2), label: "Loading meals")
            } else if let failure {
                Text(failure.title(language: language)).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                if client != nil {
                    JarvisLabelledButton(title: copy.text(.retry), action: requestPage)
                }
            } else if meals.isEmpty {
                Text("No meals logged in this period.").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
            } else if next != nil {
                JarvisLabelledButton(title: copy.text(.loadMore), action: requestPage)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisPadding(.vertical, .xSmall)
        .task(id: request) { await loadPage() }
    }

    @ViewBuilder private func energy(_ meal: JarvisMealLogPage.Meal) -> some View {
        if let kcal = meal.kcal {
            Text("\(quantity(kcal)) kcal").foregroundStyle(JarvisPalette.shared.primaryColor)
        }
    }

    private func detail(for meal: JarvisMealLogPage.Meal) -> String {
        let time = JarvisHealthLocalization.formattedDateTime(meal.occurredAt, language: language)
        let estimate = meal.confidence == "estimate" || meal.confidence == "approximate"
        return [time, meal.mealType?.capitalized, estimate ? "Estimated" : nil]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func nutrients(for meal: JarvisMealLogPage.Meal) -> String {
        [("Protein", meal.protein), ("Carbs", meal.carbs), ("Fat", meal.fat), ("Fibre", meal.fiber)]
            .compactMap { name, amount in amount.map { "\(name) \(quantity($0)) g" } }
            .joined(separator: " · ")
    }

    private func quantity(_ value: Double) -> String {
        value.formatted(.number.locale(language.locale).precision(.fractionLength(0...1)))
    }

    private func requestPage() {
        loading = true
        failure = nil
        request += 1
    }

    private func loadPage() async {
        guard loading else { return }
        guard let client else {
            loading = false
            failure = .unavailable
            return
        }
        do {
            let page = try await client.mealLog(period: period, before: next)
            try Task.checkCancellation()
            let existing = Set(meals.map(\.id))
            meals.append(contentsOf: page.items.filter { !existing.contains($0.id) })
            next = page.next
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            failure = JarvisHealthFailure(error)
        }
        loading = false
    }
}
