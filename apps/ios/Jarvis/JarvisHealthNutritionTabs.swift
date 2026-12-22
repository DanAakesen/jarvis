import AVFoundation
import JarvisCore
import PhotosUI
import SwiftUI
import UIKit

// MARK: - Steps

/// Steps over the period from the menu: a bar a day up to 4 weeks, a bar a week beyond (that week's average a day),
/// against the daily target the server holds. Today, or the week holding it, is drawn faint: it is still running.
struct JarvisHealthStepsTab: View {
    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var read: JarvisHealthRead { snapshot.data.steps }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            period
            JarvisPanel(title: "When you walk") {
                JarvisHealthUnavailable(
                    title: "Hours of the day are not available yet",
                    message: "Apple Health syncs daily step totals, so there is no weekday-by-hour view to draw."
                )
            }
        }
    }

    private var period: some View {
        let palette = design.palette
        let target = derived.dailyStepTarget
        let figures = derived.steps(span)
        return JarvisPanel(title: "Steps", subtitle: span.periodTitle) {
            if let figures, figures.recordedDays > 0 {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    if let average = figures.average {
                        Text(format.number(average)).jarvisType(.numLG).foregroundStyle(palette.ink)
                        Text("a day on average").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    } else {
                        Text("No finished day recorded yet").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                }
                JarvisStackedBarChart(
                    buckets: figures.bars.map { bar in
                        JarvisStackedBarBucket(
                            id: bar.id, label: bar.label,
                            segments: bar.value.map { [JarvisStackedBarSegment(id: "steps", value: $0, color: palette.data1)] } ?? [],
                            isInProgress: bar.isInProgress
                        )
                    },
                    height: JarvisHealthLayout.weekBarHeight,
                    goal: target, goalLabel: target.map { format.thousands($0) }
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(summary(figures))
                JarvisLegend(items: [
                    JarvisLegendItem(id: "steps", title: span.grain == .day ? "Steps a day" : "Average a day, by week",
                                     value: nil, color: palette.data1),
                    JarvisLegendItem(id: "running", title: span.grain == .day ? "Today so far" : "This week so far",
                                     value: nil, color: palette.data1.opacity(JarvisChartMetrics.inProgressOpacity)),
                ] + (target.map { [JarvisLegendItem(id: "target", title: "Target \(format.number($0)) a day", value: nil,
                                                    color: palette.inkMuted, mark: .dashedLine)] } ?? []))
                JarvisHealthFacts(facts: facts(figures, target: target))
                if target == nil {
                    JarvisHealthNote(text: "No daily step target is set on the server.")
                }
            } else {
                JarvisHealthReadStatus(read: read, emptyText: "No steps recorded in this period.", language: snapshot.language,
                                       retry: actions.retry)
            }
        }
    }

    private func summary(_ figures: JarvisHealthStepsPeriod) -> String {
        var text = "Steps, \(span.periodTitle.lowercased())"
        if let average = figures.average { text += ", \(format.number(average)) a day on average over finished days" }
        if let target = derived.dailyStepTarget, let days = figures.daysAtTarget {
            text += ", \(days) days at the \(format.number(target)) target"
        }
        return text
    }

    private func facts(_ figures: JarvisHealthStepsPeriod, target: Double?) -> [JarvisHealthFact] {
        var facts = [
            JarvisHealthFact(label: "Total", value: format.number(figures.total)),
            JarvisHealthFact(label: "Days recorded", value: "\(figures.recordedDays)", unit: "of \(figures.countableDays)"),
        ]
        if let days = figures.daysAtTarget {
            facts.append(JarvisHealthFact(label: "Days at target", value: "\(days)"))
        }
        if let weeks = figures.weeksAtTarget {
            facts.append(JarvisHealthFact(label: "Weeks at target", value: "\(weeks.reached)", unit: "of \(weeks.of) finished"))
        }
        return facts
    }
}

// MARK: - Sleep

struct JarvisHealthSleepTab: View {
    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var read: JarvisHealthRead { snapshot.data.sleep }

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
            } else if let latest = derived.latestNight, let total = latest.total {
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

    /// Every night of the period: one column a night up to 4 weeks, each week's average night beyond, stages stacked
    /// deep at the bottom. No sleep target is served, so there is no target line and no "on target" count.
    private var everyNight: some View {
        let palette = design.palette
        let figures = derived.sleep(span)
        return JarvisPanel(title: span.grain == .day ? "Every night" : "Average night, by week", subtitle: span.periodTitle) {
            if let figures, figures.recordedNights > 0 {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    if let average = figures.average {
                        Text(format.hours(average)).jarvisType(.numLG).foregroundStyle(palette.ink)
                        Text("a night on average").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                    Spacer(minLength: 0)
                    Text("\(figures.recordedNights) of \(figures.countableDays) nights recorded")
                        .jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisStackedBarChart(
                    buckets: figures.columns.map { column in
                        JarvisStackedBarBucket(
                            id: column.id, label: column.label,
                            segments: column.hasNight ? [
                                JarvisStackedBarSegment(id: "deep", value: column.deep, color: JarvisSleepStage.deep.color(palette)),
                                JarvisStackedBarSegment(id: "core", value: column.core, color: JarvisSleepStage.core.color(palette)),
                                JarvisStackedBarSegment(id: "rem", value: column.rem, color: JarvisSleepStage.rem.color(palette)),
                                JarvisStackedBarSegment(id: "awake", value: column.awake, color: JarvisSleepStage.awake.color(palette)),
                            ] : [],
                            isInProgress: column.isInProgress
                        )
                    },
                    height: JarvisHealthLayout.nightsHeight
                )
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Sleep, \(span.periodTitle.lowercased()): \(figures.recordedNights) nights recorded"
                    + (figures.average.map { ", \(format.hours($0)) a night on average" } ?? ""))
                JarvisLegend(items: JarvisSleepStage.allCases.reversed().map { stage in
                    JarvisLegendItem(id: stage.rawValue, title: stage.title, value: nil, color: stage.color(palette))
                } + (span.grain == .week
                    ? [JarvisLegendItem(id: "running", title: "This week so far", value: nil,
                                        color: JarvisSleepStage.core.color(palette).opacity(JarvisChartMetrics.inProgressOpacity))]
                    : []))
            } else {
                JarvisHealthReadStatus(read: read, emptyText: "No nights recorded in this period.", language: snapshot.language,
                                       retry: actions.retry)
            }
        }
    }
}

// MARK: - Nutrition

struct JarvisHealthNutritionTab: View {
    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var showingCamera = false
    @State private var captured: Data?
    @State private var captureError: String?
    @State private var choosingPhotoSource = false
    @State private var pickingPhoto = false
    @State private var pickedPhoto: PhotosPickerItem?

    private var mealsKcal: Double { snapshot.meals.compactMap(\.kcal).reduce(0, +) }
    private var mealsProtein: Double { snapshot.meals.compactMap(\.protein).reduce(0, +) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            today
            meals
            loggedDays
        }
        .fullScreenCover(isPresented: $showingCamera, onDismiss: {
            if let captured { startScan(captured); self.captured = nil }
        }) {
            JarvisHealthMealCamera { photo in
                captured = photo
                showingCamera = false
            } failed: {
                captureError = "The photo could not be used. Try taking it again."
                showingCamera = false
            }
            .ignoresSafeArea()
        }
        .photosPicker(isPresented: $pickingPhoto, selection: $pickedPhoto, matching: .images)
        // Scan meal from Home (#2523) opens the camera at once, ready to take the photo (build 191), once the button
        // would be enabled. The camera opens outside this task: handling the request changes its id and cancels it.
        // No camera or no access leaves the reason under the button, whose choice still offers a photo from the library.
        .task(id: snapshot.scanRequested && canScan && snapshot.mealScan?.isLocked != true) {
            guard snapshot.scanRequested, canScan, snapshot.mealScan?.isLocked != true else { return }
            actions.scanRequestHandled()
            Task { @MainActor in await openCamera() }
        }
        .onChange(of: pickedPhoto) { _, item in
            guard let item else { return }
            pickedPhoto = nil
            Task {
                if let data = try? await item.loadTransferable(type: Data.self) {
                    startScan(data)
                } else {
                    captureError = "The photo could not be read. Choose another one."
                }
            }
        }
    }

    private var canScan: Bool { snapshot.mealScan != nil && snapshot.client != nil }

    private func startScan(_ photo: Data) {
        guard let scan = snapshot.mealScan, let client = snapshot.client else { return }
        captureError = nil
        scan.start(photo, client: client)
    }

    /// What is left of today's allowance before a new meal; nil until today's energy is known.
    private var kcalLeft: Double? {
        let budget = snapshot.data.todayBudget?.kcal
        guard budget != nil || mealsKnown else { return nil }
        let eaten = budget?.eatenKcal ?? mealsKcal
        let allowance = budget?.allowanceKcal ?? snapshot.goals.kcal
        return allowance - eaten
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
                    isDisabled: !canScan || snapshot.mealScan?.isLocked == true, isFullWidth: true,
                    hint: canScan ? "Take or choose a photo; Jarvis estimates the meal for you to check"
                        : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                    role: .standard
                ) { choosingPhotoSource = true }
                // On the button, so the choice opens by it and within reach. On the whole tab it opened at the top
                // of the screen, pointing at the middle of the tab (build 188).
                .confirmationDialog("Scan meal", isPresented: $choosingPhotoSource, titleVisibility: .hidden) {
                    Button("Take a photo") { Task { await openCamera() } }
                    Button("Choose a photo") { pickingPhoto = true }
                    Button("Cancel", role: .cancel) {}
                }
            }
            if let scan = snapshot.mealScan, let client = snapshot.client, scan.isOpen {
                JarvisMealScanSection(
                    scan: scan, client: client, format: format, kcalLeft: kcalLeft,
                    onAskJarvis: actions.photo, onLogByHand: actions.logMeal, onSaved: actions.mealSaved
                )
                JarvisDivider()
            } else if let notice = snapshot.mealScan?.notice {
                Text(notice).jarvisType(.bodySmall).foregroundStyle(palette.critical)
            }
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

    /// The period's logged days, and what a logged day held on average. Days without a meal are not counted, and
    /// today joins the averages once it is over.
    private var loggedDays: some View {
        let palette = design.palette
        let figures = derived.nutrition(span)
        return JarvisPanel(title: "Logged days", subtitle: span.periodTitle) {
            if snapshot.data.nutritionDays.items.isEmpty || figures == nil {
                JarvisHealthReadStatus(
                    read: snapshot.data.nutritionDays, emptyText: "No meals logged yet.",
                    language: snapshot.language, retry: actions.retry
                )
            } else if let figures {
                JarvisLoggedSquares(rows: figures.rows, logged: derived.loggedDays, today: snapshot.today,
                                    summary: "\(figures.loggedCount) of \(figures.countableDays) days with a logged meal, \(span.periodTitle.lowercased())")
                JarvisLegend(items: [
                    JarvisLegendItem(id: "logged", title: "Logged", value: nil, color: palette.accent),
                    JarvisLegendItem(id: "none", title: "Not logged", value: nil, color: palette.track),
                    JarvisLegendItem(id: "today", title: "Today", value: nil, color: palette.ink, mark: .dashedOutline),
                ])
                if figures.currentStretch > 0 {
                    Text("Logging, day \(figures.currentStretch)").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisHealthFacts(facts: loggedFacts(figures))
            }
        }
    }

    private func loggedFacts(_ figures: JarvisHealthNutritionPeriod) -> [JarvisHealthFact] {
        var facts = [JarvisHealthFact(label: "Logged", value: "\(figures.loggedCount)", unit: "of \(figures.countableDays) days")]
        if let kcal = figures.kcalPerLoggedDay {
            facts.append(JarvisHealthFact(label: "Per logged day", value: format.number(kcal), unit: "kcal"))
        }
        if let protein = figures.proteinPerLoggedDay {
            facts.append(JarvisHealthFact(label: "Protein per logged day", value: format.number(protein), unit: "g"))
        }
        facts.append(JarvisHealthFact(label: "Longest stretch", value: "\(figures.longestStretch)", unit: "days"))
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
