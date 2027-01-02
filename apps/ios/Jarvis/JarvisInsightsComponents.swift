import JarvisCore
import SwiftUI

/// Shared pieces of the Usage, Status and Proactive pages. They sit on the shared control layer, the shared
/// glass and the one corner token; nothing here defines a second look.
/// HIG: Layout, Loading, Empty states, Alerts. API: Material, ProgressView, ContentUnavailableView.

/// One read of a page: loading, loaded or failed. A failed read can still carry the last good value.
enum JarvisInsightsLoad<Value> {
    case loading
    case loaded(Value)
    case failed(JarvisInsightsFailure)
}

func jarvisInsightsText(_ key: JarvisInsightsLocalizationKey, _ language: JarvisAppLanguage) -> String {
    JarvisInsightsLocalization.string(key, language: language)
}

/// A panel for one section: stone-on-material, with the board's single corner radius.
struct JarvisInsightsCard<Content: View>: View {
    var title: String?
    var accessory: AnyView?
    let content: Content

    init(title: String? = nil, accessory: AnyView? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.accessory = accessory
        self.content = content()
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if title != nil || accessory != nil {
                JarvisSectionHeadline(title ?? "") {
                    if let accessory { accessory }
                }
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .jarvisPadding(.large)
        .jarvisDashboardSurface()
    }
}

/// A secondary section keeps its disclosure and content on one dashboard surface.
struct JarvisInsightsDisclosure<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        JarvisInsightsCard {
            DisclosureGroup {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    content()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                Text(title).font(JarvisFont.font(.heading)).accessibilityAddTraits(.isHeader)
            }
            .tint(JarvisPalette.shared.primaryColor)
        }
    }
}

/// Shared loading, empty and failure anatomy for screen and sheet content. Callers supply truthful state text and
/// keep their own retry or navigation decisions; this view owns the common icon, label and action arrangement.
struct JarvisStateView: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var detail: String? = nil
    var systemImage: String? = nil
    var isLoading = false
    var loadingSize: JarvisLoadingView.Size = .area
    /// Some existing sheets place their caption inside the compact shared loader.
    var loadingTitleInside = false
    var fillsAvailableHeight = false
    var identifier: String
    var action: AnyView? = nil
    var spacing: CGFloat?
    var contentPadding: CGFloat?
    var titleFont: Font = JarvisFont.font(.bodySmall, weight: .medium)
    var titleColor: Color? = nil
    var systemImageFont: Font = JarvisFont.font(.title)
    var systemImageColor: Color? = nil

    var body: some View {
        VStack(spacing: spacing ?? theme.spacing.medium) {
            if isLoading && loadingSize == .area {
                // The loading rule (#2424): shaped placeholders, no "Loading" text row; the title is read by VoiceOver.
                JarvisLoadingPlaceholder(shape: .rows(3), label: title)
            } else if isLoading {
                JarvisLoadingView(title: loadingTitleInside ? title : nil, size: loadingSize)
                    .accessibilityHidden(!loadingTitleInside)
                if !loadingTitleInside {
                    titleLabel
                }
            } else {
                if let systemImage {
                    JarvisIcon(systemName: systemImage)
                        .font(systemImageFont)
                        .foregroundStyle(systemImageColor ?? JarvisPalette.shared.secondaryColor)
                        .accessibilityHidden(true)
                }
                titleLabel
            }
            if let detail {
                Text(detail)
                    .font(JarvisFont.font(.bodySmall))
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let action { action }
        }
        .frame(maxWidth: .infinity, maxHeight: fillsAvailableHeight ? .infinity : nil)
        .padding(contentPadding ?? theme.spacing.large)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(identifier)
    }

    @ViewBuilder private var titleLabel: some View {
        if let titleColor {
            Text(title)
                .font(titleFont)
                .foregroundStyle(titleColor)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        } else {
            Text(title)
                .font(titleFont)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// A small status pill. Text always carries the meaning; the icon only supports it.
struct JarvisInsightsBadge: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var systemImage: String?
    var tint: Color = JarvisPalette.shared.secondaryColor

    var body: some View {
        HStack(spacing: 4) {
            if let systemImage {
                Image(systemName: systemImage).accessibilityHidden(true)
            }
            Text(title).lineLimit(2).fixedSize(horizontal: false, vertical: true)
        }
        .font(JarvisFont.font(.caption, weight: .medium))
        .foregroundStyle(tint)
        .padding(.horizontal, theme.spacing.medium + theme.spacing.xxSmall)
        .jarvisPadding(.vertical, .listRowVertical)
        .background(tint.opacity(0.14), in: Capsule())
        .accessibilityElement(children: .combine)
    }
}
