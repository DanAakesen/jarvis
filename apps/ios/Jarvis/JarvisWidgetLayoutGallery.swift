#if DEBUG && targetEnvironment(simulator)
import JarvisCore
import SwiftUI
import WidgetKit

/// Actual extension views at constrained small, medium and large widget sizes. This checks native content layout;
/// WidgetKit's Xcode previews/device checks still own host margins, tinting and Home Screen rendering.
struct JarvisWidgetLayoutGallery: View {
    private static let previewCornerRadius: CGFloat = 22
    @Environment(\.dismiss) private var dismiss
    @State private var appearance: String

    init() {
        let requested = ProcessInfo.processInfo.arguments.first { $0.hasPrefix("--widget-appearance=") }
            .map { String($0.dropFirst("--widget-appearance=".count)) }
        _appearance = State(initialValue: ["dark", "light"].contains(requested ?? "") ? requested! : "dark")
    }

    private var appLanguage: JarvisAppLanguage { .en }

    var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                JarvisTabStrip(
                    title: "Widget samples", identifierPrefix: "gallery.widgetAppearance",
                    items: [
                        JarvisTabItem(tag: "dark", title: "Dark"),
                        JarvisTabItem(tag: "light", title: "Light"),
                    ],
                    selection: $appearance
                )
                ScrollView {
                    VStack(spacing: 16) {
                        widget("homeSmall", size: CGSize(width: 158, height: 158)) { JarvisHomeSmallWidgetView(entry: sample) }
                        widget("homeMedium") { JarvisHomeMediumWidgetView(entry: sample) }
                        widget("homeLarge", size: CGSize(width: 329, height: 345)) { JarvisHomeLargeWidgetView(entry: sample) }
                        widget("workouts") { JarvisGymMediumWidgetView(entry: sample) }
                        widget("factory") { JarvisFactoryMediumWidgetView(entry: sample) }
                        widget("releasesSmall", size: CGSize(width: 158, height: 158)) { JarvisReleasesSmallWidgetView(entry: sample) }
                        widget("releasesMedium") { JarvisReleasesMediumWidgetView(entry: sample) }
                        widget("releasesLarge", size: CGSize(width: 329, height: 345)) { JarvisReleasesLargeWidgetView(entry: sample) }
                        widget("notes") { JarvisUpcomingWidgetView(entry: sample, family: .systemMedium) }
                    }
                    .jarvisPadding(.bottom, .large)
                }
            }
            .jarvisPadding(.horizontal, .large)
            .navigationTitle("Synthetic widget samples")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    JarvisSheetCloseButton(title: "Close") { dismiss() }
                }
            }
        }
        .preferredColorScheme(appearance == "dark" ? .dark : .light)
        .environment(\.dynamicTypeSize, .large)
        .jarvisSheetChrome(detents: [.large])
    }

    private var sample: JarvisWidgetEntry { JarvisWidgetSamples.entry(language: appLanguage) }

    private func widget<Content: View>(
        _ identifier: String, size: CGSize = CGSize(width: 329, height: 155), @ViewBuilder content: () -> Content
    ) -> some View {
        content()
            .jarvisPadding(.large) // Identical to Jarvis*MediumWidget's existing configuration inset.
            .frame(width: size.width, height: size.height)
            .background(Color(uiColor: .systemBackground))
            .clipShape(RoundedRectangle(cornerRadius: Self.previewCornerRadius))
            // Preserve action geometry while preventing touch and accessibility fixture writes.
            .disabled(true)
            .allowsHitTesting(false)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("widget.preview.\(identifier)")
    }
}
#endif
