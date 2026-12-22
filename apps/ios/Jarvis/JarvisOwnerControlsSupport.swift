import JarvisCore
import SwiftUI

/// Shown under a staged value that was started from an older saved one: the owner's text is kept, and the owner
/// picks whether it replaces the newer value ("Keep mine") or is dropped ("Use latest"). Nothing is written by either.
struct JarvisOwnerStaleNotice: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let message: String
    let identifier: String
    let onKeep: () -> Void
    let onUseLatest: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(message)
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.critical)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: theme.spacing.small) {
                Button("Keep mine", action: onKeep)
                    .buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                    .accessibilityIdentifier("\(identifier).keep")
                Button("Use latest", action: onUseLatest)
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("\(identifier).latest")
                Spacer(minLength: 0)
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }
}

/// The status under an in-place setting, in place of a Save button: Saving, Saved at a time, "Not saved" with
/// Retry and a way back to the saved value, and when the server changed meanwhile the draft is kept and the owner
/// chooses "Keep mine" or "Use latest". Nothing here writes until the owner presses one of those.
struct JarvisAutosaveLine<Value: Equatable & Sendable, Revision: Equatable & Sendable>: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    let field: JarvisGuardedAutosave<Value, Revision>
    /// Empty for a field that never waits for the owner's choice.
    var conflictMessage = ""
    let identifier: String
    var onDiscard: () -> Void = {}

    var body: some View {
        let palette = design.palette
        switch field.status {
        case .conflict:
            JarvisOwnerStaleNotice(
                message: conflictMessage,
                identifier: "\(identifier).conflict",
                onKeep: { field.keepMine() },
                onUseLatest: { field.discard(); onDiscard() }
            )
        case .saving:
            line { Text(JarvisSettingsCopy.saving).foregroundStyle(palette.inkMuted) }
                .accessibilityIdentifier("\(identifier).saving")
        case .notSaved(let failure):
            line {
                JarvisStatusMark(kind: .critical, title: JarvisOwnerAutosaveCopy.notSaved(failure))
                Button(JarvisSettingsCopy.retry) { field.retry() }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("\(identifier).retry")
                Button("Use saved value") { field.discard(); onDiscard() }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("\(identifier).discard")
            }
        case .saved:
            if let date = field.savedAt {
                line {
                    Text("\(JarvisSettingsCopy.savedChange) \(date.formatted(date: .omitted, time: .shortened))")
                        .foregroundStyle(palette.inkMuted)
                }
                .accessibilityIdentifier("\(identifier).saved")
            }
        case .idle:
            EmptyView()
        }
    }

    private func line<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: theme.spacing.small) {
            content()
            Spacer(minLength: 0)
        }
        .font(JarvisFont.font(size: 12))
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .xSmall)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

enum JarvisOwnerAutosaveCopy {
    /// A rejected value is told apart from an offline one; either way the draft stays on screen.
    static func notSaved(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: "Not saved yet. Your change is kept."
        case .signInRequired: "Not saved. Sign in again. Your change is kept."
        default: "Not saved. Your change is kept."
        }
    }
}

/// What an inline section shows while it has no value yet: a loading line, "not on this server yet", or a failure
/// with a retry. A section that already has a value keeps it and shows `JarvisOwnerStaleLine` instead.
struct JarvisOwnerSlotPlaceholder: View {
    @Environment(\.jarvisDesign) private var design
    let isLoading: Bool
    let failure: JarvisInsightsFailure?
    let loadingTitle: String
    let failureTitle: String
    let language: JarvisAppLanguage
    let identifier: String
    let retry: () -> Void

    var body: some View {
        Group {
            if let failure, !isLoading {
                if failure == .unavailable {
                    Text("Not on this server yet.")
                        .font(JarvisFont.font(size: 13))
                        .foregroundStyle(design.palette.inkMuted)
                        .jarvisPadding(.large)
                        .accessibilityIdentifier("\(identifier).unavailable")
                } else {
                    JarvisFailureNotice(
                        title: failureTitle,
                        message: JarvisOwnerCopy.failure(failure, language: language),
                        actionTitle: failure == .signInRequired ? nil : "Try again",
                        action: failure == .signInRequired ? nil : retry
                    )
                    .jarvisPadding(.large)
                    .accessibilityIdentifier("\(identifier).error")
                }
            } else {
                JarvisLoadingView(title: loadingTitle, size: .inline)
                    .jarvisPadding(.large)
                    .accessibilityIdentifier("\(identifier).loading")
            }
        }
    }
}

/// Said when a refresh failed but the last good value is still shown: the value's own read time, not the failure's.
struct JarvisOwnerStaleLine: View {
    @Environment(\.jarvisDesign) private var design
    let failure: JarvisInsightsFailure
    let loadedAt: Date?
    let language: JarvisAppLanguage
    let identifier: String
    let retry: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            let when = JarvisOwnerCopy.timestamp(loadedAt, language: language)
            Text(when.map { "Could not refresh. Showing what was read at \($0)." } ?? "Could not refresh. Showing the last value read.")
                .font(JarvisFont.font(size: 12))
                .foregroundStyle(failure == .offline || failure == .timedOut ? design.palette.inkMuted : design.palette.critical)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if failure != .signInRequired && failure != .unavailable {
                Button("Try again", action: retry)
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
        .accessibilityIdentifier(identifier)
    }
}

/// Plain words for a failed owner-control read or write, shared by every inline section.
enum JarvisOwnerCopy {
    static func failure(_ failure: JarvisInsightsFailure, language: JarvisAppLanguage) -> String {
        jarvisInsightsText(failure.localizationKey, language)
    }

    /// An event that already happened, in the phone's own zone so the day and time agree with every other device.
    static func timestamp(_ date: Date?, language: JarvisAppLanguage, calendar: Calendar = .current) -> String? {
        guard let date else { return nil }
        return JarvisInsightsDates.moment(date, language: language, calendar: calendar)
    }

    /// An ISO timestamp from the server as the owner reads it, or nil when it cannot be read: never a guessed value.
    static func iso(_ value: String?, language: JarvisAppLanguage) -> String? {
        guard let value, let date = JarvisInsightsDates.parse(value) else { return nil }
        return timestamp(date, language: language)
    }

    /// A time the server schedules in Copenhagen (next check, next look, a reminder), kept in Copenhagen.
    static func scheduledIso(_ value: String?, language: JarvisAppLanguage) -> String? {
        guard let value, let date = JarvisInsightsDates.parse(value) else { return nil }
        return timestamp(date, language: language, calendar: JarvisInsightsDates.calendar)
    }
}
