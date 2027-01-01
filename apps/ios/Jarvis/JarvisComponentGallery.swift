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

    /// `--gallery-page=controls|selection|data|charts|messages|composer|gate|states-empty|states-offline|states-failed` shows one page of the
    /// approved design's components instead of the legacy kit, for the screenshot comparison with the cards.
    private static var launchDesignPage: JarvisDesignGallery.Page? {
        ProcessInfo.processInfo.arguments.first(where: { $0.hasPrefix("--gallery-page=") })
            .flatMap { JarvisDesignGallery.Page(rawValue: String($0.dropFirst("--gallery-page=".count))) }
    }

    var body: some View {
        if let page = Self.launchDesignPage {
            JarvisDesignGallery(page: page)
                .environment(\.colorScheme, previewColorScheme ?? systemColorScheme)
                .environment(\.dynamicTypeSize, previewDynamicTypeSize ?? systemDynamicTypeSize)
                .environment(\.jarvisThemeProfile, themeProfile)
                .preferredColorScheme(previewColorScheme)
        } else {
            legacyGallery
        }
    }

    private var legacyGallery: some View {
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
        .environment(\.dynamicTypeSize, previewDynamicTypeSize ?? systemDynamicTypeSize)
        .environment(\.jarvisThemeProfile, themeProfile)
        .environmentObject(JarvisNavigationModel())
        .sheet(item: $containerPreview) { preview in
            previewContainer(preview).jarvisSheetChrome()
        }
        #if targetEnvironment(simulator)
        .sheet(isPresented: $showingWidgets) { JarvisWidgetLayoutGallery() }
        #endif
        .overlay(alignment: .topLeading) {
            Color.clear
                .frame(width: 1, height: 1) // design-guard: allow numericFrame — invisible gallery accessibility marker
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
                        Text(name).font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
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
                        Label("Navigation row", systemImage: "book.closed")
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
                        Button("Spacious · round · full motion") {
                            themeProfile = .init(density: .spacious, radius: 24, motionScale: 2)
                        }
                        .accessibilityIdentifier("gallery.themeProfile.spacious")
                    }
                    Button("Reset profile") { themeProfile = .init() }
                        .accessibilityIdentifier("gallery.themeProfile.reset")
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        Text("Sample surface").font(JarvisFont.font(.heading))
                        Text("Spacing, surface radius and optional motion follow the selected profile.")
                            .font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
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
                        Text("Supporting line").font(JarvisFont.font(.caption)).foregroundStyle(JarvisTextTone.secondary.style)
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
            JarvisScrollPageScaffold(title: "Scroll page", language: .en, actions: {
                JarvisSheetCloseButton(title: "Close") { containerPreview = nil }
            }) {
                JarvisPageHeroCard(title: "Notes") { Text("Saved items").font(JarvisFont.font(.body)) }
                    .jarvisPadding(.horizontal, .large)
            }
        } else {
            NavigationStack {
                Group {
                    if preview == .list {
                        JarvisList {
                            JarvisRowButton(identifier: "gallery.container.list.open", action: { sectionActionCount += 1 }) {
                                Label("Saved note", systemImage: "book.closed")
                            }
                        }
                    } else {
                        JarvisForm {
                            JarvisSettingsSwitch(title: "Example setting", isOn: $gallerySetting)
                        }
                    }
                }
                .navigationTitle(preview.title)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        JarvisSheetCloseButton(title: "Close") { containerPreview = nil }
                    }
                }
            }
        }
    }
}

/// The approved design's components, one page per capture (`--gallery-page=`). Content is sample text for the
/// comparison with the design cards; no screen ships it.
struct JarvisDesignGallery: View {
    enum Page: String {
        case controls, selection, data, charts, messages, composer, gate
        case statesEmpty = "states-empty"
        case statesOffline = "states-offline"
        case statesFailed = "states-failed"
    }

    /// The phone page's side margin (`.jv-ppage`, 12 pt).
    private static let pagePad = CGFloat(JarvisDesignTokens.Space.s3)
    let page: Page
    @Environment(\.jarvisDesign) private var design
    @State private var text = ""
    @State private var errorText = "tomorrow 25:00"
    @State private var isOn = true
    @State private var isOff = false
    @State private var slider = 0.48
    @State private var segment = "Week"
    @State private var tab = "Notes"
    @State private var barTab = "Tasks"
    @State private var filter = "All"
    @State private var composer = ""
    @State private var search = "leg"
    @State private var theme = "orange"

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    switch page {
                    case .controls: controls
                    case .selection: selection
                    case .data: data
                    case .charts: charts
                    case .messages: messages
                    case .composer: composerStates
                    case .gate: gateComponents
                    case .statesEmpty: statesEmpty
                    case .statesOffline: statesOffline
                    case .statesFailed: statesFailed
                    }
                }
                .padding(.horizontal, Self.pagePad)
                .padding(.bottom, Self.pagePad * 2)
            }
            .jarvisPageHeader { JarvisPageHeader(title: title, language: .en) }
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar.environment(\.jarvisSearchPlacement, .bar) }
            .jarvisPageBackground()
            .toolbar(.hidden, for: .navigationBar)
        }
        .environment(\.jarvisShell, JarvisShellModel())
        .overlay(alignment: .topLeading) {
            Color.clear
                .frame(width: 1, height: 1) // design-guard: allow numericFrame — invisible gallery accessibility marker
                .accessibilityElement()
                .accessibilityIdentifier("screen.designGallery.\(page.rawValue)")
        }
    }

    private var title: String {
        switch page {
        case .controls: "Controls"
        case .selection: "Selection"
        case .data: "Data"
        case .charts: "Charts"
        case .messages: "Messages"
        case .composer: "Composer"
        case .gate: "Gate"
        case .statesEmpty, .statesOffline, .statesFailed: "Notes"
        }
    }

    @ViewBuilder private var bottomBar: some View {
        switch page {
        case .statesEmpty, .statesFailed, .statesOffline:
            VStack(spacing: 8) {
                JarvisFloatingBar(isHug: true) {
                    JarvisFloatingBarTabs(title: "Notes", items: ["Notes", "Tasks", "Graph"].map { JarvisTabItem(tag: $0, title: $0) },
                                          selection: $barTab, isHug: true)
                }
                JarvisBottomNavigation(current: .notes, isMoreOpen: false, language: .en,
                                       counts: JarvisBadgeCounts(mail: 123), onNavigate: { _ in }, onMore: {})
            }
        case .messages:
            VStack(spacing: 8) {
                JarvisComposer(placeholder: "Ask Jarvis", text: $composer, isAnimated: false, onSend: {}, onVoice: {}) {
                    Button("Attach file") {}
                }
                .padding(.horizontal, Self.pagePad)
                JarvisBottomNavigation(current: .chat, isMoreOpen: false, language: .en,
                                       counts: JarvisBadgeCounts(mail: 12, chat: 3), onNavigate: { _ in }, onMore: {})
            }
        case .controls, .selection, .data, .charts, .composer, .gate:
            EmptyView()
        }
    }

    // MARK: Controls

    @ViewBuilder private var controls: some View {
        JarvisPanel(title: "Buttons") {
            HStack(spacing: 8) {
                JarvisLabelledButton(title: "Save", role: .primary) {}
                JarvisLabelledButton(title: "Cancel") {}
                JarvisLabelledButton(title: "Later", role: .ghost) {}
                JarvisLabelledButton(title: "Delete", isDestructive: true) {}
            }
            HStack(spacing: 8) {
                Button("Small") {}.buttonStyle(JarvisDesignButtonStyle(.standard, isSmall: true))
                Button("Primary") {}.buttonStyle(JarvisDesignButtonStyle(.primary, isSmall: true))
                JarvisIconButton(title: "Add", systemImage: "plus", identifier: "design.icon.plain", showsBackground: false) {}
                JarvisIconButton(title: "Filter", systemImage: "line.3.horizontal.decrease", identifier: "design.icon.fill") {}
                JarvisIconButton(title: "Pinned", systemImage: "pin", identifier: "design.icon.on", isSelected: true) {}
                JarvisIconButton(title: "Send", systemImage: "arrow.up", identifier: "design.icon.primary", isPrimary: true) {}
            }
        }
        JarvisPanel(title: "Chips and status") {
            HStack(spacing: 6) {
                ForEach(["All", "Work", "Personal"], id: \.self) { name in
                    JarvisChip(title: name, isOn: filter == name) { filter = name }
                }
                JarvisCount(12)
            }
            HStack(spacing: 14) {
                JarvisStatusMark(kind: .positive, title: "Synced")
                JarvisStatusMark(kind: .caution, title: "Partial")
                JarvisStatusMark(kind: .critical, title: "Failed")
            }
            HStack(spacing: 14) {
                JarvisDelta(text: "4.2%", isUp: true, isGood: true)
                JarvisDelta(text: "1.1 kg", isUp: false, isGood: false)
                JarvisFreshness(state: .live, text: "Live")
                JarvisFreshness(state: .stale, text: "As of 07:40")
                JarvisNotSentMark()
            }
        }
        JarvisPanel(title: "Fields") {
            JarvisField(label: "Title", text: $text, placeholder: "Renew passport")
            JarvisField(label: "Due", text: $errorText, error: "Pick a time that exists")
            Toggle("Background motion", isOn: $isOn).toggleStyle(JarvisToggleStyle())
            Toggle("Haptics", isOn: $isOff).toggleStyle(JarvisToggleStyle())
            HStack(spacing: 10) {
                JarvisCheckMark(isChecked: true)
                JarvisCheckMark(isChecked: false)
                JarvisSlider(title: "Glass", value: $slider)
            }
        }
    }

    // MARK: Selection

    @ViewBuilder private var selection: some View {
        JarvisPanel(title: "Selection") {
            JarvisSegmentedBar(title: "Range", identifierPrefix: "design.segment",
                               items: ["Day", "Week", "Month"].map { JarvisTabItem(tag: $0, title: $0) }, selection: $segment)
            JarvisUnderlineTabs(title: "Sections", items: ["Notes", "Tasks", "Graph"].map { JarvisTabItem(tag: $0, title: $0) },
                                selection: $tab)
        }
        JarvisPanel(title: "Theme") {
            JarvisThemePicker(swatches: JarvisThemeSwatch.builtIn + [JarvisThemeSwatch(id: "theme-1", title: "Night shift", hex: "#E0B341")],
                              selection: theme, onSelect: { theme = $0 }, onAdd: {})
            JarvisAppearanceRow(title: "Glass", note: "How much the page shows through floating surfaces") {
                JarvisSlider(title: "Glass", value: $slider)
            }
        }
        JarvisGroupHeading(title: "Floating bar and search")
        VStack(spacing: 12) {
            JarvisFloatingBar(isHug: true) {
                JarvisFloatingBarTabs(title: "Range", items: ["Day", "Week", "Month"].map { JarvisTabItem(tag: $0, title: $0) },
                                      selection: $segment, isHug: true)
                JarvisFloatingBarSeparator()
                JarvisFloatingBarMenu(title: "Filter", systemImage: "line.3.horizontal.decrease") {
                    Button("All") {}
                    Button("Open") {}
                }
            }
            JarvisSearchBar(text: $search, focusesOnAppear: false, onClose: {})
        }
        .environment(\.jarvisSearchPlacement, .bar)
    }

    // MARK: Data

    @ViewBuilder private var data: some View {
        JarvisPanel(title: "Today", accessory: { JarvisFreshness(state: .live, text: "Live") }) {
            HStack(alignment: .top, spacing: 12) {
                JarvisKpiTile(label: "Steps", systemImage: "figure.walk", value: "8,412", progress: 0.84) {
                    JarvisDelta(text: "12%", isUp: true, isGood: true)
                }
                JarvisKpiTile(label: "Sleep", systemImage: "moon", value: "7.2", unit: "h") {
                    JarvisSparkline(values: [6.1, 7.4, nil, 6.8, 7.9, 7.0, 7.2],
                                    comparison: [6.4, 6.9, 7.1, 6.5, 7.2, 6.8, 6.9], height: 18)
                }
            }
        }
        JarvisPanel(title: "Workouts", subtitle: "Last 8 weeks") {
            JarvisBarChart(points: Self.workoutWeeks, goal: 4)
        }
        JarvisPanel(title: "Weight", subtitle: "kg") {
            JarvisTimeSeries(points: sampleSeries(base: 82, drift: -0.08),
                             comparison: sampleSeries(base: 83, drift: -0.02), goal: 80, unit: "kg")
        }
    }

    // MARK: Charts

    @ViewBuilder private var charts: some View {
        JarvisPanel(title: "Goals") {
            JarvisBulletMeter(name: "Protein", value: 128, goal: 150, valueText: "128", goalText: "150 g")
            JarvisBulletMeter(name: "Water", value: 2.6, goal: 2.5, valueText: "2.6", goalText: "2.5 l",
                              color: design.palette.data2)
            JarvisSplitBar(parts: splitParts)
            JarvisLegend(items: [
                JarvisLegendItem(id: "carbs", title: "Carbs", value: "52%", color: design.palette.data1),
                JarvisLegendItem(id: "fat", title: "Fat", value: "31%", color: design.palette.data2),
                JarvisLegendItem(id: "protein", title: "Protein", value: "17%", color: design.palette.data3),
            ])
        }
        JarvisPanel(title: "Week forms") {
            JarvisStatusTag(tone: .warn, title: "Sample behind")
            JarvisProgressLine(fraction: 0.6)
            JarvisProgressTrack(fraction: 0.47, leadingLabel: "start", trailingLabel: "goal", middleLabel: "halfway",
                                summary: "Sample track, about half way")
            JarvisSessionStrip(days: ["M", "T", "W", "T", "F", "S", "S"].enumerated().map { index, label -> JarvisSessionStrip.Day in
                JarvisSessionStrip.Day(
                    id: "\(index)", label: label, isToday: index == 4,
                    blocks: index % 2 == 0 ? [JarvisSessionStrip.Block(id: "b\(index)", title: "Gym", color: design.palette.accent)] : []
                )
            }, summary: "Sample week of sessions")
            HStack(spacing: 12) {
                JarvisRing(progress: 0.6, value: "820", caption: "left", diameter: 96, summary: "Sample ring")
                JarvisDotWeek(values: [6.5, 7.1, nil, 7.8, 6.9, nil, nil], labels: ["M", "T", "W", "T", "F", "S", "S"],
                              todayIndex: 4, target: 7.5, targetLabel: "target", summary: "Sample nights")
            }
        }
        JarvisPanel(title: "Sleep by hour") {
            JarvisHeatmap(rows: Self.sleepGrid, rowLabels: ["Mon", "Tue", "Wed", "Thu"],
                          columnLabels: ["22", "", "", "01", "", "", "04", "", "", "07", "", ""])
        }
        JarvisPanel(title: "Stacked spend") {
            JarvisStackedBarChart(buckets: stackedSample, topAxisLabel: "24")
            JarvisShareBarRow(title: "Chat", note: "42%", value: "12.4 DKK", share: 0.42, tint: design.palette.data1)
            JarvisOpsTable(
                leadingHeader: "Model",
                columnHeaders: ["In", "Out", "DKK"],
                rows: [JarvisOpsTableRow(id: "m1", leading: "gpt-5.4", columns: ["120k", "14k", "8.4"])],
                isLeadingMono: true
            )
        }
        JarvisPanel(title: "Operational") {
            JarvisStatusStrip(segments: [.ok, .ok, .warn, .bad, .off])
            JarvisKeyValueRow(label: "Last check", value: "09:42", isMono: true, tone: .ok)
            JarvisOpsRow(title: "Service row", note: "Healthy", trailing: "09:42", dot: .ok, showsChevron: true) {}
            HStack(spacing: 8) {
                JarvisStatusDot(tone: .ok)
                JarvisInlineTag(title: "Notes")
                JarvisInlineTag(title: "In Tasks", isAccent: true)
                JarvisFeedbackPair(selection: .useful, onUseful: {}, onWrong: {})
            }
            JarvisOpsOpenCard(title: "Expanded detail", subtitle: "Updated 09:42", leadingDot: .warn, onClose: {}) {
                Text("Supporting detail inside an in-place open card.")
                    .font(JarvisFont.font(size: 13))
                    .foregroundStyle(design.palette.inkMuted)
            }
        }
    }

    private var stackedSample: [JarvisStackedBarBucket] {
        let palette = design.palette
        return (1...7).map { day in
            JarvisStackedBarBucket(
                id: "d\(day)",
                label: "D\(day)",
                segments: [
                    JarvisStackedBarSegment(id: "a", value: Double(day * 2), color: palette.data1),
                    JarvisStackedBarSegment(id: "b", value: Double(day), color: palette.data2),
                ]
            )
        }
    }

    private static let workoutWeeks: [JarvisChartPoint] = {
        let counts: [Int?] = [3, 4, 2, nil, 5, 3, 4, 5]
        var points: [JarvisChartPoint] = []
        for (index, count) in counts.enumerated() {
            let value: Double? = count.map { Double($0) }
            points.append(JarvisChartPoint(id: index, label: "W\(index + 1)", value: value))
        }
        return points
    }()

    private static let sleepGrid: [[Double?]] = {
        var rows: [[Double?]] = []
        for row in 0..<4 {
            var cells: [Double?] = []
            for column in 0..<12 {
                if (row + column) % 7 == 3 {
                    cells.append(nil)
                } else {
                    let level = Double((row * 5 + column * 3) % 10)
                    cells.append(level / 10)
                }
            }
            rows.append(cells)
        }
        return rows
    }()

    private var splitParts: [(value: Double, color: Color)] {
        let palette = design.palette
        return [(value: 52, color: palette.data1), (value: 31, color: palette.data2), (value: 17, color: palette.data3)]
    }

    private func sampleSeries(base: Double, drift: Double) -> [JarvisChartPoint] {
        let start = Date(timeIntervalSinceReferenceDate: 800_000_000)
        var points: [JarvisChartPoint] = []
        for day in 0..<30 {
            let offset = Double(day)
            let wave: Double = sin(offset / 2) * 0.3
            let value: Double? = day == 12 ? nil : base + drift * offset + wave
            points.append(JarvisChartPoint(id: day, date: start.addingTimeInterval(offset * 86_400), value: value))
        }
        return points
    }

    // MARK: Messages

    @ViewBuilder private var messages: some View {
        JarvisMessageBubble(text: "Move the dentist to Thursday and remind me the day before.", meta: "09:41")
        JarvisReply(text: "Done. The dentist is now Thursday at 14:00, and you will get a reminder on Wednesday at 18:00.",
                    meta: "Jarvis · 09:41")
        JarvisPanel(isFlush: true) {
            JarvisTaskRow(title: "Renew passport", detail: "Personal", meta: "Thu", priority: .high, onToggle: {},
                          pin: JarvisTaskPinControl(isPinned: true, title: "Unpin task", identifier: "gallery.task.pin") {})
            JarvisDivider()
            JarvisTaskRow(title: "Draft Q1 budget", detail: "Work", meta: "Yesterday", priority: .medium, isLate: true,
                          onToggle: {},
                          pin: JarvisTaskPinControl(isPinned: false, title: "Pin task", identifier: "gallery.task.unpinned") {})
            JarvisDivider()
            JarvisTaskRow(title: "Book flights", meta: "Mon", isDone: true) {}
            JarvisDivider()
            JarvisTaskRow(title: "Forny sygesikringsbevis og send dokumentationen til pensionsselskabet", meta: "Fri",
                          onToggle: {}, isRoomy: true)
        }
        JarvisCountLink(title: "2 decisions", role: .decision, isEmphasised: true) {}
        JarvisCountLink(title: "26 awaiting test", role: .test) {}
        factoryRows
        JarvisToast(text: "Task completed", systemImage: "checkmark", actionTitle: "Undo") {}
        JarvisSkeletonLine(width: 220)
        JarvisSkeletonLine(width: 140)
    }

    // MARK: Factory

    @ViewBuilder private var factoryRows: some View {
        JarvisListGroupHeader(title: "To test", count: 3, tone: .factory(.test), isExpanded: true) {}
        JarvisPanel(isFlush: true) {
            HStack(spacing: 8) {
                JarvisIconTile(systemImage: "iphone")
                JarvisStagePips(count: 4, current: 1, isFailing: true)
            }
            JarvisBreakdownRow(systemImage: "iphone", title: "iPhone", count: 2, share: 1,
                               color: design.palette.info) {}
            JarvisQueueFlow(
                queued: 5,
                stages: [JarvisQueueFlow.Stage(id: "coding", title: "Coding", count: 2),
                         JarvisQueueFlow.Stage(id: "checks", title: "Checks", count: 1, failing: 1)],
                done: 3, doneTitle: "Done 48 h", accessibilityText: "Sample queue")
        }
    }

    // MARK: Composer (Composer card)

    /// The composer in each state, each frozen at one frame: a picture cannot show the motion. The minimised call bar
    /// in the composer's place is captured on Home and Chat with `--screenshot-voice-minimized`.
    @ViewBuilder private var composerStates: some View {
        composerState("Idle", mode: .idle, slot: .voice, preview: .init(seconds: 6))
        composerState("Typing", mode: .caret, text: "Move the planning call to 14:00", slot: .send, isFocused: true,
                      preview: .init(seconds: 1.2, caretX: 250, tempo: 0.6, keyAgo: 0.12))
        composerState("Working, stop", mode: .working, slot: .stop, preview: .init(seconds: 3.1))
        composerState("Send moment", mode: .working, slot: .stop, preview: .init(seconds: 0.25, sendAgo: 0.2))
        composerState("Reduce Motion, focused", mode: .caret, text: "Move the planning call", slot: .send,
                      isFocused: true)
        composerState("Low Power Mode, idle", mode: .idle, slot: .voice)
        JarvisThemeHStack(spacing: .small) {
            JarvisLiveIcon(kind: .wave, isAnimated: false)
            JarvisLiveIcon(kind: .think, isAnimated: false)
            JarvisLiveIcon(kind: .listen, isAnimated: false)
            JarvisLiveIcon(kind: .connect, isAnimated: false)
            Text("Replying, thinking, listening, connecting").font(JarvisFont.font(size: 12))
                .foregroundStyle(design.palette.inkMuted)
        }
    }

    /// One composer: a frozen frame of the lights when `preview` is given, otherwise the still lights of Reduce
    /// Motion (and of Low Power Mode for the idle lap), with the plain focus border when focused.
    private func composerState(_ title: String, mode: ComposerLights.Mode, text: String? = nil,
                               slot: JarvisComposerTrailingButton.Slot, isFocused: Bool = false,
                               preview: JarvisComposerLights.Preview? = nil) -> some View {
        VStack(alignment: .leading, spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
            Text(title).font(JarvisFont.font(size: 12)).foregroundStyle(design.palette.inkFaint)
            HStack(spacing: CGFloat(JarvisDesignTokens.Space.s1)) {
                JarvisComposerMenuButton(title: "Add", systemImage: "plus", identifier: "gallery.composer.plus") {
                    Button("Attach file") {}
                }
                Text(text ?? "Ask Jarvis")
                    .font(JarvisFont.font(size: 15))
                    .foregroundStyle(text == nil ? design.palette.inkFaint : design.palette.ink)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                JarvisComposerTrailingButton(slot: slot, title: title, identifier: "gallery.composer.go") {}
            }
            .padding(CGFloat(JarvisDesignTokens.Space.s1))
            .jarvisComposerGlassSurface(isFocused: isFocused && preview == nil)
            .overlay {
                JarvisComposerLights(mode: mode, isAnimated: preview != nil, driver: JarvisComposerLightsDriver(),
                                     preview: preview)
            }
            .environment(\.jarvisComposerFocused, isFocused)
            .environment(\.jarvisComposerAnimated, false)
        }
    }

    // MARK: Gate and first run (ScreenPhoneFirstRun)

    @ViewBuilder private var gateComponents: some View {
        JarvisPanel(title: "Page text and logo") {
            JarvisThemeVStack(spacing: .small) {
                JarvisBrandMark(isSmall: true)
                JarvisGateText("Jarvis", .title)
                JarvisGateText("What should Jarvis tell you about?", .heading)
                JarvisGateText("You can change this later in Settings.", .body)
                JarvisGateText("Locks again after 30 minutes away.", .small)
            }
            .frame(maxWidth: .infinity)
        }
        JarvisPanel(title: "Large buttons") {
            JarvisLargeButton(title: "Continue") {}
            JarvisLargeButton(title: "Use passcode", role: .plain) {}
            JarvisLargeButton(title: "Not now", role: .text) {}
            JarvisLargeButton(title: "Signing in", isBusy: true) {}
        }
        JarvisPanel(title: "Notes") {
            JarvisNote(title: "Sign-in failed", message: "Jarvis could not sign you in.", isCritical: true)
            JarvisNote(title: "You are signed out", message: "Sign in again to continue.")
        }
        JarvisPanel(title: "Face ID tile") {
            JarvisFaceTile(label: "Face ID").frame(maxWidth: .infinity)
        }
        JarvisPermissionList(items: JarvisFirstRunCopy.kinds)
        JarvisGatePage {
            JarvisGateText("Jarvis is locked", .heading)
        } actions: {
            JarvisLargeButton(title: "Use passcode", role: .plain) {}
        }
        .aspectRatio(0.7, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: JarvisSwiftUITheme.baseline.radius.card, style: .continuous))
    }

    // MARK: States (ScreenPhoneStates)

    private var chips: some View {
        HStack(spacing: 6) {
            ForEach(["All", "Work", "Personal"], id: \.self) { name in
                JarvisChip(title: name, isOn: filter == name) { filter = name }
            }
        }
    }

    @ViewBuilder private var statesEmpty: some View {
        chips
        JarvisGroupHeading(title: "Today", count: 0)
        JarvisPanel {
            JarvisEmptyState(title: "Nothing due today", message: "The next one is “Renew passport” on Thursday.",
                             actionTitle: "New task", actionImage: "plus") {}
        }
        .environment(\.jarvisThemeProfile, JarvisThemeProfile())
        JarvisGroupHeading(title: "Upcoming", count: 3)
        JarvisPanel(isFlush: true) {
            JarvisTaskRow(title: "Renew passport", detail: "Personal", meta: "Thu") {}
            JarvisDivider()
            JarvisTaskRow(title: "Draft Q1 budget", detail: "Work", meta: "Fri") {}
            JarvisDivider()
            JarvisTaskRow(title: "Book flights", detail: "Personal", meta: "Mon") {}
        }
    }

    @ViewBuilder private var statesOffline: some View {
        JarvisStatusBanner(systemImage: "wifi.slash", title: "Offline since 09:12.",
                           message: "Changes are kept on the phone and sent when you are back.")
        JarvisGroupHeading(title: "Today", count: 2)
        JarvisPanel(isFlush: true) {
            JarvisTaskRow(title: "Call the bank", detail: "Personal", meta: "10:00", isNotSent: true) {}
            JarvisDivider()
            JarvisTaskRow(title: "Send the slides", detail: "Work", meta: "14:00") {}
        }
        JarvisToast(text: "Saved on the phone. It is sent when you are online.", systemImage: "arrow.up.circle")
    }

    @ViewBuilder private var statesFailed: some View {
        JarvisStatusBanner(systemImage: "exclamationmark.triangle", title: "Calendar did not sync.",
                           message: "Since 08:30.", isBad: true, actionTitle: "Retry") {}
        JarvisPanel(title: "Health", accessory: { JarvisFreshness(state: .failed, text: "As of Saturday") }) {
            JarvisFailureNotice(title: "Apple Health has not synced since Saturday",
                                message: "Open Health on the phone once to let it send again. The numbers below are from Saturday.",
                                actionTitle: "Try again") {}
            JarvisKpiTile(label: "Steps", systemImage: "figure.walk", value: "6,204").jarvisStale(true)
        }
        JarvisGroupHeading(title: "Upcoming", count: 1)
        JarvisPanel(isFlush: true) {
            JarvisTaskRow(title: "Renew passport", detail: "Personal", meta: "Thu") {}
        }
    }
}
#endif
