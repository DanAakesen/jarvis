import AVFoundation
import Charts
import JarvisCore
import SwiftUI
import UIKit

private enum JarvisHealthChartLayout {
    static let workoutEnergyHeight: CGFloat = 124
    static let hourlyStepsHeight: CGFloat = 92
    static let sleepStageRowHeight: CGFloat = 20
    static let sleepStagesHeight: CGFloat = 80
}

struct JarvisHealthCards<Lifts: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @ScaledMetric(relativeTo: .subheadline) private var macroLabelWidth = 54.0
    let data: JarvisHealthDashboardData
    let goals: JarvisHealthGoals
    let language: JarvisAppLanguage
    let client: JarvisHealthClient?
    let dashboardLoadID: UUID?
    let steps: JarvisStepsSnapshot?
    let night: JarvisSleepTimeline
    let onPhoto: ((Data) -> Void)?
    let onMealSaved: () async -> Void
    @ViewBuilder let lifts: () -> Lifts
    @State private var training = JarvisHealthPeriodPreset.sevenDays
    @State private var stepRange = JarvisHealthPeriodPreset.today
    @State private var sleep = JarvisHealthPeriodPreset.today
    @State private var nutrition = JarvisHealthPeriodPreset.today
    @State private var fullHistory: Set<JarvisHistoryMetric> = []
    @State private var selectedDay: String?
    @State private var showingMeal = false
    @State private var pendingMeal: JarvisManualMeal?
    @State private var showingCamera = false
    @State private var captured: Data?
    @State private var captureError: String?
    @State private var mealReceipt: JarvisManualMeal?
    @State private var showingMealLog = false

    @Environment(\.dynamicTypeSize) private var typeSize
    private let accent = JarvisPalette.shared.primaryColor
    private let secondary = JarvisPalette.shared.secondaryColor
    private func period(_ value: JarvisHealthPeriodPreset) -> JarvisHealthPeriod {
        .make(value, now: data.activityNow)
    }
    private func range(_ value: Binding<JarvisHealthPeriodPreset>, _ metric: JarvisHistoryMetric) -> some View {
        let key = metric.rawValue
        return JarvisHistoryPeriodSelector(title: "Period", identifierPrefix: "health.\(key).period",
            items: JarvisHealthPeriodPreset.dashboardPresets.map {
                JarvisTabItem(tag: $0, title: $0 == .today ? "Today" : "\($0.dayCount)d", identifier: "health.\(key).\($0.rawValue)")
            }, selection: value, all: Binding(get: { fullHistory.contains(metric) }, set: { on in
                if on { fullHistory.insert(metric) } else { fullHistory.remove(metric) }
            }))
    }
    private func number(_ value: Double?) -> String {
        value?.formatted(.number.locale(language.locale).precision(.fractionLength(0))) ?? "—"
    }
    private func duration(_ hours: Double?) -> String {
        guard let hours else { return "—" }
        let mins = Int((hours * 60).rounded())
        if mins < 60 { return "\(mins)m" }
        if mins.isMultiple(of: 60) { return "\(mins / 60)h" }
        return "\(mins / 60)h \(mins % 60)m"
    }

    private func historyChart(_ metric: JarvisHistoryMetric) -> some View {
        JarvisHistoryChart(metric: metric, client: client)
            .id(dashboardLoadID)
    }

    var body: some View {
        VStack(spacing: 12) {
            JarvisPageHeroCard(title: "Training", accessory: { range($training, .training) }) {
                if fullHistory.contains(.training) {
                    historyChart(.training)
                    workoutTypes(in: workoutRows(in: period(.thirtyDays)), recentOnly: true)
                } else { trainingSummary }
                Divider()
                lifts()
            }.accessibilityIdentifier("health.hero.training")
            JarvisPageHeroCard(title: "Steps", accessory: { range($stepRange, .steps) }) {
                if fullHistory.contains(.steps) {
                    historyChart(.steps)
                } else { stepSummary }
            }
            JarvisPageHeroCard(title: "Sleep", accessory: { range($sleep, .sleep) }) {
                if fullHistory.contains(.sleep) {
                    historyChart(.sleep)
                } else { sleepSummary }
            }.accessibilityIdentifier("health.hero.sleep").id("sleep")
            JarvisPageHeroCard(title: "Nutrition", accessory: { range($nutrition, .nutrition) }) {
                if fullHistory.contains(.nutrition) {
                    historyChart(.nutrition)
                } else { nutritionSummary }
                let mealLayout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
                mealLayout {
                    JarvisLabelledButton(title: "Log meal", systemImage: "plus", identifier: "health.nutrition.add",
                        isDisabled: client == nil) { showingMeal = true }
                    JarvisLabelledButton(title: "Scan meal", systemImage: "camera", isDisabled: onPhoto == nil) {
                        Task { await openCamera() }
                    }
                }.frame(maxWidth: .infinity).jarvisPadding(.top, .xSmall).id("meal-actions")
                if let captureError { Text(captureError).font(JarvisFont.font(.bodySmall)) }
                if let mealReceipt { Text("\(number(mealReceipt.energyKcal)) kcal logged").font(JarvisFont.font(.bodySmall)).accessibilityIdentifier("health.nutrition.saved") }
                Divider()
                DisclosureGroup(isExpanded: $showingMealLog) {
                    if showingMealLog {
                        JarvisMealLogRows(client: client, period: fullHistory.contains(.nutrition) ? nil : period(nutrition),
                                          language: language)
                            .id(fullHistory.contains(.nutrition) ? "all" : period(nutrition).startDate + period(nutrition).endDate)
                            .id(dashboardLoadID)
                    }
                } label: {
                    Text(showingMealLog ? "Show fewer meals" : "Show more")
                        .jarvisType(.subheading)
                        .accessibilityLabel(showingMealLog ? "Hide logged meals" : "Show more logged meals")
                }
                .tint(accent)
                .accessibilityIdentifier("health.nutrition.mealLog")
            }.accessibilityIdentifier("health.hero.nutrition").id("nutrition")
        }
        .onChange(of: training) { _, _ in selectedDay = nil }
        .onChange(of: fullHistory.contains(.training)) { _, _ in selectedDay = nil }
        .sheet(isPresented: $showingMeal) {
            if let client {
                JarvisManualMealSheet(client: client, pending: $pendingMeal) { meal in
                    mealReceipt = meal
                    await onMealSaved()
                }.jarvisSheetChrome(detents: [.medium, .large])
            }
        }
        .fullScreenCover(isPresented: $showingCamera, onDismiss: {
            if let captured { onPhoto?(captured); self.captured = nil }
        }) {
            JarvisMealCamera { photo in
                captured = photo
                showingCamera = false
            } failed: {
                captureError = "The photo could not be attached. Try taking it again."
                showingCamera = false
            }.ignoresSafeArea()
        }
    }

    private func day(_ row: [String: JSONValue]) -> String? {
        JarvisHealthLogic.day(row["workout_date"]?.stringValue ?? row["start_at"]?.stringValue)
    }
    private func workoutRows(in window: JarvisHealthPeriod) -> [[String: JSONValue]] {
        data.workouts.items.filter { row in
            guard JarvisHealthLogic.workoutKind(
                type: row["workout_type"]?.stringValue,
                session: row["session"]?.stringValue,
                isManual: row["manual_workout_id"]?.stringValue != nil
            ).isCountedWorkout else { return false }
            return day(row).map { (window.startDate...window.endDate).contains($0) } ?? false
        }
    }

    private func name(_ row: [String: JSONValue]) -> String {
        let raw = row["workout_type"]?.stringValue
        let session = row["session"]?.stringValue
        if let type = JarvisGymSessionType(rawValue: session?.lowercased() ?? ""), type != .other {
            if type != .cardio || JarvisHealthLogic.workoutKind(raw) != .run {
                return type.title(language: language)
            }
        }
        let localized = JarvisHealthLocalization.workoutName(raw, language: language)
        if localized != JarvisHealthLocalization.string(.workout, language: language) { return localized }
        if let session, !session.isEmpty, session.lowercased() != "other" { return session }
        if let raw, raw.rangeOfCharacter(from: .letters) != nil, !raw.lowercased().hasPrefix("healthkit"),
           raw.lowercased() != "other" { return raw.capitalized }
        return JarvisGymSessionType.other.title(language: language)
    }

    @ViewBuilder private func workoutTypes(in rows: [[String: JSONValue]], recentOnly: Bool = false) -> some View {
        if !rows.isEmpty {
            let groups = Dictionary(grouping: rows, by: name)
            let names = groups.keys.sorted { lhs, rhs in
                let left = groups[lhs]?.count ?? 0
                let right = groups[rhs]?.count ?? 0
                return left == right ? lhs.localizedStandardCompare(rhs) == .orderedAscending : left > right
            }
            DisclosureGroup {
                ForEach(names, id: \.self) { title in
                    LabeledContent(title, value: (groups[title]?.count ?? 0).formatted())
                        .jarvisType(.bodySmall).padding(.vertical, theme.spacing.compact / 2)
                }
            } label: {
                HStack {
                    Text("Workout types").jarvisType(.heading)
                    Spacer()
                    if recentOnly { Text("Last 30 days").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
                }
                .foregroundStyle(JarvisTextTone.primary.style)
            }
            .tint(.secondary)
            .accessibilityIdentifier("health.training.workoutTypes")
        }
    }
    private func workoutKcal(_ row: [String: JSONValue]) -> Double? {
        guard let value = row["active_energy_value"]?.numberValue else { return nil }
        switch row["active_energy_unit"]?.stringValue?.lowercased() {
        case "kcal", "kilocalories": return value
        case "kj": return value / 4.184
        case "j": return value / 4184
        default: return nil
        }
    }

    private var trainingSummary: some View {
        let window = period(training)
        let rows = workoutRows(in: window)
        let readable = data.workouts.state == .available || data.workouts.state == .empty
        let measured = rows.compactMap(workoutKcal)
        let partial = data.workouts.hasMore
        return VStack(alignment: .leading, spacing: 12) {
            JarvisTrainingTotals(
                count: readable ? (partial ? "≥ " : "") + String(rows.count) : "—",
                calories: readable && (!measured.isEmpty || rows.isEmpty && !partial)
                    ? (partial || measured.count < rows.count ? "≥ " : "") + number(measured.reduce(0, +)) : "—"
            )
            if readable {
                if rows.isEmpty {
                    Text(partial ? "Workout history is incomplete" : "No workouts recorded")
                        .font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                } else if training == .today {
                    workoutInspector(rows)
                } else {
                    workoutEnergyChart(window, rows: rows)
                }
                workoutTypes(in: rows)
            } else {
                JarvisHealthStateLine(state: data.workouts.state, language: language)
            }
        }
    }

    private func workoutEnergyChart(_ window: JarvisHealthPeriod, rows: [[String: JSONValue]]) -> some View {
        let days = JarvisHealthChartValues(values: [:], endingOn: window.endDate, count: window.dayCount, target: nil).days
        let grouped = Dictionary(grouping: rows) { day($0) ?? "" }
        return VStack(alignment: .leading, spacing: 8) {
            Text("Workout calories").jarvisType(.subheading)
            if rows.contains(where: { workoutKcal($0) != nil }) {
                Chart(days) { item in
                    let values = (grouped[item.date] ?? []).compactMap(workoutKcal)
                    if !values.isEmpty {
                        BarMark(x: .value("Day", item.date), y: .value("Active kcal", values.reduce(0, +)))
                            .foregroundStyle(secondary)
                            .opacity(selectedDay == nil || selectedDay == item.date ? 1 : 0.45)
                    }
                }
                .chartXScale(domain: days.map(\.date))
                .chartXAxis { AxisMarks(values: stride(from: 0, to: days.count, by: max(1, (days.count + 6) / 7)).map { days[$0].date }) { value in
                    if let key = value.as(String.self) { AxisValueLabel(JarvisHealthBarChart.dayLabel(key, language: language, dense: days.count > 7)) }
                } }
                .chartXSelection(value: $selectedDay)
                .chartGesture { proxy in
                    SpatialTapGesture().onEnded { event in proxy.selectXValue(at: event.location.x) }
                }
                .frame(height: JarvisHealthChartLayout.workoutEnergyHeight)
            } else { Text("Workout calories unavailable").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
            if let selectedDay {
                Text(JarvisHealthLocalization.formattedDate(selectedDay, language: language)).jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                if let sessions = grouped[selectedDay] { workoutInspector(sessions).id(selectedDay) }
                else { Text("No workouts recorded").font(JarvisFont.font(.bodySmall)) }
            }
        }
    }

    private func workoutInspector(_ rows: [[String: JSONValue]]) -> some View {
        JarvisTrainingSession(rows: rows, name: name, language: language, client: client,
                              supportsSamples: data.capabilities?.availableSources.contains(JarvisHealthSource.heartRate.rawValue) == true)
            .id(dashboardLoadID)
    }

    private var stepSummary: some View {
        let window = period(stepRange)
        var values: [String: Double] = [:]
        for row in data.steps.items {
            if let day = JarvisHealthLogic.day(row["metric_date"]?.stringValue), let value = row["value"]?.numberValue { values[day] = value }
        }
        return VStack(alignment: .leading, spacing: 8) {
            if stepRange == .today {
                Text(number(values[window.endDate]) + " steps")
                    .jarvisType(.numLG).foregroundStyle(accent)
                if let steps, values[window.endDate] != nil {
                    let hour = JarvisHealthSyncWindow.calendar.component(.hour, from: data.activityNow)
                    Chart {
                        ForEach(0...hour, id: \.self) { index in
                            LineMark(x: .value("Hour", index), y: .value("Steps", steps.hourly.prefix(index + 1).reduce(0,+)), series: .value("Series", "Today"))
                                .foregroundStyle(accent)
                        }
                        if let usual = steps.typicalCumulative {
                            ForEach(0..<24, id: \.self) { index in
                                LineMark(x: .value("Hour", index), y: .value("Steps", usual[index]), series: .value("Series", "Usual"))
                                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4,3])).foregroundStyle(secondary)
                            }
                        }
                    }.chartXScale(domain: 0...24).frame(height: JarvisHealthChartLayout.hourlyStepsHeight)
                    if let usual = steps.typicalCumulative {
                        Text("Usually \(number(usual[hour])) by the end of this hour").jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                } else { Text("Hourly steps unavailable").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
            } else {
                let series = JarvisHealthChartValues(values: values, endingOn: window.endDate,
                    count: window.dayCount, target: data.trainingTargets?.targets.dailySteps)
                JarvisHealthBarChart(values: series, unit: "steps", title: "Daily steps",
                    identifier: "health.chart.steps", language: language, state: data.steps.state,
                    prominentHeadline: true, format: number)
            }
        }
    }

    private var sleepSummary: some View {
        let window = period(sleep)
        let measured = night
        var items = data.sleep.items
        let date = period(.today).endDate
        let retained = JarvisHealthSleepNight.nights(from: items)[date]
        if let night = measured.dailyRow(date: date, retained: retained), sleep == .today || retained?.total == nil {
            items.removeAll { $0["sleep_date"]?.stringValue.map { String($0.prefix(10)) } == date }
            items.append(night)
        }
        let average = JarvisHealthSleepSummary(items: items, period: window)
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .bottom) {
                VStack(alignment: .leading) {
                    Text(duration(average.total)).jarvisType(.numXL).foregroundStyle(accent)
                    Text(sleep == .today ? "Asleep last night" : "Average sleep").jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                }
                Spacer()
                Text("\(duration(goals.sleepHours)) goal").font(JarvisFont.font(.bodySmall))
            }
            if sleep == .today {
                if measured.stagedHours == 0 { Text("Sleep stage timeline unavailable").font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style) }
                else {
                    JarvisNightChart(timeline: measured)
                    if let total = average.total, total - measured.stagedHours >= 1.0 / 60 {
                        Text("Stages recorded for \(duration(measured.stagedHours)) of sleep").jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
                Divider()
                HStack {
                    ForEach(Array(zip(["Awake", "REM", "Core", "Deep"], [average.awake, average.rem, average.light, average.deep])), id: \.0) { label, hours in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(label).jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                            Text(duration(hours)).jarvisType(.numSM)
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else {
                let values = JarvisHealthSleepNight.nights(from: items).compactMapValues(\.total)
                JarvisHealthBarChart(values: .init(values: values, endingOn: window.endDate, count: window.dayCount, target: goals.sleepHours),
                    unit: "", title: "Sleep by night", identifier: "health.chart.sleep", language: language, state: data.sleep.state,
                    showSummary: false, barColor: secondary, format: { duration($0) })
                Text("\(average.nightCount) of \(window.dayCount) nights recorded").jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
    }

    private var nutritionSummary: some View {
        let window = period(nutrition)
        let recorded = JarvisHealthNutritionSummary(items: data.nutritionDays.items, period: window)
        let today = nutrition == .today
        let budget = data.todayBudget?.kcal
        let amount = today ? budget?.eatenKcal : recorded.average(.kcal)
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                VStack(alignment: .leading) {
                    Text("\(number(amount)) kcal").jarvisType(.numLG).foregroundStyle(accent)
                    Text(today ? "Food logged today" : "Average per logged day").jarvisType(.caption)
                }
                Spacer()
                if today, let remaining = budget?.remainingKcal {
                    Text("\(number(abs(remaining))) kcal \(remaining >= 0 ? "left" : "over")")
                }
            }
            if today {
                if let amount, let allowance = budget?.allowanceKcal, allowance > 0 {
                    ProgressView(value: min(allowance, amount), total: allowance).tint(accent)
                }
                HStack {
                    if data.nutritionDays.state == .available || data.nutritionDays.state == .empty {
                        Text("\(recorded.mealCount) meals logged")
                    }
                    Spacer()
                    Text("Intake target \(number(budget?.allowanceKcal)) kcal")
                }.jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading)) : AnyLayout(HStackLayout(alignment: .top))
                layout {
                    budgetValue("Resting target", budget?.restingKcal)
                    budgetValue("Active kcal", budget?.activeKcal)
                    budgetValue("Planned deficit", budget?.deficitKcal.map { -$0 })
                }
            } else {
                bars(.init(values: JarvisHealthNutritionDays.values(from: data.nutritionDays.items, nutrient: .kcal), endingOn: window.endDate, count: window.dayCount, target: nil),
                     unit: "kcal", title: "Daily intake", id: "health.chart.nutrition", state: data.nutritionDays.state)
            }
            Divider()
            macro("Protein", recorded.average(.protein), data.nutritionTargets?.targets.proteinGrams ?? goals.proteinGrams, accent)
            macro("Carbs", recorded.average(.carbs), goals.carbsGrams, secondary)
            macro("Fat", recorded.average(.fat), goals.fatGrams, .secondary)
        }.jarvisType(.bodySmall)
    }

    private func budgetValue(_ title: String, _ kcal: Double?) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
            Text(kcal.map { number($0) + " kcal" } ?? "—").font(JarvisFont.font(.subheading))
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func macro(_ title: String, _ value: Double?, _ target: Double, _ tint: Color) -> some View {
        HStack {
            Text(title).frame(width: macroLabelWidth, alignment: .leading)
            if let value, target > 0 { ProgressView(value: min(value, target), total: target).tint(tint) }
            Spacer(minLength: 4)
            Text("\(number(value)) / \(number(target)) g").jarvisType(.caption).monospacedDigit()
        }
    }

    private func bars(_ values: JarvisHealthChartValues, unit: String, title: String, id: String, state: JarvisHealthReadState) -> some View {
        JarvisHealthBarChart(values: values, unit: unit, title: title, identifier: id, language: language, state: state, format: number)
    }

    @MainActor private func openCamera() async {
        captureError = nil
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else { captureError = "Camera unavailable on this device."; return }
        guard await AVCaptureDevice.requestAccess(for: .video) else { captureError = "Allow camera access in Settings to scan a meal."; return }
        showingCamera = true
    }
}

struct JarvisMealCamera: UIViewControllerRepresentable {
    let captured: (Data?) -> Void
    let failed: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let camera = UIImagePickerController()
        camera.sourceType = .camera
        camera.delegate = context.coordinator
        return camera
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: JarvisMealCamera
        init(parent: JarvisMealCamera) { self.parent = parent }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.captured(nil) }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            guard let image = info[.originalImage] as? UIImage, let bytes = image.jpegData(compressionQuality: 0.78) else {
                parent.failed(); return
            }
            parent.captured(bytes)
        }
    }
}

/// Four fixed lanes keep brief awakenings visible even when the night spans many hours.
private struct JarvisNightChart: View {
    let timeline: JarvisSleepTimeline
    private let stages = ["Awake", "REM", "Core", "Deep"]

    var body: some View {
        if let first = timeline.segments.first, let last = timeline.segments.last {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(stages, id: \.self) {
                        Text($0).jarvisType(.micro).frame(height: JarvisHealthChartLayout.sleepStageRowHeight)
                    }
                }.foregroundStyle(JarvisTextTone.secondary.style)
                VStack(spacing: 4) {
                    Canvas { context, size in
                        for index in stages.indices {
                            let y = CGFloat(index) * 20 + 10
                            var guide = Path()
                            guide.move(to: CGPoint(x: 0, y: y))
                            guide.addLine(to: CGPoint(x: size.width, y: y))
                            context.stroke(guide, with: .color(.secondary.opacity(0.25)), lineWidth: 0.6)
                        }
                        let scale = size.width / CGFloat(last.end.timeIntervalSince(first.start))
                        let secondary = JarvisPalette.shared.secondaryColor
                        let colors = [JarvisPalette.shared.primaryColor, secondary, secondary.opacity(0.78), Color.indigo]
                        var previous: (end: Date, y: CGFloat)?
                        for segment in timeline.segments {
                            guard let lane = stages.firstIndex(where: { $0.lowercased() == segment.stage }) else { continue }
                            let x = CGFloat(segment.start.timeIntervalSince(first.start)) * scale
                            let width = CGFloat(segment.end.timeIntervalSince(segment.start)) * scale
                            let y = CGFloat(lane) * 20 + 10
                            if let previous, previous.end == segment.start {
                                var connector = Path()
                                connector.move(to: .init(x: x, y: previous.y))
                                connector.addLine(to: .init(x: x, y: y))
                                context.stroke(connector, with: .color(secondary.opacity(0.55)), lineWidth: 1)
                            }
                            let rect = CGRect(x: x, y: y - 5, width: max(1, width), height: 10)
                            context.fill(Path(roundedRect: rect, cornerRadius: min(2, width / 2)), with: .color(colors[lane]))
                            previous = (segment.end, y)
                        }
                    }.frame(height: JarvisHealthChartLayout.sleepStagesHeight)
                    HStack {
                        Text(first.start, style: .time)
                        Spacer()
                        Text(last.end, style: .time)
                    }.jarvisType(.micro).foregroundStyle(JarvisTextTone.secondary.style)
                }
            }.accessibilityElement(children: .combine)
            .accessibilityLabel("Sleep stages from \(first.start.formatted(date: .omitted, time: .shortened)) to \(last.end.formatted(date: .omitted, time: .shortened))")
        }
    }
}
