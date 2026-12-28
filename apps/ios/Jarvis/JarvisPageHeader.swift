import JarvisCore
import SwiftUI

enum JarvisDashboardCardMetrics {
    /// Fallback tint for cards: the design's surface.
    static func defaultTone(_ colorScheme: ColorScheme) -> Color {
        JarvisDesignPalette.current.surface
    }
}

/// Where a page header is drawn. On iPhone nothing to press sits at the top: the header at the top shows the title
/// and passive information, and the back button and actions of the same header move into a floating bar at the
/// bottom, within thumb reach. `.inline` draws everything in one row (previews and the gallery).
enum JarvisHeaderSlot: Sendable {
    case top, bottom, inline
}

private struct JarvisHeaderSlotKey: EnvironmentKey {
    static let defaultValue = JarvisHeaderSlot.inline
}

extension EnvironmentValues {
    var jarvisHeaderSlot: JarvisHeaderSlot {
        get { self[JarvisHeaderSlotKey.self] }
        set { self[JarvisHeaderSlotKey.self] = newValue }
    }
}

/// Shows its content only in the top header slot: passive information placed in a page header beside
/// `JarvisPageHeader` (a notice, a status line) so it is not drawn again in the bottom floating bar.
struct JarvisHeaderInfo<Content: View>: View {
    @Environment(\.jarvisHeaderSlot) private var slot
    @ViewBuilder let content: () -> Content

    var body: some View {
        if slot != .bottom { content() }
    }
}

/// The shared page header (the design's phone page header): the title in 20 pt semibold, left-aligned, with passive
/// information only. Its `leading` (a back button) and `actions` are drawn in the page's floating bar at the bottom
/// (`jarvisPageHeader` places the header in both slots).
struct JarvisPageHeader<Actions: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisSearchPlacement) private var searchPlacement
    let title: String
    let language: JarvisAppLanguage
    let leading: AnyView?
    let info: AnyView?
    let topAction: AnyView?
    let actions: Actions
    /// Passive text right after the title, such as Mail's unread count.
    var beside: String?

    init(
        title: String,
        language: JarvisAppLanguage,
        leading: AnyView? = nil,
        info: AnyView? = nil,
        topAction: AnyView? = nil,
        @ViewBuilder actions: () -> Actions
    ) {
        self.title = title
        self.language = language
        self.leading = leading
        self.info = info
        self.topAction = topAction
        self.actions = actions()
    }

    private var hasControls: Bool { leading != nil || Actions.self != EmptyView.self }

    var body: some View {
        switch slot {
        case .top:
            // Home and Chat keep one magnifier beside the title. Home adds one Edit button beside it (#2689);
            // nothing else to press sits at the top.
            if !title.isEmpty || info != nil || searchPlacement == .header {
                HStack(alignment: .center, spacing: theme.spacing.small) {
                    if title.isEmpty { Spacer(minLength: 0) } else { titleView }
                    if let info { info }
                    if let topAction { topAction }
                    if searchPlacement == .header { JarvisHeaderSearchButton() }
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.vertical, theme.spacing.small)
            }
        case .bottom:
            // Pages that are not rebuilt yet keep their own docks, so a bar appears only for header actions;
            // Search joins it there. Each page's own floating bar carries Search once the page is rebuilt.
            if hasControls {
                JarvisFloatingBar(isHug: true) {
                    if let leading { leading }
                    actions
                }
                .padding(.bottom, theme.spacing.small)
            }
        case .inline:
            HStack(alignment: .center, spacing: theme.spacing.medium) {
                if let leading { leading }
                if title.isEmpty { Spacer(minLength: 0) } else { titleView }
                if let info { info }
                if let topAction { topAction }
                actions
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.vertical, theme.spacing.small)
        }
    }

    private var titleView: some View {
        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
            Text(title)
                .jarvisType(.title)
                .foregroundStyle(design.palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("page.title")
            if let beside {
                Text(beside)
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .lineLimit(1)
                    .accessibilityIdentifier("page.beside")
            }
        }
        .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget, alignment: .leading)
    }

    /// The same header with passive text right after its title.
    func beside(_ text: String?) -> Self {
        var header = self
        header.beside = text
        return header
    }
}

extension JarvisPageHeader where Actions == EmptyView {
    init(title: String, language: JarvisAppLanguage) {
        self.init(title: title, language: language) { EmptyView() }
    }

    init<Info: View>(title: String, language: JarvisAppLanguage, @ViewBuilder info: () -> Info) {
        self.init(title: title, language: language, info: AnyView(info())) { EmptyView() }
    }
}

/// The header is stored type-erased, so a page that attaches it does not carry the header's view type in its own
/// body type (#2454: deeply nested page body types overflowed the iPhone main thread's stack when a page opened).
private struct JarvisPageHeaderModifier: ViewModifier {
    let header: AnyView

    func body(content: Content) -> some View {
        // The title and passive information at the top; the same header's back button and actions in a floating
        // bar at the bottom. Insets keep the first and last rows reachable while the scroller draws behind both.
        content
            .safeAreaBar(edge: .top, spacing: 0) { header.environment(\.jarvisHeaderSlot, .top) }
            .jarvisFloatingFooter { header.environment(\.jarvisHeaderSlot, .bottom) }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .scrollEdgeEffectHidden(false, for: .top)
            .scrollEdgeEffectHidden(true, for: .bottom)
            .toolbarBackgroundVisibility(.hidden, for: .navigationBar, .bottomBar)
    }
}

extension View {
    /// Transparent floating header; content scrolls underneath with resting safe-area clearance.
    func jarvisPageHeader<Header: View>(@ViewBuilder _ header: () -> Header) -> some View {
        jarvisPageHeader(erased: header().jarvisTypeBoundary())
    }

    /// Attaches an already type-erased floating header without introducing a second `AnyView` boundary (#2454).
    func jarvisPageHeader(erased header: AnyView) -> some View {
        modifier(JarvisPageHeaderModifier(header: header))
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

    /// Floating controls inset the scroll content without clipping it at the footer boundary, over the shared bottom
    /// backdrop (`jarvisFloatingFooter`).
    func jarvisPageFooter<Footer: View>(@ViewBuilder _ footer: () -> Footer) -> some View {
        self.jarvisFloatingFooter(footer)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .toolbarBackgroundVisibility(.hidden, for: .bottomBar)
    }
}

/// A custom page body after its shared header has been attached, so a page scaffold can retain modifier order.
struct JarvisPageHeaderContent: View {
    let header: AnyView
    let content: AnyView

    var body: some View {
        // The header is already erased by the scaffold; attach it as it is rather than erase it a second time.
        content.modifier(JarvisPageHeaderModifier(header: header))
    }
}

extension View {
    /// Ends a section's view type here (#2454). SwiftUI's view types nest every builder, branch and modifier of a body
    /// into one generic type, and on the phone the Swift runtime overflowed the main thread's stack while building such
    /// a type for a large page or form (Notes, Proactive, an opened calendar event). A section behind this boundary is
    /// built as its own, smaller type when it is drawn. Use it at section boundaries of a large body, never per row of
    /// a list: type erasure costs SwiftUI its structural diffing inside the section.
    func jarvisTypeBoundary() -> AnyView {
        #if targetEnvironment(simulator)
        JarvisViewTypeProbe.note(Self.self)
        #endif
        return AnyView(self)
    }
}

/// Shared page composition for custom page bodies. It owns the floating header, optional docked footer and ambient
/// page background while the screen keeps its own scroll, list, search and navigation state.
///
/// The scaffold is not generic: it erases the page's header, content and footer when it is made. A page's body type
/// therefore ends at the scaffold, and the content's own type is resolved on its own when it is first drawn, instead
/// of nesting inside the page's modifier chain and the scaffold's layers (#2454: Notes, Proactive and Usage overflowed
/// the iPhone main thread's 1 MB stack while the Swift runtime resolved their nested body types).
struct JarvisPageChromeScaffold: View {
    private let decorated: AnyView
    private let footer: AnyView?
    private let activity: JarvisOrbActivity
    private let hidesNavigationBar: Bool

    init<Header: View, Content: View, Decorated: View, Footer: View>(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content,
        decorate: (JarvisPageHeaderContent) -> Decorated,
        @ViewBuilder footer: () -> Footer
    ) {
        self.activity = activity
        self.hidesNavigationBar = hidesNavigationBar
        decorated = decorate(
            JarvisPageHeaderContent(header: header().jarvisTypeBoundary(), content: content().jarvisTypeBoundary())
        ).jarvisTypeBoundary()
        self.footer = Footer.self == EmptyView.self ? nil : footer().jarvisTypeBoundary()
    }

    init<Header: View, Content: View, Decorated: View>(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content,
        decorate: (JarvisPageHeaderContent) -> Decorated
    ) {
        self.init(
            activity: activity, hidesNavigationBar: hidesNavigationBar,
            header: header, content: content, decorate: decorate, footer: { EmptyView() }
        )
    }

    init<Header: View, Content: View>(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            activity: activity, hidesNavigationBar: hidesNavigationBar,
            header: header, content: content, decorate: { $0 }, footer: { EmptyView() }
        )
    }

    init<Header: View, Content: View, Footer: View>(
        activity: JarvisOrbActivity = .calm,
        hidesNavigationBar: Bool = true,
        @ViewBuilder header: () -> Header,
        @ViewBuilder content: () -> Content,
        @ViewBuilder footer: () -> Footer
    ) {
        self.init(
            activity: activity, hidesNavigationBar: hidesNavigationBar,
            header: header, content: content, decorate: { $0 }, footer: footer
        )
    }

    @ViewBuilder private func navigationBarVisibility<PageBody: View>(_ content: PageBody) -> some View {
        if hidesNavigationBar {
            content.toolbar(.hidden, for: .navigationBar)
        } else {
            content
        }
    }

    @ViewBuilder var body: some View {
        if let footer {
            navigationBarVisibility(
                decorated
                    .jarvisPageFooter { footer }
                    .jarvisPageBackground(activity: activity)
            )
        } else {
            navigationBarVisibility(decorated.jarvisPageBackground(activity: activity))
        }
    }
}

/// The page's one headline, written from real data. Key words are orange. Loading and error states pass no
/// phrase, so only the title shows.
struct JarvisPageHeadline: View {
    let phrase: JarvisPagePhrase

    @Environment(\.jarvisDesign) private var design

    private var text: Text {
        phrase.segments.reduce(Text("")) { partial, segment in
            partial + Text(segment.text)
                .foregroundStyle(segment.isKey ? design.palette.accentInk : design.palette.ink)
                .font(JarvisFont.font(size: 18, weight: segment.isKey ? .semibold : .regular, relativeTo: .title3))
        }
    }

    var body: some View {
        text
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

    @Environment(\.jarvisDesign) private var design

    var body: some View {
        HStack(alignment: .center, spacing: theme.spacing.small) {
            JarvisSectionTitle(title: title)
            if let count {
                JarvisCount(count)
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
                if separator { JarvisDivider() }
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
        let shape = RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous)
        content.clipShape(shape).jarvisGlassSurface(in: shape)
    }
}

struct JarvisRowGroup<Content: View>: View {
    @Environment(\.jarvisTheme) private var theme
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(spacing: 0, content: content)
            .jarvisRowSurface(RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
    }
}

/// Titles share the card's top/leading inset. Period controls align to its trailing
/// edge, moving below the title at accessibility sizes without shrinking labels.
struct JarvisHeroHeader<Accessory: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.jarvisDesign) private var design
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
            .jarvisType(.subheading)
            .foregroundStyle(design.palette.ink)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("hero.title")
    }
}

/// The card surface: the design's panel (surface, hairline, card shadow and the corner glow of Appearance).
struct JarvisDashboardCardFill<S: Shape>: View {
    let shape: S
    var horizontal = false

    var body: some View {
        JarvisPanelBackground(shape: shape, showsGlow: !horizontal)
    }
}

private struct JarvisDashboardSurface: ViewModifier {
    @Environment(\.jarvisTheme) private var theme

    func body(content: Content) -> some View {
        content.jarvisSwipeAwareBackground {
            JarvisDashboardCardFill(shape: RoundedRectangle(cornerRadius: theme.radius.card, style: .continuous))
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
                                .jarvisType(.numLG)
                                .lineLimit(1)
                                .minimumScaleFactor(0.7)
                                .monospacedDigit()
                        } else if stat.isLoading {
                            // The loading rule (#2424): a stat tile's value is a shaped placeholder, not dots.
                            JarvisSkeletonLine(width: theme.size.statMinimumWidth * 0.6, height: theme.size.skeletonLineHeight * 1.6)
                        } else {
                            Text("—").jarvisType(.numLG)
                        }
                        Spacer(minLength: theme.spacing.small)
                        Image(systemName: stat.systemImage)
                            .font(JarvisFont.font(.bodySmall))
                            .foregroundStyle((stat.value ?? 0) > 0 ? stat.tint : Color.secondary)
                            .accessibilityHidden(true)
                    }
                    Text(stat.label)
                        .jarvisType(.caption)
                        .foregroundStyle(JarvisDesignPalette.current.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(stat.label), \(stat.formattedValue ?? stat.value.map { $0.formatted(.number.locale(language.locale)) } ?? jarvisInsightsText(stat.isLoading ? .loading : .unavailable, language))")
            }
        }
    }
}

/// The one page scaffold: a transparent top bar with the bold left-aligned title level with trailing glass actions
/// (`JarvisPageHeader`), then a data-phrase headline slot, a hero slot and a sections slot, on the shared ambient
/// background. Without a title (Home) there is no top bar and the headline sits at the very top. Chat, Settings and
/// Voice keep their own patterns. HIG: Navigation bars, Toolbars, Layout. API: ScrollView, ViewBuilder.
/// Not generic, like `JarvisPageChromeScaffold` (#2454): its slots are erased when it is made.
struct JarvisPageScaffold: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String?
    private let header: AnyView?
    private let headline: AnyView
    private let hero: AnyView
    private let sections: AnyView

    init<Actions: View, Headline: View, Hero: View, Sections: View>(
        title: String?,
        language: JarvisAppLanguage,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder headline: () -> Headline,
        @ViewBuilder hero: () -> Hero,
        @ViewBuilder sections: () -> Sections
    ) {
        self.title = title
        let actions = actions()
        header = title.map { title in AnyView(JarvisPageHeader(title: title, language: language) { actions }) }
        self.headline = headline().jarvisTypeBoundary()
        self.hero = hero().jarvisTypeBoundary()
        self.sections = sections().jarvisTypeBoundary()
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                if let header { header }
            },
            content: {
                ScrollView {
                    VStack(alignment: .leading, spacing: theme.spacing.medium) {
                        headline
                        hero
                        sections
                    }
                    .padding(.horizontal, theme.spacing.large)
                    .padding(.top, title == nil ? theme.spacing.medium : 0)
                    .padding(.bottom, theme.spacing.medium)
                }
            }
        )
    }
}

/// Shared recipe for top-level pages whose content is a native scrolling stack. The caller keeps its existing
/// content hierarchy and owns refresh behavior, selection and navigation; this recipe owns the common title,
/// safe-area header, page background and navigation-bar treatment.
///
/// Not generic, like `JarvisPageChromeScaffold` (#2454): its header and content are erased when it is made.
struct JarvisScrollPageScaffold: View {
    private let header: AnyView
    private let scrollIdentifier: String?
    private let content: AnyView
    private let refresh: (() async -> Void)?

    init<Actions: View, Content: View>(
        title: String,
        language: JarvisAppLanguage,
        leading: AnyView? = nil,
        scrollIdentifier: String? = nil,
        refresh: (() async -> Void)? = nil,
        @ViewBuilder actions: () -> Actions,
        @ViewBuilder content: () -> Content
    ) {
        let actions = actions()
        header = AnyView(JarvisPageHeader(title: title, language: language, leading: leading) { actions })
        self.scrollIdentifier = scrollIdentifier
        self.refresh = refresh
        self.content = content().jarvisTypeBoundary()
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
            header: { header },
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
            RoundedRectangle(cornerRadius: theme.radius.card)
                .fill(JarvisDesignPalette.current.track)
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
            .fill(JarvisDesignPalette.current.track)
            .frame(height: lineHeight)
            .modifier(JarvisLoadingShimmer(forceReducedMotion: forceReducedMotionForFixture))
    }
}

/// The loading rule's quiet pulse (#2424) on each text placeholder. Never apply to a card or page surface.
private struct JarvisLoadingShimmer: ViewModifier {
    @Environment(\.jarvisTheme) private var theme
    var forceReducedMotion = false
    /// Scrolled out of sight pauses the pulse; `JarvisBreathing` pauses it offscreen, in the background and with
    /// Reduce Motion.
    @State private var visible = true

    func body(content: Content) -> some View {
        content.jarvisBreathing(forceStill: forceReducedMotion || !visible)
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
        let radius = theme.radius.card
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
                JarvisIcon(expanded ? .chevronUp : .chevronDown).font(JarvisFont.font(.micro))
            }
            .font(JarvisFont.font(size: 12, weight: .medium))
            .foregroundStyle(JarvisDesignPalette.current.inkMuted)
            .frame(maxWidth: .infinity, minHeight: theme.size.touchTarget)
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
        .overlay(alignment: .top) { JarvisDivider().allowsHitTesting(false) }
    }
}

/// A pushed page whose body is its own list or form (#2436): the title on the shared page header, and Back plus the
/// page's own action (Save, Request) in the floating bar at the bottom, as on `JarvisSettingsPage`. The system
/// navigation bar stays hidden, so nothing to press sits at the top of the page.
///
/// Not generic (#2454): the page's actions are erased, so they do not add to the pushed page's body type.
struct JarvisPushedPageChrome: ViewModifier {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let backTitle: String
    let backIdentifier: String
    let actions: AnyView?

    func body(content: Content) -> some View {
        content
            .jarvisPageHeader {
                if let actions {
                    JarvisPageHeader(title: title, language: .default, leading: back) { actions }
                } else {
                    JarvisPageHeader(title: title, language: .default, leading: back) { EmptyView() }
                }
            }
            .jarvisSwipeBack()
            .toolbar(.hidden, for: .navigationBar)
            .navigationBarBackButtonHidden()
    }

    private var back: AnyView {
        AnyView(JarvisIconButton(title: backTitle, systemImage: "chevron.left", identifier: backIdentifier) { dismiss() })
    }
}

extension View {
    /// Pushed-page chrome with the page's own actions in the floating bar beside Back.
    func jarvisPushedPage<Actions: View>(
        title: String, backTitle: String = "Back", backIdentifier: String = "settings.back",
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        modifier(JarvisPushedPageChrome(title: title, backTitle: backTitle, backIdentifier: backIdentifier,
                                        actions: Actions.self == EmptyView.self ? nil : actions().jarvisTypeBoundary()))
    }

    /// Pushed-page chrome with Back only.
    func jarvisPushedPage(title: String, backTitle: String = "Back", backIdentifier: String = "settings.back") -> some View {
        jarvisPushedPage(title: title, backTitle: backTitle, backIdentifier: backIdentifier) { EmptyView() }
    }
}
