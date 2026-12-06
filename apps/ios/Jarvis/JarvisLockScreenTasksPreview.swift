import JarvisCore
import SwiftUI

private enum JarvisLockScreenPreviewMetrics {
    /// Simulates the native rounded lock-screen clock at its current fixed size.
    static let clockFontSize: CGFloat = 78
    static let orbSize: CGFloat = 38
}

struct JarvisLockScreenTasksPreview: View {
    let language: JarvisAppLanguage

    private let startedAt = Date.now.addingTimeInterval(-4 * 60)
    private let expiresAt = Date.now.addingTimeInterval(5 * 60)

    private var factoryTitle: String {
        JarvisFactoryLocalization.string(.title, language: language)
    }

    private var approvalText: String {
        JarvisApprovalLocalization.string(.previewSummary, language: language)
    }

    private var expirationText: String {
        let expiryTime = expiresAt.formatted(
            .dateTime.hour().minute().locale(language.locale)
        )
        let template = JarvisApprovalLocalization.string(.expires, language: language)
        return String(format: template, locale: language.locale, arguments: [expiryTime])
    }

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).ignoresSafeArea()
            VStack(spacing: 0) {
                Text(
                    Date.now.formatted(
                        .dateTime.weekday(.wide).day().month(.wide).locale(language.locale)
                    )
                )
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(JarvisTextTone.primary.style)
                Text(Date.now, style: .time)
                    .font(.system(size: JarvisLockScreenPreviewMetrics.clockFontSize, weight: .light, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .jarvisPadding(.bottom, .xLarge)

                Spacer(minLength: 0)

                VStack(spacing: 12) {
                    FactoryTaskActivitySurface(
                        factoryTitle: factoryTitle,
                        state: JarvisFactoryLocalization.string(.running, language: language),
                        activity: JarvisFactoryLocalization.string(.checksPending, language: language),
                        startedAt: startedAt,
                        language: language
                    )
                    .jarvisGlassSurface(cornerRadius: 28)

                    approvalNotification
                }

                Spacer(minLength: 24)
            }
            .jarvisPadding(.horizontal, .large)
            .padding(.top, 56)
            .padding(.bottom, 64)
        }
        .environment(\.locale, language.locale)
    }

    private var approvalNotification: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                JarvisOrb(activity: .calm, size: JarvisLockScreenPreviewMetrics.orbSize)
                    .frame(width: JarvisLockScreenPreviewMetrics.orbSize, height: JarvisLockScreenPreviewMetrics.orbSize)
                    .accessibilityHidden(true)
                Text("Jarvis")
                    .font(.headline)
                Spacer()
                Text(JarvisApprovalLocalization.string(.notificationNow, language: language))
                    .font(.subheadline)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            Text(approvalText)
                .font(.body)
                .fixedSize(horizontal: false, vertical: true)
            Text(expirationText)
                .font(.subheadline)
                .foregroundStyle(JarvisTextTone.secondary.style)

            HStack {
                Text(JarvisApprovalLocalization.string(.approve, language: language))
                Spacer()
                Text(JarvisApprovalLocalization.string(.decline, language: language))
            }
            .font(.body.weight(.medium))
            .foregroundStyle(JarvisPalette.shared.primaryColor)
            .jarvisPadding(.top, .listRowVertical)
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(.primary.opacity(0.12))
                    .frame(height: JarvisDesignTokens.separatorThickness)
            }
        }
        .jarvisPadding(.large)
        .jarvisGlassSurface(cornerRadius: 28)
    }
}
