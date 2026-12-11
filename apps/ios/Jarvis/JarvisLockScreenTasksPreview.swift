import JarvisCore
import SwiftUI

private enum JarvisLockScreenPreviewMetrics {
    static let separatorThickness: CGFloat = 1
    /// Simulates the native rounded lock-screen clock at its current fixed size.
    static let clockFontSize: CGFloat = 78
    static let orbSize: CGFloat = 38
    static let alertCornerRadius: CGFloat = 28
    static let topInset: CGFloat = 56
    static let bottomInset: CGFloat = 64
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
                    .font(JarvisFont.font(.heading, weight: .semibold))
                    .foregroundStyle(JarvisTextTone.primary.style)
                Text(Date.now, style: .time)
                    .font(.system(size: JarvisLockScreenPreviewMetrics.clockFontSize, weight: .light, design: .rounded))
                    .monospacedDigit()
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .jarvisPadding(.bottom, .xLarge)

                Spacer(minLength: 0)

                JarvisThemeVStack(spacing: .medium) {
                    FactoryTaskActivitySurface(
                        factoryTitle: factoryTitle,
                        state: JarvisFactoryLocalization.string(.running, language: language),
                        activity: JarvisFactoryLocalization.string(.checksPending, language: language),
                        startedAt: startedAt,
                        language: language
                    )
                    .jarvisGlassSurface(cornerRadius: JarvisLockScreenPreviewMetrics.alertCornerRadius)

                    approvalNotification
                }

                Spacer(minLength: 24)
            }
            .jarvisPadding(.horizontal, .large)
            .padding(.top, JarvisLockScreenPreviewMetrics.topInset)
            .padding(.bottom, JarvisLockScreenPreviewMetrics.bottomInset)
        }
        .environment(\.locale, language.locale)
    }

    private var approvalNotification: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisThemeHStack(spacing: .medium) {
                JarvisOrb(activity: .calm, size: JarvisLockScreenPreviewMetrics.orbSize)
                    .frame(width: JarvisLockScreenPreviewMetrics.orbSize, height: JarvisLockScreenPreviewMetrics.orbSize)
                    .accessibilityHidden(true)
                Text("Jarvis")
                    .font(JarvisFont.font(.heading))
                Spacer()
                Text(JarvisApprovalLocalization.string(.notificationNow, language: language))
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            Text(approvalText)
                .font(JarvisFont.font(.body))
                .fixedSize(horizontal: false, vertical: true)
            Text(expirationText)
                .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(JarvisTextTone.secondary.style)

            HStack {
                Text(JarvisApprovalLocalization.string(.approve, language: language))
                Spacer()
                Text(JarvisApprovalLocalization.string(.decline, language: language))
            }
            .font(JarvisFont.font(.body, weight: .medium))
            .foregroundStyle(JarvisPalette.shared.primaryColor)
            .jarvisPadding(.top, .listRowVertical)
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(.primary.opacity(0.12))
                    .frame(height: JarvisLockScreenPreviewMetrics.separatorThickness)
            }
        }
        .jarvisPadding(.large)
        .jarvisGlassSurface(cornerRadius: JarvisLockScreenPreviewMetrics.alertCornerRadius)
    }
}
