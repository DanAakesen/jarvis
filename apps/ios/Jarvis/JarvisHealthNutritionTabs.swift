import AVFoundation
import JarvisCore
import SwiftUI
import UIKit

// MARK: - Steps

struct JarvisHealthStepsTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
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
            if span == .week { thisWeek } else { period }
            if let target = dailyTarget { earlierWeeks(target: target) }
            JarvisPanel(title: "When you walk") {
                JarvisHealthUnavailable(
                    title: "Hours of the day are not available yet",
                    message: "Apple Health syncs daily step totals, so there is no weekday-by-hour view to draw."
                )
            }
        }
    }

    /// Month, 3 months or year: the average a day per bar (days, weeks or months), against the daily target.
    private var period: some View {
        let palette = design.palette
        let window = snapshot.windowPeriod(span: span)
        let inWindow = values.filter { $0.key >= window.startDate && $0.key <= window.endDate }
        let buckets = snapshot.buckets(span: span)
        let average = inWindow.isEmpty ? nil : inWindow.values.reduce(0, +) / Double(inWindow.count)
        return JarvisPanel(title: "Steps", subtitle: span.title) {
            if inWindow.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No steps recorded in this period.", language: snapshot.language,
                                       retry: actions.retry)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(format.number(average ?? 0)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text("a day on average").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisStackedBarChart(
                    buckets: buckets.map { bucket in
                        JarvisStackedBarBucket(
                            id: bucket.id, label: format.bucket(bucket, grain: span.grain),
                            segments: JarvisHealthBuckets.average(values, in: bucket).map {
                                [JarvisStackedBarSegment(id: "steps", value: $0, color: palette.data1)]
                            } ?? []
                        )
                    },
                    height: JarvisHealthLayout.weekBarHeight,
                    // The top of the scale, which reaches the target when the target is higher than every bar.
                    topAxisLabel: (buckets.compactMap { JarvisHealthBuckets.average(values, in: $0) } + [dailyTarget ?? 0])
                        .max().flatMap { $0 > 0 ? format.thousands($0) : nil },
                    goal: dailyTarget
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(format.number(average ?? 0)) steps a day on average over \(inWindow.count) recorded days")
                JarvisLegend(items: [JarvisLegendItem(id: "average", title: "Average a day", value: nil, color: palette.data1)]
                    + (dailyTarget.map { [JarvisLegendItem(id: "target", title: "Target \(format.number($0))", value: nil,
                                                           color: palette.inkMuted)] } ?? []))
                JarvisHealthFacts(facts: periodFacts(inWindow, dayCount: window.dayCount))
            }
        }
    }

    private func periodFacts(_ inWindow: [String: Double], dayCount: Int) -> [JarvisHealthFact] {
        var facts = [
            JarvisHealthFact(label: "Total", value: format.number(inWindow.values.reduce(0, +))),
            JarvisHealthFact(label: "Days recorded", value: "\(inWindow.count)", unit: "of \(dayCount)"),
        ]
        if let target = dailyTarget {
            facts.append(JarvisHealthFact(label: "At target", value: "\(inWindow.values.filter { $0 >= target }.count)", unit: "days"))
        }
        return facts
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
                JarvisWeekCatchUpChart(catchUp: catchUp, format: format, dailyTarget: target)
                JarvisLegend(items: catchUp.isReached
                    ? [
                        JarvisLegendItem(id: "walked", title: "Walked", value: nil, color: palette.data1),
                        JarvisLegendItem(id: "target", title: "Target \(format.number(target))", value: nil, color: palette.inkMuted),
                    ]
                    : [
                        JarvisLegendItem(id: "walked", title: "Walked", value: nil, color: palette.data1),
                        JarvisLegendItem(id: "needed", title: "Needed", value: nil, color: palette.inkFaint),
                        JarvisLegendItem(id: "target", title: "Target \(format.number(target))", value: nil, color: palette.inkMuted),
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
        // The finished weeks of the period; the week itself shows the four before it.
        let weeks = JarvisWeekTotal.earlierWeeks(values: values, today: snapshot.today, count: max(4, span.weeks - 1),
                                                 weeklyTarget: target * 7)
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
    let span: JarvisHealthSpan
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
                JarvisLegend(items: JarvisSleepStage.allCases.map { stage in
                    JarvisLegendItem(id: stage.rawValue, title: stage.title, value: format.hours(stageHours(stage.rawValue)),
                                     color: stage.color(palette))
                })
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

    /// Every night of the period: one column a night for a week or a month, the average night per week or month
    /// for 3 months and a year, stages stacked deep at the bottom.
    private var everyNight: some View {
        let palette = design.palette
        let target = snapshot.goals.sleepHours
        let window = snapshot.windowPeriod(span: span)
        let inWindow = nights.filter { $0.key >= window.startDate && $0.key <= window.endDate }
        let totals = inWindow.values.compactMap(\.total)
        let average = totals.isEmpty ? nil : totals.reduce(0, +) / Double(totals.count)
        let onTarget = totals.filter { $0 >= target }.count
        return JarvisPanel(title: span.grain == .day ? "Every night" : "Average night", subtitle: span.title) {
            if totals.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No nights recorded in this period.", language: snapshot.language,
                                       retry: actions.retry)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    if let average {
                        Text("average \(format.hours(average))").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                    Text("\(onTarget) of \(totals.count) on target").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                if span.grain == .day {
                    JarvisStackedNightsChart(nights: dayColumns(window), target: target)
                } else {
                    JarvisStackedBarChart(
                        buckets: snapshot.buckets(span: span).map { averageColumn($0, palette: palette) },
                        height: JarvisHealthLayout.nightsHeight,
                        topAxisLabel: nil, goal: target
                    )
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Average night per \(span.grain == .week ? "week" : "month") over \(span.title.lowercased())"
                        + (average.map { ", \(format.hours($0)) overall" } ?? ""))
                }
                JarvisLegend(items: JarvisSleepStage.allCases.reversed().map { stage in
                    JarvisLegendItem(id: stage.rawValue, title: stage.title, value: nil, color: stage.color(palette))
                } + [JarvisLegendItem(id: "target", title: "Target \(format.hours(target))", value: nil, color: palette.inkMuted)])
            }
        }
    }

    private func dayColumns(_ window: JarvisHealthPeriod) -> [JarvisStackedNightsChart.Night] {
        let count = window.dayCount
        return (0..<count).compactMap { JarvisHealthDays.adding($0, to: window.startDate) }.map { day in
            let night = nights[day]
            return .init(day: day, deep: night?.deep ?? 0, core: night?.light ?? 0, rem: night?.rem ?? 0, awake: night?.awake ?? 0)
        }
    }

    /// The bucket's average recorded night, stage by stage; empty when no night in it is recorded.
    private func averageColumn(_ bucket: JarvisHealthBucket, palette: JarvisDesignPalette) -> JarvisStackedBarBucket {
        let recorded = nights.filter { bucket.contains($0.key) && $0.value.total != nil }.map(\.value)
        let label = format.bucket(bucket, grain: span.grain)
        guard !recorded.isEmpty else { return JarvisStackedBarBucket(id: bucket.id, label: label, segments: []) }
        func mean(_ value: (JarvisHealthSleepNight) -> Double?) -> Double {
            recorded.map { value($0) ?? 0 }.reduce(0, +) / Double(recorded.count)
        }
        let deep = mean(\.deep), core = mean(\.light), rem = mean(\.rem), awake = mean(\.awake)
        // A night without stages still counts by its total, drawn as core.
        let unstaged = max(0, mean(\.total) - deep - core - rem)
        return JarvisStackedBarBucket(id: bucket.id, label: label, segments: [
            JarvisStackedBarSegment(id: "deep", value: deep, color: JarvisSleepStage.deep.color(palette)),
            JarvisStackedBarSegment(id: "core", value: core + unstaged, color: JarvisSleepStage.core.color(palette)),
            JarvisStackedBarSegment(id: "rem", value: rem, color: JarvisSleepStage.rem.color(palette)),
            JarvisStackedBarSegment(id: "awake", value: awake, color: JarvisSleepStage.awake.color(palette)),
        ])
    }
}

// MARK: - Nutrition

struct JarvisHealthNutritionTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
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

    /// The period's logged days, and what a logged day held on average. Days without a meal are not counted.
    private var loggedDays: some View {
        let palette = design.palette
        let windowDays = span.days ?? 365
        let logged = JarvisHealthSeries.loggedDays(snapshot.data.nutritionDays.items)
        let stats = JarvisLoggedDays(logged: logged, today: snapshot.today, windowDays: windowDays)
        return JarvisPanel(title: "Logged days", subtitle: span.title) {
            if snapshot.data.nutritionDays.items.isEmpty {
                JarvisHealthReadStatus(
                    read: snapshot.data.nutritionDays, emptyText: "No meals logged yet.",
                    language: snapshot.language, retry: actions.retry
                )
            } else {
                JarvisLoggedSquares(logged: logged, today: snapshot.today, weeks: span.weeks)
                JarvisLegend(items: [
                    JarvisLegendItem(id: "logged", title: "Logged", value: nil, color: palette.accent),
                    JarvisLegendItem(id: "none", title: "Not logged", value: nil, color: palette.track),
                    JarvisLegendItem(id: "today", title: "Today", value: nil, color: palette.ink),
                ])
                if stats.currentStretch > 0 {
                    Text("Logging, day \(stats.currentStretch)").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisHealthFacts(facts: loggedFacts(stats))
            }
        }
    }

    private func loggedFacts(_ stats: JarvisLoggedDays) -> [JarvisHealthFact] {
        let window = snapshot.windowPeriod(span: span)
        func average(_ nutrient: JarvisHealthNutrient) -> Double? {
            let values = JarvisHealthNutritionDays.values(from: snapshot.data.nutritionDays.items, nutrient: nutrient)
                .filter { $0.key >= window.startDate && $0.key <= window.endDate }.map(\.value)
            return values.isEmpty ? nil : values.reduce(0, +) / Double(values.count)
        }
        var facts = [JarvisHealthFact(label: "Logged", value: "\(stats.loggedCount)", unit: "of \(stats.windowDays) days")]
        if let kcal = average(.kcal) {
            facts.append(JarvisHealthFact(label: "Per logged day", value: format.number(kcal), unit: "kcal"))
        }
        if let protein = average(.protein) {
            facts.append(JarvisHealthFact(label: "Protein a day", value: format.number(protein), unit: "g"))
        }
        facts.append(JarvisHealthFact(label: "Longest stretch", value: "\(stats.longestStretch)", unit: "days"))
        return facts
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
