import Charts
import JarvisCore
import SwiftUI

/// All-time data is fetched only while its card is open in the All period.
struct JarvisHistoryChart: View {
    private static let monthlyTrendHeight: CGFloat = 90
    private static let workoutHistoryHeight: CGFloat = 124

    let metric: JarvisHistoryMetric
    let client: JarvisHealthClient?
    @State private var history: JarvisMonthlyHistory?
    @State private var failed = false
    @State private var attempt = 0

    private var caption: String {
        switch metric {
        case .training: "Monthly workout calories"
        case .steps: "Steps per recorded day"
        case .sleep: "Average sleep per recorded night"
        case .nutrition: "Average kcal per logged day"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let months = history?.months {
                if metric == .training {
                    training(months)
                } else if let first = months.first, let last = months.last {
                    let total = months.reduce(0) { $0 + $1.total }
                    let days = months.reduce(0) { $0 + $1.days }
                    let value = total / Double(days)
                    Text(formatted(value)).font(JarvisFont.font(.title, weight: .semibold)).foregroundStyle(JarvisPalette.shared.primaryColor)
                    Text(caption).font(JarvisFont.font(.bodySmall))
                    Chart(months) { item in
                        BarMark(x: .value("Month", item.month),
                                y: .value(caption, item.average))
                            .foregroundStyle(JarvisPalette.shared.primaryColor)
                    }
                    .chartXAxis(.hidden)
                    .frame(height: Self.monthlyTrendHeight)
                    HStack {
                        Text(first.month)
                        Spacer()
                        if last.id != first.id { Text(last.month) }
                    }.font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
                } else { Text("No recorded history").font(JarvisFont.font(.bodySmall)) }
            } else if failed {
                Text("History unavailable").font(JarvisFont.font(.bodySmall))
                if client != nil { Button("Retry") { attempt += 1 } }
            } else { JarvisLoadingView(size: .inline) }
        }.frame(maxWidth: .infinity, alignment: .leading)
        .task(id: attempt) {
            failed = false
            do {
                guard let client else { failed = true; return }
                let result = try await client.dashboardHistory(metric)
                try Task.checkCancellation()
                history = result
            } catch { if !Task.isCancelled { failed = true } }
        }
    }

    @ViewBuilder private func training(_ months: [JarvisMonthlyHistory.Month]) -> some View {
        let count = months.reduce(0.0) { $0 + $1.total }
        let measured = months.reduce(0) { $0 + ($1.measuredWorkouts ?? 0) }
        let calories = months.compactMap(\.activeKcal)
        JarvisTrainingTotals(count: formatted(count), calories: calories.isEmpty && count > 0 ? "—" :
            (Double(measured) < count ? "≥ " : "") + formatted(calories.reduce(0, +)))
        if months.isEmpty {
            Text("No recorded workouts").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
        } else if calories.isEmpty {
            Text("Workout calories unavailable").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
        } else {
            Text(caption).font(JarvisFont.font(.subheading))
            Chart(months) { item in
                if let kcal = item.activeKcal {
                    BarMark(x: .value("Month", item.month), y: .value("Active kcal", kcal))
                        .foregroundStyle(JarvisPalette.shared.secondaryColor)
                }
            }
            .chartXScale(domain: months.map(\.month))
            .chartXAxis {
                AxisMarks(values: stride(from: 0, to: months.count, by: max(1, (months.count + 3) / 4)).map { months[$0].month }) {
                    AxisValueLabel()
                }
            }
            .frame(height: Self.workoutHistoryHeight)
        }
    }

    private func formatted(_ value: Double) -> String {
        if metric == .sleep {
            let minutes = Int((value * 60).rounded())
            return "\(minutes / 60)h \(minutes % 60)m"
        }
        return value.formatted(.number.precision(.fractionLength(0)))
    }
}
