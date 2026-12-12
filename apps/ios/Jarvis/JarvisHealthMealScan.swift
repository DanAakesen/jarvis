import ImageIO
import JarvisCore
import SwiftUI
import UIKit

/// Scan meal (#2302): one photo becomes an estimate on the server that is not saved; the owner corrects it and saves
/// it as a meal marked Estimated. The photo is held in memory only while the scan is open, and is dropped on save, on
/// Discard and when it is handed to Chat. The save key is fixed when the estimate arrives, so a retried save can never
/// log the meal twice.
@MainActor @Observable final class JarvisMealScan {
    enum Phase: Equatable {
        case idle
        /// The photo is being made small enough to send.
        case preparing
        /// The server is estimating (one at a time, up to about 45 seconds).
        case estimating
        case failed(JarvisMealEstimateFailure)
        /// The server answered that no estimate is possible for this photo.
        case noEstimate
        /// The estimate is shown for correcting and saving.
        case editing
    }

    private(set) var phase: Phase = .idle
    var draft: JarvisMealEstimateDraft?
    /// The save that was sent and not confirmed. While it is set the fields are locked and Save sends it again.
    private(set) var pending: JarvisManualMeal?
    private(set) var saving = false
    private(set) var saveError: String?
    /// A line shown after the scan has closed, such as a conflict with a meal already saved.
    private(set) var notice: String?
    private(set) var takenAt = Date()
    private(set) var photo: Data?
    @ObservationIgnored private var work: Task<Void, Never>?

    var isOpen: Bool { phase != .idle }
    var isLocked: Bool { saving || pending != nil }

    func start(_ captured: Data, client: JarvisHealthClient) {
        guard !saving else { return }
        discard()
        notice = nil
        takenAt = Date()
        phase = .preparing
        work = Task { [weak self] in
            let prepared = await JarvisMealPhoto.prepared(captured)
            guard let self, !Task.isCancelled else { return }
            guard let prepared else {
                self.phase = .failed(.photoRejected)
                return
            }
            self.photo = prepared
            await self.estimate(client)
        }
    }

    /// Asks again for the same photo after a failure.
    func retry(client: JarvisHealthClient) {
        guard photo != nil, phase != .estimating, phase != .preparing else { return }
        work?.cancel()
        work = Task { [weak self] in await self?.estimate(client) }
    }

    private func estimate(_ client: JarvisHealthClient) async {
        guard let photo else { return }
        phase = .estimating
        do {
            let outcome = try await client.estimateMeal(jpeg: photo)
            guard !Task.isCancelled else { return }
            switch outcome {
            case .estimated(let estimate):
                draft = JarvisMealEstimateDraft(estimate: estimate, takenAt: takenAt)
                phase = .editing
            case .couldNotEstimate:
                phase = .noEstimate
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            phase = .failed(JarvisMealEstimateFailure(error))
        }
    }

    /// Closes the scan and forgets the photo. A running estimate is cancelled; nothing is saved.
    func discard() {
        guard !saving else { return }
        work?.cancel()
        work = nil
        phase = .idle
        draft = nil
        pending = nil
        saveError = nil
        photo = nil
    }

    /// The photo for Chat; the scan closes and keeps nothing.
    func handOff() -> Data? {
        let photo = photo
        discard()
        return photo
    }

    func save(client: JarvisHealthClient, onSaved: @escaping (JarvisManualMeal) async -> Void) {
        guard !saving else { return }
        let submission: JarvisManualMeal
        if let pending {
            submission = pending
        } else if let meal = draft?.meal() {
            submission = meal
        } else {
            return
        }
        pending = submission
        saving = true
        saveError = nil
        Task { [weak self] in
            do {
                try await client.saveManualMeal(submission)
                guard let self else { return }
                self.saving = false
                self.discard()
                await onSaved(submission)
            } catch JarvisClientError.httpStatus(400) {
                // Refused, so nothing was saved: the values can be corrected and saved with the same key.
                self?.saving = false
                self?.pending = nil
                self?.saveError = "Check the meal values and the device time, then save again."
            } catch JarvisClientError.httpStatus(409) {
                guard let self else { return }
                self.saving = false
                self.discard()
                self.notice = "This meal was already saved with other values. Check today's meals."
                await onSaved(submission)
            } catch {
                self?.saving = false
                self?.saveError = "The save could not be confirmed. Retry sends this same meal again."
            }
        }
    }
}

/// Makes a photo small enough for the estimate route (a JPEG of at most 1,000,000 bytes), off the main thread.
enum JarvisMealPhoto {
    static func prepared(_ data: Data) async -> Data? {
        await Task.detached(priority: .userInitiated) { encode(data) }.value
    }

    nonisolated private static func encode(_ data: Data) -> Data? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let steps: [(side: Int, quality: CGFloat)] = [(1600, 0.75), (1280, 0.7), (1024, 0.6), (800, 0.5)]
        for step in steps {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: step.side,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
            if let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: step.quality),
               jpeg.count <= JarvisHealthClient.mealPhotoLimit {
                return jpeg
            }
        }
        return nil
    }
}

/// The open scan inside Meals today: waiting, the honest failure states, and the estimate to correct and save.
struct JarvisMealScanSection: View {
    let scan: JarvisMealScan
    let client: JarvisHealthClient
    let format: JarvisHealthFormat
    /// What is left of today's allowance before this meal; nil when the allowance is not known.
    let kcalLeft: Double?
    let onAskJarvis: ((Data) -> Void)?
    let onLogByHand: () -> Void
    let onSaved: (JarvisManualMeal) async -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            switch scan.phase {
            case .idle:
                EmptyView()
            case .preparing, .estimating:
                waiting
            case .failed(let failure):
                failed(failure)
            case .noEstimate:
                noEstimate
            case .editing:
                if scan.draft != nil { editor }
            }
        }
        .padding(.vertical, theme.spacing.small)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heading: some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            Text("Scan meal").jarvisType(.subheading).foregroundStyle(design.palette.ink)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Text(format.clock(scan.takenAt)).jarvisType(.caption).foregroundStyle(design.palette.inkMuted)
        }
    }

    private var waiting: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            heading
            HStack(spacing: theme.spacing.small) {
                JarvisProgressIndicator(controlSize: .small)
                Text(scan.phase == .preparing ? "Preparing the photo" : "Estimating from your photo")
                    .jarvisType(.body).foregroundStyle(design.palette.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("health.nutrition.scanMeal.waiting")
            JarvisHealthNote(text: "This can take up to a minute. Nothing is saved until you check it.")
            HStack {
                Spacer(minLength: 0)
                JarvisLabelledButton(title: "Cancel", identifier: "health.nutrition.scanMeal.cancel", role: .ghost) {
                    scan.discard()
                }
            }
        }
    }

    private func failed(_ failure: JarvisMealEstimateFailure) -> some View {
        let canRetry = scan.photo != nil && failure != .photoRejected && failure != .signIn
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            heading
            JarvisStatusMark(kind: .caution, title: failure.message)
                .accessibilityIdentifier("health.nutrition.scanMeal.failure")
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(title: "Discard", identifier: "health.nutrition.scanMeal.discard", role: .ghost) {
                    scan.discard()
                }
                Spacer(minLength: 0)
                JarvisLabelledButton(title: "Log by hand", identifier: "health.nutrition.scanMeal.manual") {
                    scan.discard()
                    onLogByHand()
                }
                if canRetry {
                    JarvisLabelledButton(title: "Try again", systemImage: "arrow.clockwise",
                                         identifier: "health.nutrition.scanMeal.retry", role: .primary) {
                        scan.retry(client: client)
                    }
                }
            }
        }
    }

    private var noEstimate: some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            heading
            JarvisStatusMark(kind: .neutral, title: "No estimate is possible for this photo.")
                .accessibilityIdentifier("health.nutrition.scanMeal.noEstimate")
            JarvisHealthNote(text: "Jarvis could not tell what the meal is or how much there is. Take a clearer photo, or log it by hand.")
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(title: "Discard", identifier: "health.nutrition.scanMeal.discard", role: .ghost) {
                    scan.discard()
                }
                Spacer(minLength: 0)
                askJarvisButton
                JarvisLabelledButton(title: "Log by hand", identifier: "health.nutrition.scanMeal.manual", role: .primary) {
                    scan.discard()
                    onLogByHand()
                }
            }
        }
    }

    @ViewBuilder private var askJarvisButton: some View {
        if let onAskJarvis, scan.photo != nil {
            JarvisLabelledButton(title: "Ask Jarvis", systemImage: "bubble.left",
                                 identifier: "health.nutrition.scanMeal.ask", isDisabled: scan.isLocked,
                                 hint: "Opens Chat with the photo") {
                if let photo = scan.handOff() { onAskJarvis(photo) }
            }
        }
    }

    // MARK: The estimate

    private func text(_ field: JarvisMealEstimateDraft.Field) -> Binding<String> {
        Binding(get: { scan.draft?.text(field) ?? "" }, set: { scan.draft?.set(field, $0) })
    }

    private func numberField(_ field: JarvisMealEstimateDraft.Field, unit: String, invalid: Set<JarvisMealEstimateDraft.Field>) -> some View {
        JarvisField(label: "\(field.title) (\(unit))", text: text(field),
                    placeholder: field == .energy ? "kcal" : "Optional",
                    error: invalid.contains(field) ? "" : nil,
                    identifier: "health.nutrition.scanMeal.\(field.rawValue)")
            .keyboardType(.decimalPad)
    }

    private var editor: some View {
        let invalid = Set(scan.draft?.invalidFields ?? [])
        let palette = design.palette
        let mealType = scan.draft?.mealType
        let firstNumberProblem = JarvisMealEstimateDraft.Field.allCases.first { $0 != .name && invalid.contains($0) }
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                Text("Scan meal").jarvisType(.subheading).foregroundStyle(palette.ink)
                    .accessibilityAddTraits(.isHeader)
                JarvisInlineTag(title: "Estimated")
                Spacer(minLength: 0)
            }
            JarvisHealthNote(text: "Estimated from your photo at \(format.clock(scan.takenAt)). Check the numbers before you save.")
            Group {
                JarvisField(label: "Name", text: text(.name), placeholder: "What you ate",
                            error: invalid.contains(.name) ? "Enter \(JarvisMealEstimateDraft.Field.name.rule)." : nil,
                            identifier: "health.nutrition.scanMeal.name")
                HStack(alignment: .top, spacing: theme.spacing.small) {
                    numberField(.energy, unit: "kcal", invalid: invalid)
                    numberField(.protein, unit: "g", invalid: invalid)
                }
                HStack(alignment: .top, spacing: theme.spacing.small) {
                    numberField(.carbs, unit: "g", invalid: invalid)
                    numberField(.fat, unit: "g", invalid: invalid)
                    numberField(.fiber, unit: "g", invalid: invalid)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: theme.spacing.xSmall) {
                        ForEach(JarvisMealEstimateDraft.mealTypes, id: \.self) { kind in
                            JarvisChip(title: kind.capitalized, isOn: mealType == kind,
                                       identifier: "health.nutrition.scanMeal.kind.\(kind)") {
                                scan.draft?.mealType = mealType == kind ? nil : kind
                            }
                        }
                    }
                }
                .accessibilityLabel("Kind of meal")
            }
            .disabled(scan.isLocked)
            if let field = firstNumberProblem {
                Text("\(field.title): enter \(field.rule).").jarvisType(.caption).foregroundStyle(palette.critical)
            } else if let left = kcalLeft, let kcal = scan.draft?.meal()?.energyKcal {
                let after = left - kcal
                Text(after >= 0 ? "\(format.number(after)) kcal left after" : "\(format.number(-after)) kcal over after")
                    .jarvisType(.caption).foregroundStyle(palette.inkMuted)
            }
            if let error = scan.saveError {
                Text(error).jarvisType(.bodySmall).foregroundStyle(palette.critical)
                    .accessibilityIdentifier("health.nutrition.scanMeal.saveError")
            }
            HStack(spacing: theme.spacing.small) {
                JarvisLabelledButton(title: "Discard", systemImage: "trash", identifier: "health.nutrition.scanMeal.discard",
                                     isDisabled: scan.saving, isDestructive: true) {
                    scan.discard()
                }
                Spacer(minLength: 0)
                askJarvisButton
                JarvisLabelledButton(
                    title: scan.pending != nil && !scan.saving ? "Retry" : "Save",
                    identifier: "health.nutrition.scanMeal.save", isBusy: scan.saving,
                    isDisabled: scan.pending == nil && scan.draft?.meal() == nil, role: .primary
                ) {
                    scan.save(client: client, onSaved: onSaved)
                }
            }
        }
    }
}
