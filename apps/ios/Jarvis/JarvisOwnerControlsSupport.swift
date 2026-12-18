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

/// Save and Reset for one explicit-save field, with the reason a save did not happen under them.
struct JarvisOwnerSaveBar: View {
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    var saveTitle = "Save"
    let isDirty: Bool
    let canSave: Bool
    let isSaving: Bool
    var message: String?
    var isBadMessage = true
    let identifier: String
    let onSave: () -> Void
    let onReset: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            HStack(spacing: theme.spacing.small) {
                Button(isSaving ? "Saving" : saveTitle, action: onSave)
                    .buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                    .disabled(!canSave || isSaving)
                    .accessibilityIdentifier("\(identifier).save")
                if isDirty {
                    Button(JarvisSettingsCopy.reset, action: onReset)
                        .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                        .disabled(isSaving)
                        .accessibilityIdentifier("\(identifier).reset")
                }
                Spacer(minLength: 0)
            }
            if let message {
                Text(message)
                    .font(JarvisFont.font(size: 12))
                    .foregroundStyle(isBadMessage ? design.palette.critical : design.palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .jarvisPadding(.horizontal, .large)
        .jarvisPadding(.vertical, .small)
        .frame(maxWidth: .infinity, alignment: .leading)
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

    static func timestamp(_ date: Date?, language: JarvisAppLanguage) -> String? {
        guard let date else { return nil }
        let isToday = Calendar.current.isDateInToday(date)
        return JarvisInsightsDates.format(date, language: language, dateStyle: isToday ? .none : .short, timeStyle: .short)
    }

    /// An ISO timestamp from the server as the owner reads it, or nil when it cannot be read: never a guessed value.
    static func iso(_ value: String?, language: JarvisAppLanguage) -> String? {
        guard let value, let date = JarvisInsightsDates.parse(value) else { return nil }
        return timestamp(date, language: language)
    }
}
