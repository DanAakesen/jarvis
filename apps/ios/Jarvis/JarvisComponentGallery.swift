#if DEBUG
import JarvisCore
import SwiftUI

/// Debug-only gallery of the shared components: every button state, the orb in every state and at every size, and
/// the page scaffold.
/// It has no user-facing entry: it opens only in debug and UI-test builds, with `--component-gallery`, so reviewers
/// can compare the screenshot against the design board. Release builds do not compile it.
struct JarvisComponentGallery: View {
    private enum ContainerPreview: String, Identifiable {
        case list, form, scroll

        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.accessibilityReduceTransparency) private var systemReduceTransparency
    @Environment(\.dynamicTypeSize) private var systemDynamicTypeSize
    @State private var galleryTab = "Notes"
    @State private var sectionActionCount = 0
    @State private var searchText = "notes"
    @State private var galleryPeriod = "Week"
    @State private var galleryHistoryPeriod = "Week"
    @State private var galleryShowsAll = false
    @State private var gallerySetting = true
    @State private var galleryDisclosureExpanded = false
    @State private var containerPreview: ContainerPreview?
    @State private var themeProfile = JarvisComponentGallery.launchThemeProfile
    @State private var previewColorScheme: ColorScheme? = JarvisComponentGallery.launchColorScheme
    @State private var previewReduceTransparency: Bool? = JarvisComponentGallery.launchReduceTransparency
    @State private var previewDynamicTypeSize: DynamicTypeSize? = JarvisComponentGallery.launchDynamicTypeSize
    #if targetEnvironment(simulator)
    @State private var showingWidgets = false
    #endif

    private func pageContainer(for preview: ContainerPreview) -> JarvisPageContainer {
        preview == .list ? .list : .form
    }

    private static var launchThemeProfile: JarvisThemeProfile {
        switch ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--theme-profile=") }) {
        case "--theme-profile=compact": .init(density: .compact, radius: 0, motionScale: 0)
        case "--theme-profile=spacious": .init(density: .spacious, radius: 24, motionScale: 2)
        default: .init()
        }
    }

    private static var launchColorScheme: ColorScheme? {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--gallery-appearance=light") { return .light }
        if arguments.contains("--gallery-appearance=dark") { return .dark }
        return nil
    }

    private static var launchReduceTransparency: Bool? {
        ProcessInfo.processInfo.arguments.contains("--gallery-reduce-transparency") ? true : nil
    }

    private static var launchDynamicTypeSize: DynamicTypeSize? {
        ProcessInfo.processInfo.arguments.contains("--gallery-accessibility-size") ? .accessibility2 : nil
    }

    var body: some View {
        NavigationStack {
            JarvisPageScaffold(
                title: "Components",
                language: .en,
                actions: {
                    JarvisIconButton(title: "Refresh", systemImage: "arrow.clockwise", identifier: "gallery.header.refresh") {}
                    #if targetEnvironment(simulator)
                    JarvisIconButton(title: "Widgets", systemImage: "rectangle.grid.1x2", identifier: "gallery.widgets") {
                        showingWidgets = true
                    }
                    #endif
                },
                headline: {
                    JarvisPageHeadline(phrase: JarvisPagePhrase(markup: "Dan, {3 components} share {one look}."))
                },
                hero: {
                    JarvisPageHeroCard(title: "Orb") { orbShowcase }
                },
                sections: { sections }
            )
        }
        .environment(\.colorScheme, previewColorScheme ?? systemColorScheme)
        .environment(\.jarvisReduceTransparencyPreview, previewReduceTransparency ?? false)
        .environment(\.dynamicTypeSize, previewDynamicTypeSize ?? systemDynamicTypeSize)
        .environment(\.jarvisThemeProfile, themeProfile)
        .environmentObject(JarvisNavigationModel())
        .sheet(item: $containerPreview) { preview in
            previewContainer(preview).jarvisSheetChrome()
        }
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--gallery-container=list") { containerPreview = .list }
            if arguments.contains("--gallery-container=form") { containerPreview = .form }
            if arguments.contains("--gallery-container=scroll") { containerPreview = .scroll }
        }
        #if targetEnvironment(simulator)
        .sheet(isPresented: $showingWidgets) { JarvisWidgetLayoutGallery() }
        #endif
        .overlay(alignment: .topLeading) {
            Color.clear
                .jarvisThemeFrame(width: 1, height: 1) // design-guard: allow numericFrame — invisible gallery accessibility marker
                .accessibilityElement()
                .accessibilityIdentifier("screen.componentGallery")
        }
    }

    /// Every orb state animated at 96 pt, then the still pose at each detail level, as Live Activities, widgets and
    /// the Watch draw it.
    private var orbShowcase: some View {
        let states: [(String, JarvisOrbActivity)] = [
            ("Calm", .calm), ("Listening", .listening), ("Thinking", .thinking),
            ("Speaking", .speaking), ("Muted", .muted), ("Offline", .offline),
        ]
        return VStack(spacing: 16) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 3), spacing: 12) {
                ForEach(states, id: \.0) { name, activity in
                    VStack(spacing: 6) {
                        JarvisOrb(activity: activity, size: 96)
                        Text(name).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    }
                }
            }
            HStack(alignment: .center, spacing: 18) {
                JarvisOrb(activity: .calm, size: 18, isStatic: true)
                JarvisOrb(activity: .calm, size: 30, isStatic: true)
                JarvisOrb(activity: .calm, size: 46, isStatic: true)
                JarvisOrb(activity: .calm, size: 72, isStatic: true)
                JarvisOrb(activity: .calm, size: 128, isStatic: true)
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Orb in every state and at five sizes")
        .accessibilityIdentifier("gallery.orbs")
    }

    private var sections: some View {
        VStack(alignment: .leading, spacing: 16) {
            JarvisPageHeroCard(title: "Icon buttons") {
                HStack(spacing: 12) {
                    JarvisIconButton(title: "Default", systemImage: "gearshape", identifier: "gallery.icon") {}
                    JarvisIconButton(title: "Busy", systemImage: "arrow.clockwise", identifier: "gallery.icon.busy", isBusy: true) {}
                    JarvisIconButton(title: "Disabled", systemImage: "plus", identifier: "gallery.icon.disabled", isDisabled: true) {}
                    JarvisIconButton(title: "Badge", systemImage: "bell", identifier: "gallery.icon.badge", badge: 3) {}
                    JarvisMenuButton(title: "Menu", systemImage: "plus", identifier: "gallery.menu") {
                        Button("One") {}
                        Button("Two") {}
                    }
                }
            }
            JarvisPageHeroCard(title: "Chat header: bell and menu") {
                HStack(spacing: 12) {
                    JarvisIconButton(title: "Bell", systemImage: "bell", identifier: "gallery.bell") {}
                    JarvisIconButton(title: "Bell with badge", systemImage: "bell", identifier: "gallery.bell.badge", badge: 3) {}
                    JarvisIconButton(title: "Sidebar", systemImage: "sidebar.trailing", identifier: "gallery.bell.menu") {}
                    JarvisIconButton(title: "Bell with large badge", systemImage: "bell", identifier: "gallery.bell.badge.large", badge: 120) {}
                }
            }
            JarvisPageHeroCard(title: "Tab strip") {
                JarvisTabStrip(
                    title: "Tabs",
                    identifierPrefix: "gallery.tabs",
                    items: ["Notes", "Tasks", "List", "Graph"].map { JarvisTabItem(tag: $0, title: $0) },
                    selection: $galleryTab
                )
            }
            JarvisPageHeroCard(title: "Segmented bar and page stats") {
                VStack(alignment: .leading, spacing: 12) {
                    JarvisSegmentedBar(
                        title: "Segmented tabs",
                        identifierPrefix: "gallery.segmented",
                        items: ["Notes", "Tasks", "Graph"].map { JarvisTabItem(tag: $0, title: $0) },
                        selection: $galleryTab
                    )
                    JarvisPageStatGrid(stats: [
                        JarvisPageStat(id: "gallery.stat.value", value: 128, label: "Available", systemImage: "checkmark.circle", formattedValue: "128", isLoading: false),
                        JarvisPageStat(id: "gallery.stat.loading", value: nil, label: "Updating", systemImage: "arrow.clockwise", isLoading: true),
                        JarvisPageStat(id: "gallery.stat.empty", value: nil, label: "No result", systemImage: "minus.circle", isLoading: false),
                    ], language: .en)
                }
            }
            JarvisPageHeroCard(title: "Search and period") {
                VStack(spacing: 12) {
                    JarvisSearchField(placeholder: "Search notes", text: $searchText,
                                      identifier: "gallery.search", clearTitle: "Clear search")
                    JarvisPeriodSelector(
                        title: "Period",
                        identifierPrefix: "gallery.period",
                        items: ["Day", "Week", "Month"].map { JarvisTabItem(tag: $0, title: $0) },
                        selection: $galleryPeriod
                    )
                }
            }
            JarvisPageHeroCard(title: "Status and task state") {
                HStack(spacing: 12) {
                    JarvisStatusPill(title: "Connected", systemImage: "checkmark.circle", identifier: "gallery.status")
                    JarvisCheckButton(title: "Open task", identifier: "gallery.task.open") {}
                    JarvisCheckButton(title: "Completed task", identifier: "gallery.task.done", isChecked: true) {}
                }
            }
            JarvisPageHeroCard(title: "Rows and tiles") {
                VStack(spacing: 8) {
                    JarvisRowButton(identifier: "gallery.rowButton", action: {}) {
                        Label("Navigation row", systemImage: "note.text")
                    }
                    JarvisEditableRow(identifier: "gallery.editableRow", editTitle: "Edit", deleteTitle: "Delete",
                                      onEdit: {}, onDelete: {}) {
                        Label("Editable row", systemImage: "pencil")
                    }
                    JarvisContentTileButton(identifier: "gallery.contentTile", width: 220, action: {}) {
                        Text("Content tile")
                    }
                    JarvisTileButton(title: "Quick action", subtitle: "Supporting detail",
                                     systemImage: "bolt", identifier: "gallery.tile") {}
                }
            }
            JarvisPageHeroCard(title: "Containers") {
                VStack {
                    JarvisLabelledButton(title: "List", identifier: "gallery.container.list") { containerPreview = .list }
                    JarvisLabelledButton(title: "Form", identifier: "gallery.container.form") { containerPreview = .form }
                    JarvisLabelledButton(title: "Scroll page", identifier: "gallery.container.scroll") { containerPreview = .scroll }
                }
            }
            JarvisPageHeroCard(title: "Content states") {
                JarvisThemeVStack(spacing: .small) {
                    JarvisStateView(title: "Loading", isLoading: true, loadingSize: .inline, identifier: "gallery.state.loading")
                    JarvisStateView(title: "No saved items", systemImage: "tray", identifier: "gallery.state.empty")
                    JarvisStateView(
                        title: "Couldn't load items", systemImage: "arrow.clockwise", identifier: "gallery.state.failure",
                        action: AnyView(JarvisLabelledButton(title: "Retry", identifier: "gallery.state.retry") {
                            sectionActionCount += 1
                        })
                    )
                }
            }
            JarvisPageHeroCard(title: "Theme profile extremes") {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Button("Compact · square · still") {
                            themeProfile = .init(density: .compact, radius: 0, motionScale: 0)
                        }
                        .accessibilityIdentifier("gallery.themeProfile.compact")
                        .accessibilityValue(themeProfile.density == .compact ? "Selected" : "Not selected")
                        Button("Spacious · round · full motion") {
                            themeProfile = .init(density: .spacious, radius: 24, motionScale: 2)
                        }
                        .accessibilityIdentifier("gallery.themeProfile.spacious")
                        .accessibilityValue(themeProfile.density == .spacious ? "Selected" : "Not selected")
                    }
                    Button("Reset profile") { themeProfile = .init() }
                        .accessibilityIdentifier("gallery.themeProfile.reset")
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        Text("Sample surface").font(.headline)
                        Text("Spacing, surface radius and optional motion follow the selected profile.")
                            .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                        JarvisStatusPill(title: "Profile preview", systemImage: "slider.horizontal.3",
                                         identifier: "gallery.themeProfile.status")
                    }
                    .jarvisPadding(.all, .medium)
                    .jarvisDashboardSurface()
                    HStack {
                        Button("Light preview") { previewColorScheme = .light }
                        Button("Dark preview") { previewColorScheme = .dark }
                        Button("System") { previewColorScheme = nil }
                    }
                    Toggle("Reduce transparency preview", isOn: Binding(
                        get: { systemReduceTransparency || (previewReduceTransparency ?? false) },
                        set: { previewReduceTransparency = $0 }
                    ))
                    .disabled(systemReduceTransparency)
                    .accessibilityIdentifier("gallery.accessibility.reduceTransparency")
                    Toggle("Accessibility text preview", isOn: Binding(
                        get: { (previewDynamicTypeSize ?? systemDynamicTypeSize).isAccessibilitySize },
                        set: { previewDynamicTypeSize = $0 ? .accessibility2 : .large }
                    ))
                    .accessibilityIdentifier("gallery.accessibility.largeText")
                }
            }
            JarvisPageHeroCard(title: "Menus, settings and disclosure") {
                VStack(spacing: 8) {
                    JarvisLabelledMenu(title: "Choose an action", identifier: "gallery.labelledMenu") {
                        Button("First action") {}
                        Button("Second action") {}
                    }
                    JarvisSettingsSwitch(title: "Example setting", isOn: $gallerySetting)
                    JarvisDashboardDisclosure(
                        title: galleryDisclosureExpanded ? "Show less" : "Show more",
                        expanded: galleryDisclosureExpanded
                    ) { galleryDisclosureExpanded.toggle() }
                }
            }
            JarvisPageHeroCard(title: "History and voice controls") {
                VStack(spacing: 8) {
                    JarvisHistoryPeriodSelector(
                        title: "History period", identifierPrefix: "gallery.historyPeriod",
                        items: ["Week", "Month"].map { JarvisTabItem(tag: $0, title: $0) },
                        selection: $galleryHistoryPeriod, all: $galleryShowsAll
                    )
                    HStack(spacing: 12) {
                        JarvisOrbButton(title: "Voice", identifier: "gallery.orbButton") {}
                        JarvisShutterButton(title: "Take photo", identifier: "gallery.shutter") {}
                        JarvisShutterButton(title: "Taking photo", identifier: "gallery.shutter.busy", isBusy: true) {}
                        JarvisPanelGrabber(title: "Expand panel") {}
                    }
                    JarvisWaveform(levels: [0.2, 0.6, 0.35, 0.8, 0.25, 0.5])
                }
            }
            JarvisPageHeroCard(title: "Labelled buttons") {
                VStack(alignment: .leading, spacing: 12) {
                    JarvisLabelledButton(title: "Label", identifier: "gallery.label") {}
                    JarvisLabelledButton(title: "With icon", systemImage: "checklist", identifier: "gallery.label.icon") {}
                    JarvisLabelledButton(title: "Busy", identifier: "gallery.label.busy", isBusy: true) {}
                    JarvisLabelledButton(title: "Disabled", identifier: "gallery.label.disabled", isDisabled: true) {}
                    JarvisLabelledButton(title: "Full width", identifier: "gallery.label.full", isFullWidth: true) {}
                }
            }
            JarvisPageHeroCard(title: "Sheet and composer") {
                HStack(spacing: 12) {
                    JarvisSheetConfirmButton(title: "Confirm") {}
                    JarvisSheetCloseButton(title: "Close") {}
                    JarvisComposerIconButton(title: "Send", systemImage: "paperplane.fill", identifier: "gallery.composer") {}
                    JarvisComposerMenuButton(title: "Add", systemImage: "plus", identifier: "gallery.composerMenu") {
                        Button("Add note") {}
                        Button("Add task") {}
                    }
                }
            }
            JarvisSectionHeadline("Section heading") {
                JarvisTextButton(title: "Log", identifier: "gallery.section.action") { sectionActionCount += 1 }
            }
            JarvisPageHeroCard(title: "Hero header") {
                JarvisHeroHeader("Activity") {
                    JarvisTextButton(title: "View all", identifier: "gallery.hero.action") {}
                }
            }
            JarvisRowGroup {
                ForEach(0..<2, id: \.self) { index in
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text("Row \(index + 1)").accessibilityIdentifier("gallery.row.\(index).title")
                        Text("Supporting line").font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                            .accessibilityIdentifier("gallery.row.\(index).detail")
                    }
                    .jarvisListRow(separator: index == 0)
                }
            }
            Text("Actions: \(sectionActionCount)").accessibilityIdentifier("gallery.section.result")
            JarvisPageLoadingView(title: "Loading", identifier: "gallery.page.loading")
            JarvisProgressIndicator(title: Text("Loading"), controlSize: .small)
                .accessibilityIdentifier("gallery.nativeProgress")
        }
    }

    @ViewBuilder private func previewContainer(_ preview: ContainerPreview) -> some View {
        if preview == .scroll {
            JarvisPageScaffold(title: "Scroll page", language: .en, actions: {
                JarvisSheetCloseButton(title: "Close") { containerPreview = nil }
            }) {
                JarvisPageHeroCard(title: "Notes") { Text("Saved items").font(.body) }
                    .jarvisPadding(.horizontal, .large)
            }
        } else {
            JarvisPageScaffold(
                title: preview.title,
                language: .en,
                actions: { JarvisSheetCloseButton(title: "Close") { containerPreview = nil } },
                headline: { EmptyView() },
                hero: { EmptyView() },
                sections: {
                    if preview == .list {
                        JarvisRowButton(identifier: "gallery.container.list.open", action: { sectionActionCount += 1 }) {
                            Label("Saved note", systemImage: "note.text")
                        }
                    } else {
                        JarvisSettingsSwitch(title: "Example setting", isOn: $gallerySetting)
                    }
                },
                container: pageContainer(for: preview)
            )
        }
    }
}
#endif
