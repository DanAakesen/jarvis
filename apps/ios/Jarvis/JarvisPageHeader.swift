import JarvisCore
import SwiftUI

enum JarvisDashboardCardMetrics {
    /// Fallback tint for cards when Appearance has no role override.
    static func defaultTone(_ colorScheme: ColorScheme) -> Color {
        colorScheme == .dark
            ? Color(red: 0.11, green: 0.16, blue: 0.20)
            : Color(red: 0.93, green: 0.95, blue: 0.97)
    }
}

/// The shared page header for every page except Chat, Settings, Voice and Home: a bold title level with the
/// glass action buttons, then one data headline, then one hero card. Pages place `JarvisPageHeader` above the
/// scroller and `JarvisPageHeadline` plus `JarvisPageHeroCard` as the first scrolling content.
/// HIG: Navigation bars, Toolbars, Buttons, Typography (Dynamic Type), Accessibility.
/// API: ScaledMetric, ButtonStyle.glass, Menu, Text concatenation, accessibilityAddTraits(.isHeader).
/// Title bar: the title is leading aligned, bold and about 32 pt (scaling with Dynamic Type and wrapping rather than
/// truncating). It shares a row with glass buttons at standard sizes and gets a full row at accessibility sizes.
/// The sidebar button always closes the action group, as in Chat.
struct JarvisPageHeader<Actions: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize = JarvisSwiftUITheme.baseline.typography.title
    let title: String
    let language: JarvisAppLanguage
    let leading: AnyView?
    let actions: Actions

    init(title: String, language: JarvisAppLanguage, leading: AnyView? = nil, @ViewBuilder actions: () -> Actions) {
        self.title = title
        self.language = language
        self.leading = leading
        self.actions = actions()
    }

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize && !title.isEmpty {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    // Keep the back action first in reading order, while giving the large title its own full row.
                    if let leading {
                        HStack {
                            leading
                            Spacer(minLength: 0)
                        }
                    }
                    titleView
                    HStack {
                        Spacer(minLength: 0)
                        headerActions
                    }
                }
            } else {
                HStack(alignment: .center, spacing: theme.spacing.medium) {
                    // A back button leads pages that sit inside another page; an empty title leaves only the buttons.
                    if let leading { leading }
                    if title.isEmpty {
                        Spacer(minLength: 0)
                    } else {
                        titleView
                    }
                    headerActions
                }
            }
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.top, theme.spacing.small)
        .padding(.bottom, theme.spacing.small)
    }

    private var titleView: some View {
        Text(title)
            .jarvisThemeFont(points: titleSize, weight: .bold)
            .foregroundStyle(JarvisTextTone.primary.style)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("page.title")
    }

    private var headerActions: some View {
        HStack(spacing: theme.spacing.small) {
            actions
            JarvisSidebarMenuButton(language: language)
        }
    }
}

extension JarvisPageHeader where Actions == EmptyView {
    init(title: String, language: JarvisAppLanguage) {
        self.init(title: title, language: language) { EmptyView() }
    }
}

private struct JarvisPageHeaderModifier<Header: View>: ViewModifier {
    let header: Header

    func body(content: Content) -> some View {
        // Insets keep the first/last row reachable while the scroller still draws
        // behind the floating controls. A clipped VStack creates an opaque-looking band.
        // safeAreaBar also extends the native soft edge through the custom header.
        content.safeAreaBar(edge: .top, spacing: 0) { header }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .scrollEdgeEffectHidden(false, for: .top)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .toolbarBackgroundVisibility(.hidden, for: .navigationBar, .bottomBar)
    }
}

extension View {
    /// Transparent floating header; content scrolls underneath with resting safe-area clearance.
    func jarvisPageHeader<Header: View>(@ViewBuilder _ header: () -> Header) -> some View {
        modifier(JarvisPageHeaderModifier(header: header()))
    }

    /// The common top-level page chrome. Apply before footer insets so the screen keeps ownership of footer order.
    func jarvisPageChrome<Actions: View>(
        title: String?,
        language: JarvisAppLanguage,
        leading: AnyView? = nil,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        JarvisPageChromeScaffold(
            header: {
                if let title {
                    JarvisPageHeader(title: title, language: language, leading: leading) { actions() }
                }
            },
            content: { self }
        )
    }

    /// Floating controls inset the scroll content without clipping it at the footer boundary.
    func jarvisPageFooter<Footer: View>(@ViewBuilder _ footer: () -> Footer) -> some View {
        self.safeAreaInset(edge: .bottom, spacing: 0, content: footer)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .toolbarBackgroundVisibility(.hidden, for: .bottomBar)
    }
}

/// A custom page body after its shared header has been attached, so a page scaffold can retain modifier order.
struct JarvisPageHeaderContent<Header: View, Content: View>: View {
    let header: Header
    let content: Content

    var body: some View {
        content.jarvisPageHeader { header }
    }
}

/// Shared page composition for custom page bodies. It owns the floating header, optional docked footer and ambient
/// page background while the screen keeps its own scroll, list, search and navigation state.
struct JarvisPageChromeScaffold<Header: View, Content: View, Decorated: View, Footer: View>: View {
    private let header: Header
    private let content: Content
    private let decorate: (JarvisPageHeaderContent<Header, Content>) -> Decorated
    private let footer: Footer
    private let activity: JarvisOrbActivity
    private let hidesNavigationBar: Bool

    init(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content,
        decorate: @escaping (JarvisPageHeaderContent<Header, Content>) -> Decorated,
        @ViewBuilder footer: () -> Footer
    ) {
        self.activity = activity
        self.hidesNavigationBar = hidesNavigationBar
        self.header = header()
        self.content = content()
        self.decorate = decorate
        self.footer = footer()
    }

    @ViewBuilder private func navigationBarVisibility<PageBody: View>(_ content: PageBody) -> some View {
        if hidesNavigationBar {
            content.toolbar(.hidden, for: .navigationBar)
        } else {
            content
        }
    }

    @ViewBuilder var body: some View {
        let decoratedContent = decorate(JarvisPageHeaderContent(header: header, content: content))
        if Footer.self == EmptyView.self {
            navigationBarVisibility(decoratedContent.jarvisPageBackground(activity: activity))
        } else {
            navigationBarVisibility(
                decoratedContent
                    .jarvisPageFooter { footer }
                    .jarvisPageBackground(activity: activity)
            )
        }
    }
}

extension JarvisPageChromeScaffold where Footer == EmptyView {
    init(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content,
        decorate: @escaping (JarvisPageHeaderContent<Header, Content>) -> Decorated
    ) {
        self.activity = activity
        self.hidesNavigationBar = hidesNavigationBar
        self.header = header()
        self.content = content()
        self.decorate = decorate
        footer = EmptyView()
    }
}

extension JarvisPageChromeScaffold where Footer == EmptyView, Decorated == JarvisPageHeaderContent<Header, Content> {
    init(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            activity: activity, hidesNavigationBar: hidesNavigationBar,
            header: header, content: content, decorate: { $0 }
        )
    }
}

/// The page's one headline, written from real data. Key words are orange. Loading and error states pass no
/// phrase, so only the title shows.
struct JarvisPageHeadline: View {
    let phrase: JarvisPagePhrase

    private var text: Text {
        phrase.segments.reduce(Text("")) { partial, segment in
            partial + Text(segment.text)
                .foregroundStyle(segment.isKey ? JarvisPalette.shared.primaryColor : Color.primary)
                .fontWeight(segment.isKey ? .bold : .regular)
        }
    }

    var body: some View {
        text
            .font(.title2)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(phrase.plainText)
            .accessibilityIdentifier("page.headline")
    }
}

/// A section heading outside its content surface, with an optional trailing action.
/// The accessory stays a real control and the heading remains a VoiceOver heading at every text size.
struct JarvisSectionHeadline<Accessory: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let count: Int?
    let accessory: Accessory

    init(_ title: String, count: Int? = nil, @ViewBuilder accessory: () -> Accessory) {
        self.title = title
        self.count = count
        self.accessory = accessory()
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.medium) {
            Text(title)
                .font(.title3.weight(.bold))
                // Keep section headings strong, including inside native List headers.
                .foregroundStyle(Color.primary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            if let count {
                Text(count, format: .number)
                    .font(.body)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            Spacer(minLength: 0)
            accessory
        }
        .padding(.horizontal, theme.spacing.xSmall)
        .padding(.top, theme.spacing.medium)
    }
}

extension JarvisSectionHeadline where Accessory == EmptyView {
    init(_ title: String, count: Int? = nil) {
        self.init(title, count: count) { EmptyView() }
    }
}

/// Shared spacing and structural separation for rows inside a grouped surface.
/// The caller owns the row's content and action; this modifier never adds a nested button.
private struct JarvisListRow: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let separator: Bool

    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.listRowVertical)
            .overlay(alignment: .bottom) {
                if separator { Divider() }
            }
    }
}

extension View {
    func jarvisListRow(separator: Bool = true) -> some View {
        modifier(JarvisListRow(separator: separator))
    }
}

extension View {
    /// The one row surface: the clear glass of the glass buttons, in the row's own corner pattern. Every list row in
    /// the app takes its background from here (`JarvisRowGroup`, `jarvisLazyRowSurface`, task and agenda rows and the
    /// native lists), so a change to this look changes every list.
    func jarvisRowSurface<S: Shape>(_ shape: S) -> some View {
        clipShape(shape).jarvisGlassSurface(in: shape)
    }

    func jarvisRoundedRowSurface() -> some View {
        modifier(JarvisRoundedRowSurface())
    }
}

private struct JarvisRoundedRowSurface: ViewModifier {
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
        content.clipShape(shape).jarvisGlassSurface(in: shape)
    }
}

struct JarvisRowGroup<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0, content: content)
            .jarvisRowSurface(RoundedRectangle(cornerRadius: theme.radius.surface))
    }
}

/// Titles share the card's top/leading inset. Period controls align to its trailing
/// edge, moving below the title at accessibility sizes without shrinking labels.
struct JarvisHeroHeader<Accessory: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let accessory: Accessory

    init(_ title: String, @ViewBuilder accessory: () -> Accessory) {
        self.title = title
        self.accessory = accessory()
    }

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                heading
                accessory.frame(maxWidth: .infinity, alignment: .trailing)
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .center, spacing: theme.spacing.small) {
                    heading.fixedSize()
                    Spacer(minLength: 0)
                    accessory.fixedSize(horizontal: true, vertical: false)
                }
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    heading
                    accessory.frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
        }
    }

    private var heading: some View {
        Text(title)
            .font(.title3.weight(.semibold))
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("hero.title")
    }
}

/// Role colours can vary; all material intensities come from the shared renderer.
struct JarvisDashboardCardFill<S: Shape>: View {
    let shape: S
    var horizontal = false
    @Environment(\.jarvisCardRole) private var role
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let tone = JarvisSurfacePalette.shared.color(role, inherit: "card") ?? JarvisDashboardCardMetrics.defaultTone(colorScheme)
        JarvisMaterialSurface(in: shape, style: horizontal ? .joinedRow : .card, tint: tone,
                              solid: colorScheme == .dark ? theme.material.darkSolidFallback : theme.material.lightSolidFallback)
    }
}

private struct JarvisDashboardSurface: ViewModifier {
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        content.jarvisSwipeAwareBackground {
            JarvisDashboardCardFill(shape: RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous))
        }
    }
}

extension View {
    func jarvisDashboardSurface() -> some View {
        modifier(JarvisDashboardSurface())
    }
}

/// The one hero component under the headline.
struct JarvisPageHeroCard<Accessory: View, Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let accessory: Accessory
    let content: Content
    private var fillsHeight = false

    /// Stretches the card to the height its parent offers, so cards in a carousel share one height.
    func fillingHeight(_ fills: Bool = true) -> Self {
        var copy = self
        copy.fillsHeight = fills
        return copy
    }

    init(title: String, @ViewBuilder accessory: () -> Accessory, @ViewBuilder content: () -> Content) {
        self.title = title
        self.accessory = accessory()
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            if !title.isEmpty {
                JarvisHeroHeader(title) { accessory }
            }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: fillsHeight ? .infinity : nil, alignment: .topLeading)
        .padding(theme.spacing.large)
        .jarvisDashboardSurface()
        .accessibilityElement(children: .contain)
    }

}

extension JarvisPageHeroCard where Accessory == EmptyView {
    init(title: String, @ViewBuilder content: () -> Content) {
        self.init(title: title, accessory: { EmptyView() }, content: content)
    }
}

struct JarvisPageStat: Identifiable {
    let id: String
    let value: Int?
    let label: String
    let systemImage: String
    var tint: Color = .secondary
    var formattedValue: String?
    var isLoading = true
}

/// Counts in a row that wraps at large Dynamic Type sizes. Each stat reads as one element.
struct JarvisPageStatGrid: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    let stats: [JarvisPageStat]
    let language: JarvisAppLanguage

    var body: some View {
        LazyVGrid(
            columns: Array(repeating: GridItem(.flexible(), spacing: theme.spacing.medium, alignment: .topLeading),
                           count: dynamicTypeSize.isAccessibilitySize ? 1 : max(1, min(stats.count, 4))),
            alignment: .leading,
            spacing: theme.spacing.medium
        ) {
            ForEach(stats) { stat in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: theme.spacing.small / 2) {
                        if let value = stat.value {
                            Text(stat.formattedValue ?? JarvisNumberFormat.compact(value, language: language))
                                .font(.title.weight(.bold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                                .monospacedDigit()
                        } else if stat.isLoading {
                            JarvisLoadingView(title: jarvisInsightsText(.loading, language), size: .inline)
                        } else {
                            Text("—").font(.title.weight(.bold))
                        }
                        Spacer(minLength: theme.spacing.small)
                        Image(systemName: stat.systemImage)
                            .font(.subheadline)
                            .foregroundStyle((stat.value ?? 0) > 0 ? stat.tint : Color.secondary)
                            .accessibilityHidden(true)
                    }
                    Text(stat.label)
                        .font(.caption)
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(stat.label), \(stat.formattedValue ?? stat.value.map { $0.formatted(.number.locale(language.locale)) } ?? jarvisInsightsText(stat.isLoading ? .loading : .unavailable, language))")
            }
        }
    }
}

enum JarvisPageContainer {
    case scroll
    case list
    case form
}

/// A shared page recipe with scroll, native list and native form containers. It owns the shared title and page
/// chrome; callers supply page content and retain their own selection, refresh and navigation decisions.
struct JarvisPageScaffold<Actions: View, Headline: View, Hero: View, Sections: View>: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String?
    let language: JarvisAppLanguage
    let actions: Actions
    let headline: Headline
    let hero: Hero
    let sections: Sections
    var container: JarvisPageContainer = .scroll
    var leading: AnyView? = nil
    var scrollIdentifier: String? = nil
    var refresh: (() async -> Void)? = nil

    init(
        title: String?,
        language: JarvisAppLanguage,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder headline: () -> Headline,
        @ViewBuilder hero: () -> Hero,
        @ViewBuilder sections: () -> Sections,
        container: JarvisPageContainer = .scroll,
        leading: AnyView? = nil,
        scrollIdentifier: String? = nil,
        refresh: (() async -> Void)? = nil
    ) {
        self.title = title
        self.language = language
        self.actions = actions()
        self.headline = headline()
        self.hero = hero()
        self.sections = sections()
        self.container = container
        self.leading = leading
        self.scrollIdentifier = scrollIdentifier
        self.refresh = refresh
    }

    @ViewBuilder private var pageContainer: some View {
        switch container {
        case .scroll:
            identified(refreshable(ScrollView { contentStack }))
        case .list:
            identified(refreshable(JarvisList(head: { listHeader }, content: { sections })))
        case .form:
            identified(refreshable(JarvisForm {
                headline
                hero
                sections
            }))
        }
    }

    private var contentStack: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            headline
            hero
            sections
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.top, title == nil ? theme.spacing.medium : 0)
        .padding(.bottom, theme.spacing.medium)
    }

    private var listHeader: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            headline
            hero
        }
        .padding(.horizontal, theme.spacing.large)
        .padding(.top, theme.spacing.medium)
        .padding(.bottom, theme.spacing.medium)
    }

    @ViewBuilder private func refreshable<Content: View>(_ content: Content) -> some View {
        if let refresh {
            content.refreshable { await refresh() }
        } else {
            content
        }
    }

    @ViewBuilder private func identified<Content: View>(_ content: Content) -> some View {
        if let scrollIdentifier {
            content.accessibilityIdentifier(scrollIdentifier)
        } else {
            content
        }
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                if let title {
                    JarvisPageHeader(title: title, language: language, leading: leading) { actions }
                }
            },
            content: { pageContainer }
        )
    }
}

/// Shared recipe for top-level pages whose content is a native scrolling stack. The caller keeps its existing
/// content hierarchy and owns refresh behavior, selection and navigation; this recipe owns the common title,
/// safe-area header, page background and navigation-bar treatment.
struct JarvisScrollPageScaffold<Actions: View, Content: View>: View {
    let title: String
    let language: JarvisAppLanguage
    let leading: AnyView?
    let scrollIdentifier: String?
    let actions: Actions
    let content: Content
    let refresh: (() async -> Void)?

    init(
        title: String,
        language: JarvisAppLanguage,
        leading: AnyView? = nil,
        scrollIdentifier: String? = nil,
        refresh: (() async -> Void)? = nil,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.language = language
        self.leading = leading
        self.scrollIdentifier = scrollIdentifier
        self.refresh = refresh
        self.actions = actions()
        self.content = content()
    }

    @ViewBuilder private var scrollView: some View {
        if let refresh {
            ScrollView { content }
                .refreshable { await refresh() }
        } else {
            ScrollView { content }
        }
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                JarvisPageHeader(title: title, language: language, leading: leading) { actions }
            },
            content: {
                Group {
                    if let scrollIdentifier {
                        scrollView.accessibilityIdentifier(scrollIdentifier)
                    } else {
                        scrollView
                    }
                }
            }
        )
    }
}

/// A legacy full-page placeholder for previews; live screens keep their static structure outside loading content.
/// One localized announcement replaces decorative shapes for VoiceOver. The shared shimmer stops
/// offscreen, in the background and with Reduce Motion; loading never delays real content.
struct JarvisPageLoadingView: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    var identifier = "page.loading"
    @ScaledMetric(relativeTo: .body) private var lineHeight = JarvisSwiftUITheme.baseline.size.skeletonLineHeight

    private var forceReducedMotionForFixture: Bool {
        #if DEBUG && targetEnvironment(simulator)
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--ui-test-navigation"), arguments.contains("--ui-test-loading-reduced-motion") {
            return true
        }
        #endif
        return false
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            line()
            line().frame(maxWidth: theme.size.statMinimumWidth * 3)
            RoundedRectangle(cornerRadius: theme.radius.surface)
                .fill(.secondary.opacity(0.12))
                .frame(height: theme.size.skeletonHeroHeight)
            line().frame(maxWidth: theme.size.statMinimumWidth * 2)
                .padding(.top, theme.spacing.medium)
            JarvisRowGroup {
                ForEach(0..<3, id: \.self) { _ in
                    VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
                        line()
                        line().frame(maxWidth: theme.size.statMinimumWidth * 2)
                    }
                    .jarvisListRow()
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityIdentifier(identifier)
    }

    private func line() -> some View {
        RoundedRectangle(cornerRadius: theme.radius.tiny)
            .fill(.secondary.opacity(0.16))
            .frame(height: lineHeight)
            .modifier(JarvisLoadingShimmer(forceReducedMotion: forceReducedMotionForFixture))
    }
}

/// A quiet travelling highlight confined to each text placeholder. Never apply to a card or page surface.
private struct JarvisLoadingShimmer: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    var forceReducedMotion = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.layoutDirection) private var layoutDirection
    @State private var visible = false

    func body(content: Content) -> some View {
        content.overlay {
                if visible && scenePhase == .active && !reduceMotion && theme.motion.scale > 0 && !forceReducedMotion {
                TimelineView(.animation(minimumInterval: 1.0 / 30)) { timeline in
                    GeometryReader { geometry in
                        let duration = 2.4 / theme.motion.scale
                        let phase = timeline.date.timeIntervalSinceReferenceDate
                            .truncatingRemainder(dividingBy: duration) / duration
                        let travel = layoutDirection == .rightToLeft ? 1 - phase : phase
                        LinearGradient(colors: [.clear, .primary.opacity(0.14), .clear],
                                       startPoint: .leading, endPoint: .trailing)
                            .jarvisThemeFrame(width: geometry.size.width * 0.35)
                            .offset(x: geometry.size.width * (travel * 1.35 - 0.35))
                    }
                }
                .clipShape(RoundedRectangle(cornerRadius: theme.radius.tiny))
                .accessibilityHidden(true)
            }
        }
        .onAppear { visible = true }
        .onDisappear { visible = false }
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
    }
}


/// The existing row-group surface, split per row so a LazyVStack can bound the
/// rendered/accessibility tree. This does not alter page header/footer chrome.
private struct JarvisLazyRowSurface: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    let first: Bool
    let last: Bool

    func body(content: Content) -> some View {
        let radius = theme.radius.surface
        let shape = UnevenRoundedRectangle(
            topLeadingRadius: first ? radius : 0,
            bottomLeadingRadius: last ? radius : 0,
            bottomTrailingRadius: last ? radius : 0,
            topTrailingRadius: first ? radius : 0
        )
        content.jarvisRowSurface(shape)
    }
}

extension View {
    func jarvisLazyRowSurface(first: Bool, last: Bool) -> some View {
        modifier(JarvisLazyRowSurface(first: first, last: last))
    }
}


/// A disclosure inside an existing card shares its surface and spans the available touch width.
struct JarvisDashboardDisclosure: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let expanded: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            JarvisThemeHStack(spacing: .compact) {
                Text(title)
                JarvisIcon(expanded ? .chevronUp : .chevronDown).font(.caption2)
            }
            .font(.footnote.weight(.semibold))
            .foregroundStyle(JarvisPalette.shared.primaryColor)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .overlay(alignment: .top) { Divider().allowsHitTesting(false) }
    }
}
