import AVFoundation
import JarvisCore
import SwiftUI
import UIKit

// MARK: - Steps

struct JarvisHealthStepsTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var read: JarvisHealthRead { snapshot.data.steps }
    private var values: [String: Double] { JarvisHealthSeries.stepValues(read.items) }
    private var dailyTarget: Double? {
        guard let target = snapshot.data.trainingTargets?.targets.dailySteps, target > 0 else { return nil }
        return target
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            thisWeek
            if let target = dailyTarget { earlierWeeks(target: target) }
            JarvisPanel(title: "When you walk") {
                JarvisHealthUnavailable(
                    title: "Hours of the day are not available yet",
                    message: "Apple Health syncs daily step totals, so there is no weekday-by-hour view to draw."
                )
            }
        }
    }

    private var thisWeek: some View {
        let palette = design.palette
        return JarvisPanel(title: "This week") {
            if values.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No steps recorded yet.", language: snapshot.language, retry: actions.retry)
            } else if let target = dailyTarget,
                      let catchUp = JarvisWeekCatchUp(values: values, today: snapshot.today, weeklyTarget: target * 7) {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(format.number(catchUp.total)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text("of \(format.number(catchUp.weeklyTarget))").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                if catchUp.isReached {
                    JarvisStatusMark(kind: .positive, title: "Weekly target reached")
                } else if catchUp.neededPerDay > 0 {
                    Text("\(format.number(catchUp.neededPerDay)) a day needed")
                        .jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisWeekCatchUpChart(catchUp: catchUp, format: format)
                JarvisLegend(items: catchUp.isReached
                    ? [JarvisLegendItem(id: "walked", title: "Walked", value: nil, color: palette.data1)]
                    : [
                        JarvisLegendItem(id: "walked", title: "Walked", value: nil, color: palette.data1),
                        JarvisLegendItem(id: "needed", title: "Needed", value: nil, color: palette.inkFaint),
                        JarvisLegendItem(id: "target", title: "Target \(format.number(target))", value: nil, color: palette.ink),
                    ])
            } else {
                JarvisHealthNote(text: "No daily step target is set, so there is nothing to catch up on. Set one in Settings.")
                JarvisBarChart(points: weekPoints, height: JarvisHealthLayout.weekBarHeight)
            }
        }
    }

    private var weekPoints: [JarvisChartPoint] {
        guard let start = JarvisHealthDays.weekStart(of: snapshot.today) else { return [] }
        return (0..<7).map { offset in
            let day = JarvisHealthDays.adding(offset, to: start) ?? ""
            return JarvisChartPoint(id: offset, label: format.weekday(day), value: day > snapshot.today ? nil : values[day])
        }
    }

    private func earlierWeeks(target: Double) -> some View {
        let palette = design.palette
        let weeks = JarvisWeekTotal.earlierWeeks(values: values, today: snapshot.today, count: 10, weeklyTarget: target * 7)
        let reached = weeks.filter(\.reached).count
        let scale = max(weeks.flatMap { $0.days.compactMap { $0 } }.max() ?? 0, target, 1)
        return JarvisPanel(title: "Earlier weeks, against \(format.number(target * 7))") {
            if weeks.isEmpty {
                JarvisHealthNote(text: "No finished week has steps recorded yet.")
            } else {
                Text("\(reached) of \(weeks.count) reached").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                VStack(spacing: 0) {
                    ForEach(weeks) { week in
                        JarvisHealthTableRow {
                            Text("Week of \(format.day(week.weekStart))")
                                .jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                                .frame(minWidth: JarvisHealthLayout.rowLabelWidth, alignment: .leading)
                            Spacer(minLength: 0)
                            JarvisWeekMiniBars(days: week.days, scale: scale, isReached: week.reached)
                            Text(format.number(week.total)).jarvisType(.numSM).foregroundStyle(palette.ink)
                                .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                            Text(format.signed(week.difference))
                                .jarvisType(.numSM)
                                .foregroundStyle(week.reached ? palette.positive : palette.inkMuted)
                                .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        }
                        .accessibilityElement(children: .combine)
                        JarvisDivider()
                    }
                }
            }
        }
    }
}

// MARK: - Sleep

struct JarvisHealthSleepTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var read: JarvisHealthRead { snapshot.data.sleep }
    private var nights: [String: JarvisHealthSleepNight] { JarvisHealthSleepNight.nights(from: read.items) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            lastNight
            everyNight
        }
    }

    private func stageHours(_ stage: String) -> Double {
        snapshot.night.segments.filter { $0.stage == stage }
            .reduce(0) { $0 + $1.end.timeIntervalSince($1.start) } / 3600
    }

    private var lastNight: some View {
        let palette = design.palette
        let segments = snapshot.night.segments
        let latest = nights.values.max { $0.date < $1.date }
        return JarvisPanel(title: "Last night") {
            if let first = segments.first, let last = segments.last {
                JarvisHealthFacts(facts: [
                    JarvisHealthFact(label: "Asleep", value: format.hours(snapshot.night.asleepHours)),
                    JarvisHealthFact(label: "In bed", value: format.hours(last.end.timeIntervalSince(first.start) / 3600)),
                    JarvisHealthFact(label: "To bed", value: format.clock(first.start)),
                    JarvisHealthFact(label: "Woke", value: format.clock(last.end)),
                ])
                JarvisHypnogram(timeline: snapshot.night, format: format)
                JarvisLegend(items: [
                    JarvisLegendItem(id: "awake", title: "Awake", value: format.hours(stageHours("awake")), color: palette.data4),
                    JarvisLegendItem(id: "rem", title: "REM", value: format.hours(stageHours("rem")), color: palette.data3),
                    JarvisLegendItem(id: "core", title: "Core", value: format.hours(stageHours("core")), color: palette.data2),
                    JarvisLegendItem(id: "deep", title: "Deep", value: format.hours(stageHours("deep")), color: palette.data1),
                ])
            } else if let latest, let total = latest.total {
                JarvisHealthFacts(facts: [
                    JarvisHealthFact(label: "Asleep", value: format.hours(total)),
                    JarvisHealthFact(label: "Night of", value: format.day(latest.date)),
                ])
                JarvisHealthNote(text: "The night's stages come from Apple Health on this iPhone and are not available right now.")
            } else {
                JarvisHealthReadStatus(read: read, emptyText: "No sleep recorded yet.", language: snapshot.language, retry: actions.retry)
            }
            JarvisHealthUnavailable(
                title: "Heart rate, variability, breathing and blood oxygen are not available yet",
                message: "They are not part of the Apple Health sync, so none is shown."
            )
        }
    }

    private var everyNight: some View {
        let palette = design.palette
        let target = snapshot.goals.sleepHours
        let days = (0..<30).compactMap { JarvisHealthDays.adding(-29 + $0, to: snapshot.today) }
        let columns = days.map { day -> JarvisStackedNightsChart.Night in
            let night = nights[day]
            return .init(day: day, deep: night?.deep ?? 0, core: night?.light ?? 0, rem: night?.rem ?? 0, awake: night?.awake ?? 0)
        }
        let totals = days.compactMap { nights[$0]?.total }
        let average = totals.isEmpty ? nil : totals.reduce(0, +) / Double(totals.count)
        let onTarget = totals.filter { $0 >= target }.count
        return JarvisPanel(title: "Every night") {
            if totals.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No nights recorded in the last 30 days.", language: snapshot.language, retry: actions.retry)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    if let average {
                        Text("average \(format.hours(average))").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                    Text("\(onTarget) of \(totals.count) on target").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisStackedNightsChart(nights: columns, target: target)
                JarvisLegend(items: [
                    JarvisLegendItem(id: "deep", title: "Deep", value: nil, color: palette.data1),
                    JarvisLegendItem(id: "core", title: "Core", value: nil, color: palette.data2),
                    JarvisLegendItem(id: "rem", title: "REM", value: nil, color: palette.data3),
                    JarvisLegendItem(id: "awake", title: "Awake", value: nil, color: palette.data4),
                    JarvisLegendItem(id: "target", title: "Target \(format.hours(target))", value: nil, color: palette.ink),
                ])
            }
        }
    }
}

// MARK: - Nutrition

struct JarvisHealthNutritionTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var showingCamera = false
    @State private var captured: Data?
    @State private var captureError: String?

    private var mealsKcal: Double { snapshot.meals.compactMap(\.kcal).reduce(0, +) }
    private var mealsProtein: Double { snapshot.meals.compactMap(\.protein).reduce(0, +) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            today
            meals
            loggedDays
        }
        .fullScreenCover(isPresented: $showingCamera, onDismiss: {
            if let captured { actions.photo?(captured); self.captured = nil }
        }) {
            JarvisHealthMealCamera { photo in
                captured = photo
                showingCamera = false
            } failed: {
                captureError = "The photo could not be attached. Try taking it again."
                showingCamera = false
            }
            .ignoresSafeArea()
        }
    }

    private var mealsKnown: Bool {
        (!snapshot.mealsLoading && !snapshot.mealsFailed) || !snapshot.meals.isEmpty
    }

    @ViewBuilder private var mealsStatus: some View {
        if snapshot.mealsFailed {
            JarvisFailureNotice(
                title: JarvisHealthFailure.failed.title(language: snapshot.language),
                actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry), action: actions.retry
            )
        } else {
            JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
        }
    }

    private var today: some View {
        let palette = design.palette
        let budget = snapshot.data.todayBudget?.kcal
        let energyKnown = budget != nil || mealsKnown
        let eaten = budget?.eatenKcal ?? mealsKcal
        let allowance = budget?.allowanceKcal ?? snapshot.goals.kcal
        let proteinGoal = snapshot.data.nutritionTargets?.targets.proteinGrams ?? snapshot.goals.proteinGrams
        return JarvisPanel(title: "Today") {
            if energyKnown {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(format.number(eaten)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text("of \(format.number(allowance)) kcal").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    if mealsKnown {
                        Text("\(snapshot.meals.count) meals").jarvisType(.bodySmall).foregroundStyle(palette.inkFaint)
                    }
                }
                JarvisBulletMeter(
                    name: "Energy", value: eaten, goal: allowance, maximum: nil,
                    valueText: "\(format.number(eaten)) kcal",
                    goalText: allowance >= eaten ? "\(format.number(allowance - eaten)) kcal left" : "\(format.number(eaten - allowance)) kcal over"
                )
            }
            if mealsKnown {
                JarvisBulletMeter(
                    name: "Protein", value: mealsProtein, goal: proteinGoal, maximum: nil,
                    valueText: "\(format.number(mealsProtein)) g",
                    goalText: proteinGoal >= mealsProtein ? "\(format.number(proteinGoal - mealsProtein)) g left" : "goal reached"
                )
            } else {
                mealsStatus
            }
            if snapshot.data.todayBudget == nil && snapshot.data.budgetFailure != nil {
                JarvisHealthNote(text: "Today's calorie allowance could not be loaded, so the goal set on this iPhone is used.")
            }
        }
    }

    private var meals: some View {
        let palette = design.palette
        return JarvisPanel(title: mealsKnown ? "Meals today (\(snapshot.meals.count))" : "Meals today") {
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(
                    title: "Log meal", systemImage: "plus", identifier: "health.nutrition.add",
                    isDisabled: !snapshot.canLogMeal, isFullWidth: true,
                    hint: snapshot.canLogMeal ? "" : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                    role: .primary, action: actions.logMeal
                )
                JarvisLabelledButton(
                    title: "Scan meal", systemImage: "camera", identifier: "health.nutrition.scan",
                    isDisabled: actions.photo == nil, isFullWidth: true,
                    hint: "Sends the photo to Jarvis in Chat", role: .standard
                ) { Task { await openCamera() } }
            }
            JarvisHealthNote(text: "A scan sends the photo to Jarvis in Chat. A calorie estimate on this screen is not available yet.")
            if let receipt = snapshot.mealReceipt {
                Text("\(format.number(receipt)) kcal logged").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    .accessibilityIdentifier("health.nutrition.saved")
            }
            if let captureError {
                Text(captureError).jarvisType(.bodySmall).foregroundStyle(palette.critical)
            }
            if snapshot.mealsLoading && snapshot.meals.isEmpty {
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
            } else if snapshot.mealsFailed && snapshot.meals.isEmpty {
                JarvisFailureNotice(
                    title: JarvisHealthFailure.failed.title(language: snapshot.language),
                    actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry), action: actions.retry
                )
            } else if snapshot.meals.isEmpty {
                JarvisHealthNote(text: "No meals logged today.")
            } else {
                VStack(spacing: 0) {
                    ForEach(snapshot.meals) { meal in
                        mealRow(meal)
                        JarvisDivider()
                    }
                }
            }
        }
    }

    private func mealRow(_ meal: JarvisMealLogPage.Meal) -> some View {
        let palette = design.palette
        let time = JarvisHealthSeries.instant(meal.occurredAt).map { format.clock($0) } ?? meal.occurredAt
        var detail = [time]
        if let kind = meal.mealType, !kind.isEmpty { detail.append(kind.capitalized) }
        if meal.confidence == "estimate" || meal.confidence == "approximate" { detail.append("Estimated") }
        var macros: [String] = []
        if let value = meal.protein { macros.append("P \(format.number(value)) g") }
        if let value = meal.carbs { macros.append("C \(format.number(value)) g") }
        if let value = meal.fat { macros.append("F \(format.number(value)) g") }
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                Text(meal.name).jarvisType(.body).foregroundStyle(palette.ink)
                Spacer(minLength: 0)
                if let kcal = meal.kcal {
                    Text("\(format.number(kcal)) kcal").jarvisType(.numSM).foregroundStyle(palette.ink)
                }
            }
            Text(detail.joined(separator: " · ")).jarvisType(.caption).foregroundStyle(palette.inkMuted)
            if !macros.isEmpty {
                Text(macros.joined(separator: " · ")).jarvisType(.caption).foregroundStyle(palette.inkFaint)
            }
        }
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var loggedDays: some View {
        let palette = design.palette
        let weeks = 26
        let windowDays = weeks * 7
        let logged = JarvisHealthSeries.loggedDays(snapshot.data.nutritionDays.items)
        let stats = JarvisLoggedDays(logged: logged, today: snapshot.today, windowDays: windowDays)
        return JarvisPanel(title: "Logged days") {
            if snapshot.data.nutritionDays.items.isEmpty {
                JarvisHealthReadStatus(
                    read: snapshot.data.nutritionDays, emptyText: "No meals logged yet.",
                    language: snapshot.language, retry: actions.retry
                )
            } else {
                JarvisLoggedSquares(logged: logged, today: snapshot.today, weeks: weeks)
                JarvisLegend(items: [
                    JarvisLegendItem(id: "logged", title: "Logged", value: nil, color: palette.accent),
                    JarvisLegendItem(id: "none", title: "Not logged", value: nil, color: palette.track),
                    JarvisLegendItem(id: "today", title: "Today", value: nil, color: palette.ink),
                ])
                if stats.currentStretch > 0 {
                    Text("Logging, day \(stats.currentStretch)").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisHealthFacts(facts: [
                    JarvisHealthFact(label: "Logged", value: "\(stats.loggedCount)", unit: "of \(stats.windowDays) days"),
                    JarvisHealthFact(label: "Longest stretch", value: "\(stats.longestStretch)", unit: "days"),
                    JarvisHealthFact(label: "Before this", value: "\(stats.previousStretch)", unit: "days"),
                ])
            }
        }
    }

    @MainActor private func openCamera() async {
        captureError = nil
        guard UIImagePickerController.isSourceTypeAvailable(.camera) else {
            captureError = "Camera unavailable on this device."
            return
        }
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            captureError = "Allow camera access in Settings to scan a meal."
            return
        }
        showingCamera = true
    }
}

/// The camera for a meal photo. The photo is handed to the caller; nothing is uploaded here.
struct JarvisHealthMealCamera: UIViewControllerRepresentable {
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
        let parent: JarvisHealthMealCamera
        init(parent: JarvisHealthMealCamera) { self.parent = parent }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.captured(nil) }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            guard let image = info[.originalImage] as? UIImage, let bytes = image.jpegData(compressionQuality: 0.78) else {
                parent.failed()
                return
            }
            parent.captured(bytes)
        }
    }
}
