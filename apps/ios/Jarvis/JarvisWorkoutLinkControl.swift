import JarvisCore
import SwiftUI

/// Links a logged session to its Apple Watch workout, or undoes the link. Only the person picks the workout.
struct JarvisWorkoutLinkControl: View {
    let workoutID: String
    let linkedWorkoutID: String?
    let client: JarvisHealthClient?
    let format: JarvisHealthFormat
    let identifier: String
    let onChanged: () async -> Void

    @State private var candidates: [JarvisWorkoutLinkCandidate] = []
    @State private var choosing = false
    @State private var isBusy = false
    @State private var emptyNote = false
    @State private var failure: String?
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            JarvisLabelledButton(
                title: linkedWorkoutID == nil ? "Link Watch workout" : "Unlink Watch workout",
                systemImage: "link", identifier: identifier,
                isBusy: isBusy, isDisabled: client == nil, isCompact: true,
                action: { Task { if linkedWorkoutID == nil { await choose() } else { await setLink(nil) } } }
            )
            .confirmationDialog("Link Watch workout", isPresented: $choosing, titleVisibility: .visible) {
                ForEach(candidates) { candidate in
                    Button(label(candidate)) { Task { await setLink(candidate.appleWorkoutId) } }
                }
                Button("Cancel", role: .cancel) {}
            }
            if linkedWorkoutID != nil {
                JarvisHealthNote(text: "Unlinked, same-kind sessions within two hours still count once.")
            }
            if emptyNote { JarvisHealthNote(text: "No Watch workout within a day of this session.") }
            if let failure { JarvisFailureNotice(title: failure) }
        }
    }

    private func label(_ candidate: JarvisWorkoutLinkCandidate) -> String {
        var parts = [candidate.name, format.day(candidate.date)]
        if let start = JarvisHealthSeries.instant(candidate.startedAt) { parts.append(format.clock(start)) }
        if let minutes = candidate.durationMinutes { parts.append(format.minutes(minutes)) }
        if let kcal = candidate.activeKcal { parts.append(format.number(kcal) + " kcal") }
        return parts.joined(separator: " · ")
    }

    @MainActor
    private func choose() async {
        guard let client, !isBusy else { return }
        isBusy = true
        emptyNote = false
        failure = nil
        defer { isBusy = false }
        do {
            candidates = try await client.workoutLinkCandidates(id: workoutID)
            if candidates.isEmpty { emptyNote = true } else { choosing = true }
        } catch is CancellationError {
        } catch {
            failure = "Watch workouts could not be loaded."
        }
    }

    @MainActor
    private func setLink(_ appleWorkoutID: String?) async {
        guard let client, !isBusy else { return }
        isBusy = true
        failure = nil
        defer { isBusy = false }
        do {
            try await client.setWorkoutLink(id: workoutID, appleWorkoutId: appleWorkoutID)
            await onChanged()
        } catch JarvisClientError.httpStatus(409) {
            failure = "That Watch workout is linked to another session."
        } catch {
            failure = "The link could not be confirmed. Refresh before trying again."
        }
    }
}
