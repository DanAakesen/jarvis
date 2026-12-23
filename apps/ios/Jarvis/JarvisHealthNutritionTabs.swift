import AVFoundation
import JarvisCore
import PhotosUI
import SwiftUI
import UIKit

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
    @State private var metric = Metric.kcal
    @State private var selectedBar: String?

    private enum Metric: CaseIterable {
        case kcal, protein

        var title: String { self == .kcal ? "Calories eaten" : "Protein" }
        var unit: String { self == .kcal ? "kcal" : "g" }
        var id: String { self == .kcal ? "kcal" : "protein" }
    }

    private var mealsKcal: Double { snapshot.meals.compactMap(\.kcal).reduce(0, +) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            report
            meals
        }
        .onChange(of: span) { _, _ in selectedBar = nil }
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

    private func values(_ metric: Metric) -> [String: Double] { metric == .kcal ? derived.kcal : derived.protein }

    /// One bar: a day, or a week's average over its logged days.
    private struct Bar: Identifiable {
        let id: String
        let label: String
        let days: [String]
        let isInProgress: Bool
    }

    private var bars: [Bar] {
        guard let window = derived.window(span) else { return [] }
        if span.grain == .day {
            return window.days.map {
                Bar(id: $0, label: format.weekday($0), days: [$0], isInProgress: $0 == snapshot.today)
            }
        }
        return window.buckets(.week).map { bucket in
            Bar(id: bucket.start, label: format.day(bucket.start),
                days: window.days.filter { $0 >= bucket.start && $0 <= bucket.end },
                isInProgress: bucket.end >= snapshot.today)
        }
    }

    private func average(_ metric: Metric, days: [String]) -> Double? {
        let logged = days.filter(derived.loggedDays.contains).compactMap { values(metric)[$0] }
        return logged.isEmpty ? nil : logged.reduce(0, +) / Double(logged.count)
    }

    /// The period's logged days. A day without a meal is not logged, never zero.
    private var report: some View {
        let palette = design.palette
        let figures = derived.nutrition(span)
        return JarvisPanel(title: "Nutrition", accessory: {
            Text(span.periodTitle).jarvisType(.caption).foregroundStyle(palette.inkMuted)
        }) {
            if snapshot.data.nutritionDays.items.isEmpty || figures == nil {
                JarvisHealthReadStatus(
                    read: snapshot.data.nutritionDays, emptyText: "No meals logged yet.",
                    language: snapshot.language, retry: actions.retry
                )
            } else if let figures {
                reportContent(figures)
            }
        }
        .accessibilityIdentifier("health.nutrition.report")
    }

    @ViewBuilder private func reportContent(_ figures: JarvisHealthNutritionPeriod) -> some View {
        let palette = design.palette
        let logged = figures.window.days.filter(derived.loggedDays.contains)
        let totalKcal = logged.compactMap { derived.kcal[$0] }
        let loggedText = "\(figures.loggedCount) of \(figures.countableDays) days logged"
        HStack(alignment: .top, spacing: theme.spacing.medium) {
            ForEach(Metric.allCases, id: \.self) { option in
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    JarvisChip(title: option.title, isOn: metric == option, isLarge: false,
                               identifier: "health.nutrition.metric.\(option.id)") {
                        metric = option
                        selectedBar = nil
                    }
                    JarvisHealthReadout(fact: JarvisHealthFact(
                        label: option == .kcal ? "Total" : "Average a logged day",
                        value: (option == .kcal
                                ? (totalKcal.isEmpty ? nil : totalKcal.reduce(0, +))
                                : average(.protein, days: logged)).map { format.number($0) } ?? "—",
                        unit: option.unit
                    ))
                    Text(loggedText).jarvisType(.caption).foregroundStyle(palette.inkFaint)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        let bars = bars
        JarvisStackedBarChart(
            buckets: bars.map { bar in
                JarvisStackedBarBucket(
                    id: bar.id, label: bar.label,
                    segments: average(metric, days: bar.days).map {
                        [JarvisStackedBarSegment(id: metric.id, value: $0,
                                                 color: metric == .kcal ? palette.data1 : palette.data2)]
                    } ?? [],
                    isInProgress: bar.isInProgress
                )
            },
            height: JarvisHealthLayout.weekBarHeight, selectedID: selectedBar, onSelect: { selectedBar = $0 }
        )
        if let selected = bars.first(where: { $0.id == selectedBar }) {
            JarvisKeyValueRow(label: selected.days.count == 1 ? format.day(selected.id) : "Week of \(format.day(selected.id))",
                              value: barText(selected))
        }
        JarvisKeyValueRow(label: "Budget on logged days", value: budgetText(figures.window), showsTopDivider: true)
        JarvisHealthNote(text: "Days without a meal are excluded. Workout calories are part of active calories.")
    }

    private func barText(_ bar: Bar) -> String {
        let parts = Metric.allCases.compactMap { metric in
            average(metric, days: bar.days).map { "\(format.number($0)) \(metric.unit)\(metric == .protein ? " protein" : "")" }
        }
        if parts.isEmpty { return "Not logged" }
        return (bar.days.count == 1 ? "" : "Average ") + parts.joined(separator: " · ")
    }

    /// The server serves budgets for the last 30 days, so a longer period shows no figure.
    private func budgetText(_ window: JarvisHealthWindow) -> String {
        guard span.grain == .day,
              let budget = snapshot.data.monthProgress?.loggedBudget(from: window.start, to: snapshot.today) else { return "—" }
        return "\(format.number(budget.budgetKcal)) kcal across \(budget.days) \(budget.days == 1 ? "day" : "days")"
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
